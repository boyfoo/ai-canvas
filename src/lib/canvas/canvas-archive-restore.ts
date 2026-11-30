import { confinedArchivePath } from "@/lib/zip";
import { canonicalize } from "json-canonicalize";
import { startOperation } from "@/stores/use-operation-progress";
import {
    openCanvasArchive,
    preflightCanvasArchive,
    type OpenCanvasArchive,
} from "@/lib/canvas/canvas-export";
import { createCanvasLibraryFolder, deleteCanvasLibraryFolder, persistCanvasFolderCover } from "@/lib/canvas/canvas-folder-storage";
import { rekeyCanvasProjectDrafts, saveCopiedCanvasDrawingMetadata } from "@/lib/canvas/canvas-copy";
import { loadCanvasDrawing, saveCanvasDrawing, type CanvasDrawingRenderDraft, type CanvasDrawingSnapshot } from "@/lib/canvas/canvas-drawing-storage";
import { canvasWorkspaceProjectId, listCanvasWorkspaceProjectRoots } from "@/lib/canvas/canvas-workspace-project";
import { createLocalCanvasDraft, deleteLocalCanvasProjects, saveLocalCanvasProject, verifyLocalCanvasSaved } from "@/services/local-workspace-repository";
import { ensureCanvasNodeAsset } from "@/services/project-asset-sync";
import { deleteWorkspaceAsset } from "@/services/workspace-asset-repository";
import { storageProviderURL, storeProviderFile } from "@/services/storage-provider";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { CanvasDrawingExport, CanvasProjectExportItem } from "@/types/canvas-export";
import type { TimelineProject } from "@/types/timeline";

type RestoredMediaRef = {
    storageKey: string;
    url: string;
};

export type CanvasArchiveProjectProgress = {
    projectId: string;
    total: number;
    completed: number;
    phase: "uploading" | "saving" | "error";
    message: string;
};

type CanvasArchiveRestoreOptions = {
    onProjectProgress?(projectId: string, progress: CanvasArchiveProjectProgress | null): void;
};

type CanvasArchiveRestoreResult = {
    count: number;
    projectIds: string[];
    folderIds: string[];
};

async function archiveMediaIdempotencyKey(blob: Blob, kind: "image" | "video" | "audio" | "file") {
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `canvas-archive:${kind}:${blob.type}:sha256:${digest}`;
}

function isMediaNode(type: CanvasNodeData["type"]): type is CanvasNodeType.Image | CanvasNodeType.Video | CanvasNodeType.Audio {
    return type === CanvasNodeType.Image || type === CanvasNodeType.Video || type === CanvasNodeType.Audio;
}

export async function restoreCanvasArchive(input: Blob | OpenCanvasArchive, options: CanvasArchiveRestoreOptions = {}): Promise<CanvasArchiveRestoreResult> {
    const progress = startOperation("导入画布备份", { detail: "正在解压并检查备份", totalBytes: input instanceof Blob ? input.size : undefined });
    try {
        const result = await restoreCanvasArchiveContents(input, options, (completedFiles, totalFiles) => progress.update({ phase: "processing", detail: "正在恢复媒体并保存画布", completedFiles, totalFiles }));
        progress.done("画布与媒体已恢复并保存");
        return result;
    } catch (error) {
        progress.fail("画布导入未完成，请查看错误后重试");
        throw error;
    }
}

async function restoreCanvasArchiveContents(input: Blob | OpenCanvasArchive, options: CanvasArchiveRestoreOptions, onProgress: (completed: number, total: number) => void): Promise<CanvasArchiveRestoreResult> {
    const archive = "data" in input && "files" in input ? input : await openCanvasArchive(input);
    preflightCanvasArchive(archive.data, archive.files);
    const totalMedia = archive.data.projects.reduce((total, item) => total + item.files.length, 0);
    let restoredMedia = 0;
    onProgress(0, totalMedia);
    const folderIds: string[] = [];
    const projectIds: string[] = [];
    const createdAssets = new Set<string>();
    const progressProjectIds = new Set<string>();
    const reportProgress = (id: string, progress: CanvasArchiveProjectProgress | null) => {
        if (progress) progressProjectIds.add(id);
        else progressProjectIds.delete(id);
        options.onProjectProgress?.(id, progress);
    };
    const folderIdMap = new Map<string, string>();
    const importedWorkspaceProjectIds = new Map<string, string>();
    const workspaceTitles = new Map<string, string>();
    for (const project of listCanvasWorkspaceProjectRoots(archive.data.projects.map(({ project }) => project))) {
        const title = typeof project.title === "string" ? project.title.trim() : "";
        workspaceTitles.set(canvasWorkspaceProjectId(project), title || "导入项目");
    }
    try {
        for (const folder of archive.data.folders || []) {
            const id = await createCanvasLibraryFolder(folder.name);
            folderIds.push(id);
            folderIdMap.set(folder.id, id);
            if (folder.coverPath) {
                const cover = archive.files.get(confinedArchivePath(folder.coverPath));
                if (!cover) throw new Error(`压缩包缺少文件夹封面：${folder.name}`);
                await persistCanvasFolderCover(id, cover.slice(0, cover.size, folder.coverMimeType || cover.type || "image/png"));
            }
        }
        for (const item of archive.data.projects) {
            const archiveProjectId = item.project.id;
            reportProgress(archiveProjectId, {
                projectId: archiveProjectId,
                total: item.files.length,
                completed: 0,
                phase: "uploading",
                message: "正在上传媒体",
            });
            const storageKeyMap = await restoreArchiveMedia(item, archive.files, (completed) => {
                onProgress(restoredMedia + completed, totalMedia);
                reportProgress(archiveProjectId, {
                    projectId: archiveProjectId,
                    total: item.files.length,
                    completed,
                    phase: "uploading",
                    message: "正在上传媒体",
                });
            });
            restoredMedia += item.files.length;
            const remappedNodes = (item.project.nodes || []).map((node) => remapArchiveNode(node, storageKeyMap, item.drawingDocuments || []));
            const remappedTimeline = remapArchiveTimeline(item.project.timeline, storageKeyMap);
            const directorScenes = remapArchiveDirectorScenes(item.project.directorScenes, storageKeyMap);
            const sourceWorkspaceProjectId = canvasWorkspaceProjectId(item.project);
            const source = remapStoredMedia({
                ...item.project,
                projectId: undefined,
                folderId: item.project.folderId ? folderIdMap.get(item.project.folderId) : undefined,
                title: workspaceTitles.get(sourceWorkspaceProjectId) ?? "导入项目",
                nodes: remappedNodes,
                connections: item.project.connections ?? [],
                timeline: remappedTimeline,
                directorScenes,
            }, storageKeyMap);
            const documents = item.drawingDocuments ?? [];
            const { project, drawings } = rekeyCanvasProjectDrafts(source, documents.map(({ drawingId }) => drawingId));
            const draft = await createLocalCanvasDraft(project, importedWorkspaceProjectIds.get(sourceWorkspaceProjectId));
            const importedProjectId = draft.id;
            projectIds.push(importedProjectId);
            importedWorkspaceProjectIds.set(sourceWorkspaceProjectId, draft.workspaceProjectId);
            reportProgress(archiveProjectId, null);
            reportProgress(importedProjectId, {
                projectId: importedProjectId,
                total: item.files.length,
                completed: item.files.length,
                phase: "saving",
                message: "正在保存画布",
            });
            const bound = await bindRestoredMedia(importedProjectId, project.nodes, project.timeline, createdAssets);
            useCanvasStore.getState().updateProject(importedProjectId, bound.timeline ? { nodes: bound.nodes, timeline: bound.timeline } : { nodes: bound.nodes });
            try {
                await saveLocalCanvasProject(importedProjectId);
                await restoreArchiveDrawings(importedProjectId, documents.map((document) => ({ ...document, drawingId: drawings[document.drawingId] })), archive.files);
                if (!await verifyLocalCanvasSaved(importedProjectId)) throw new Error("画布内容未完整保存到云端");
            } catch (error) {
                reportProgress(importedProjectId, {
                    projectId: importedProjectId,
                    total: item.files.length,
                    completed: item.files.length,
                    phase: "error",
                    message: error instanceof Error ? error.message : "画布导入未完成",
                });
                throw error;
            } finally {
                reportProgress(importedProjectId, null);
            }
        }
        return {
            count: archive.data.projects.length,
            projectIds,
            folderIds,
        };
    } catch (error) {
        try {
            if (projectIds.length) await deleteLocalCanvasProjects(projectIds, { purge: true });
            for (const id of folderIds) await deleteCanvasLibraryFolder(id);
            for (const id of createdAssets) await deleteWorkspaceAsset(id);
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], `${error instanceof Error ? error.message : "导入未完成"}；部分导入内容未能清理，请检查工作区后重试`);
        }
        throw error;
    } finally {
        // Media upload and asset binding can fail before persistProject's
        // finally block. Their progress must not keep blocking exit/update.
        for (const id of progressProjectIds) options.onProjectProgress?.(id, null);
    }
}

async function restoreArchiveMedia(
    { files, project }: CanvasProjectExportItem,
    zip: Map<string, Blob>,
    onProgress?: (completed: number) => void,
) {
    const mediaByStorageKey = new Map<string, { kind: "image" | "video" | "audio"; mimeType?: string }>();
    for (const clip of project.timeline?.clips || []) {
        const media = clip.directMedia;
        if (media?.storageKey && media.kind !== "text") mediaByStorageKey.set(media.storageKey, { kind: media.kind, mimeType: media.mimeType });
    }
    for (const node of project.nodes || []) {
        const { storageKey, mimeType, videoPreview } = node.metadata || {};
        if (isMediaNode(node.type) && storageKey) mediaByStorageKey.set(storageKey, { kind: node.type, mimeType });
        if (videoPreview?.storageKey) mediaByStorageKey.set(videoPreview.storageKey, { kind: "image", mimeType: videoPreview.mimeType });
    }
    const storageKeyMap = new Map<string, RestoredMediaRef>();
    const concurrency = 4;
    let fileIndex = 0;
    let completed = 0;
    let halt = false;
    let firstError: unknown;
    const workers = new Array(Math.min(files.length, concurrency) || 0).fill(null).map(async () => {
        while (!halt) {
            const current = fileIndex++;
            if (current >= files.length) return;
            const fileItem = files[current];
            try {
                const blob = zip.get(fileItem.path) || zip.get(confinedArchivePath(fileItem.path));
                if (!blob) throw new Error(`压缩包缺少媒体文件：${fileItem.path}`);
                const media = mediaByStorageKey.get(fileItem.storageKey);
                const manifestMime = fileItem.mimeType && fileItem.mimeType !== "application/octet-stream" ? fileItem.mimeType : undefined;
                const mime = manifestMime || media?.mimeType || blob.type || "application/octet-stream";
                const typedBlob = blob.type && blob.type !== "application/octet-stream" ? blob : blob.slice(0, blob.size, mime);
                const kind = media?.kind ?? mediaKind(mime);
                const key = await archiveMediaIdempotencyKey(typedBlob, kind);
                const mapped = await storeProviderFile(typedBlob, { key, kind, filename: fileItem.path.split("/").pop() });
                storageKeyMap.set(fileItem.storageKey, mapped);
                completed += 1;
                onProgress?.(completed);
            } catch (error) {
                halt = true;
                firstError ??= error;
            }
        }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    return storageKeyMap;
}

async function bindRestoredMedia(
    projectId: string,
    nodes: CanvasNodeData[],
    timeline: TimelineProject | undefined,
    createdAssets: Set<string>,
) {
    const bindAsset = async (node: CanvasNodeData) => {
        const binding = await ensureCanvasNodeAsset({ canvasId: projectId, node, source: "canvas-upload" });
        if (binding.created) createdAssets.add(binding.assetId);
        if (!binding.confirmed) throw new Error("素材文件尚未保存到工作区，导入未完成");
        return binding.assetId;
    };
    const assetIdByStorageKey = new Map<string, string>();
    const nextNodes: CanvasNodeData[] = [];
    for (const node of nodes) {
        const isMedia = isMediaNode(node.type);
        if (!isMedia || !node.metadata?.storageKey) {
            nextNodes.push(node);
            continue;
        }
        const storageKey = node.metadata.storageKey;
        let assetId = assetIdByStorageKey.get(storageKey);
        if (!assetId) {
            assetId = await bindAsset({ ...node, metadata: { ...node.metadata, assetId: undefined } });
            if (assetId) assetIdByStorageKey.set(storageKey, assetId);
        }
        nextNodes.push(assetId ? { ...node, metadata: { ...node.metadata, assetId } } : node);
    }
    if (!timeline) return { nodes: nextNodes, timeline };
    const clips: TimelineProject["clips"] = [];
    for (const clip of timeline.clips) {
        const media = clip.directMedia;
        if (!media || !media.storageKey || media.kind === "text") {
            clips.push(clip);
            continue;
        }
        const content = media.url || media.dataUrl || media.content || "";
        let assetId = assetIdByStorageKey.get(media.storageKey);
        if (!assetId) {
            const type = media.kind === "audio" ? CanvasNodeType.Audio : media.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Image;
            const node: CanvasNodeData = {
                id: media.id,
                type,
                title: media.title,
                position: { x: 0, y: 0 },
                width: media.width || 320,
                height: media.height || (type === CanvasNodeType.Audio ? 120 : 240),
                metadata: {
                    content,
                    storageKey: media.storageKey,
                    naturalWidth: media.width,
                    naturalHeight: media.height,
                    durationMs: media.durationMs,
                    bytes: media.bytes,
                    mimeType: media.mimeType,
                },
            };
            assetId = await bindAsset(node);
            if (assetId) assetIdByStorageKey.set(media.storageKey, assetId);
        }
        clips.push(assetId ? { ...clip, directMedia: { ...media, assetId } } : clip);
    }
    return { nodes: nextNodes, timeline: { ...timeline, clips } };
}

function mediaKind(mime: string): "image" | "video" | "audio" | "file" {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return "file";
}

function remapStoredMedia<T>(project: T, media: Map<string, RestoredMediaRef>): T {
    const publicUrls = new Map<string, string>();
    for (const [key, stored] of media) {
        const url = storageProviderURL(key);
        if (url) publicUrls.set(url, stored.url);
    }
    function remap(value: unknown, field = ""): unknown {
        if (typeof value === "string") {
            if (field === "storageKey" || field.endsWith("StorageKey")) return media.get(value)?.storageKey ?? value;
            if (/url(?:s)?$/i.test(field) || field === "previewContent") return publicUrls.get(value) ?? value;
            return value;
        }
        if (Array.isArray(value)) return value.map((entry) => remap(entry, field));
        if (value && typeof value === "object") {
            return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, remap(entry, key)]));
        }
        return value;
    }
    return remap(project) as T;
}

function remapArchiveNode(node: CanvasNodeData, storageKeyMap: Map<string, RestoredMediaRef>, drawingDocuments: CanvasDrawingExport[]): CanvasNodeData {
    const drawingEngineById = new Map(drawingDocuments.map((document) => [document.drawingId, document.engine]));
    const media = isMediaNode(node.type);
    const mapped = node.metadata?.storageKey ? storageKeyMap.get(node.metadata.storageKey) : undefined;
    const previewMapped = media && node.metadata?.videoPreview?.storageKey ? storageKeyMap.get(node.metadata.videoPreview.storageKey) : undefined;
    const conversion = node.metadata?.mediaConversion;
    const conversionMapped = conversion?.resultStorageKey ? storageKeyMap.get(conversion.resultStorageKey) : undefined;
    return {
        ...node,
        metadata: {
            ...node.metadata,
            assetId: undefined,
            taskId: undefined,
            storageKey: mapped?.storageKey ?? dropDeadStorageKey(node.metadata?.storageKey),
            content: media ? (mapped ? mapped.url : dropInlineMediaRef(node.metadata?.content)) : node.metadata?.content,
            previewContent: media ? (mapped ? mapped.url : dropInlineMediaRef(node.metadata?.previewContent)) : node.metadata?.previewContent,
            mediaConversion: conversionMapped && conversion ? { ...conversion, resultStorageKey: conversionMapped.storageKey } : conversion,
            videoPreview: node.metadata?.videoPreview
                ? {
                    ...node.metadata.videoPreview,
                    storageKey: media ? previewMapped?.storageKey ?? dropDeadStorageKey(node.metadata.videoPreview.storageKey) : node.metadata.videoPreview.storageKey,
                    content: media ? (previewMapped ? previewMapped.url : dropInlineMediaRef(node.metadata.videoPreview.content) || "") : node.metadata.videoPreview.content,
                }
                : node.metadata?.videoPreview,
            drawingEngine: node.type === CanvasNodeType.Drawing && node.metadata?.drawingId
                ? drawingEngineById.get(node.metadata.drawingId) || "excalidraw"
                : node.metadata?.drawingEngine,
        },
    };
}

function remapArchiveTimeline(timeline: TimelineProject | undefined, storageKeyMap: Map<string, RestoredMediaRef>): TimelineProject | undefined {
    if (!timeline) return undefined;
    return {
        ...timeline,
        clips: timeline.clips.map((clip) => {
            const media = clip.directMedia;
            if (!media) return clip;
            if (!media.storageKey) {
                return { ...clip, directMedia: { ...media, assetId: undefined } };
            }
            const mapped = storageKeyMap.get(media.storageKey);
            if (media.kind === "text") {
                return { ...clip, directMedia: { ...media, assetId: undefined, storageKey: mapped?.storageKey ?? dropDeadStorageKey(media.storageKey) } };
            }
            if (!mapped) {
                return {
                    ...clip,
                    directMedia: {
                        ...media,
                        assetId: undefined,
                        storageKey: dropDeadStorageKey(media.storageKey),
                        url: dropInlineMediaRef(media.url) || media.url,
                        dataUrl: dropInlineMediaRef(media.dataUrl),
                        content: dropInlineMediaRef(media.content),
                    },
                };
            }
            return {
                ...clip,
                directMedia: {
                    ...media,
                    assetId: undefined,
                    storageKey: mapped.storageKey,
                    url: mapped.url,
                    dataUrl: media.dataUrl ? mapped.url : media.dataUrl,
                    content: media.content ? mapped.url : media.content,
                },
            };
        }),
    };
}

function dropDeadStorageKey(value?: string) {
    if (!storageProviderURL(value)) return undefined;
    return value;
}

function remapArchiveDirectorScenes(scenes: CanvasProject["directorScenes"] | undefined, media: Map<string, RestoredMediaRef>): CanvasProject["directorScenes"] {
    const remap = <T extends { storageKey?: string; url?: string }>(source: T): T => {
        const mapped = source.storageKey ? media.get(source.storageKey) : undefined;
        if (!mapped) return { ...source, url: dropInlineMediaRef(source.url) };
        return { ...source, storageKey: mapped.storageKey, url: mapped.url };
    };
    return (scenes || []).map((scene) => ({
        ...scene,
        panorama: scene.panorama ? remap(scene.panorama) : undefined,
        objects: scene.objects.map((object) => ({ ...remap(object), assetId: undefined })),
        shots: scene.shots.map((shot) => ({ ...shot, screenshots: shot.screenshots?.map(remap) })),
    }));
}

function dropInlineMediaRef(value?: string) {
    if (typeof value !== "string") return value;
    if (value.startsWith("blob:")) return "";
    if (/^data:(image|video|audio)\//i.test(value.trim())) return "";
    return value;
}

async function restoreArchiveDrawings(
    projectId: string,
    documents: CanvasDrawingExport[],
    zip: Map<string, Blob>,
) {
    const results = await Promise.allSettled(
        documents.map(async (document) => {
            const previewFile = document.previewPath ? zip.get(document.previewPath) || zip.get(confinedArchivePath(document.previewPath)) : undefined;
            const preview = previewFile && !previewFile.type ? previewFile.slice(0, previewFile.size, "image/png") : previewFile;
            const renderFile = document.generationRender?.path ? zip.get(document.generationRender.path) || zip.get(confinedArchivePath(document.generationRender.path)) : undefined;
            const renderBlob = renderFile && !renderFile.type ? renderFile.slice(0, renderFile.size, document.generationRender?.mimeType || "image/png") : renderFile;
            const render =
                renderBlob && document.generationRender
                    ? ({
                        blob: renderBlob,
                        pageId: document.generationRender.pageId,
                        width: document.generationRender.width,
                        height: document.generationRender.height,
                        mimeType: document.generationRender.mimeType,
                        background: document.generationRender.background,
                    } satisfies CanvasDrawingRenderDraft)
                    : undefined;
            await saveCanvasDrawing(projectId, document.drawingId, "excalidraw", document.snapshot, null, preview, render);
            const saved = await loadCanvasDrawing(projectId, document.drawingId);
            if (!saved || saved.origin !== "canonical" || canonicalize(saved.snapshot) !== canonicalize(document.snapshot)) {
                throw new Error("画板未保存到工作区");
            }
            if (document.previewPath && !saved.previewStorageKey) throw new Error("画板预览未保存到工作区");
            if (document.generationRender && !saved.cloudRender?.storageKey) throw new Error("画板生成图未保存到工作区");
            return { drawingId: document.drawingId, saved };
        }),
    );
    // Cleanup must not race a sibling drawing that is still being persisted.
    const savedDrawings = new Map<string, CanvasDrawingSnapshot>();
    for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        savedDrawings.set(result.value.drawingId, result.value.saved);
    }
    await saveCopiedCanvasDrawingMetadata(projectId, savedDrawings);
}
