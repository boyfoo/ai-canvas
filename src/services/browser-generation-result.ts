import { buildGenerationTaskNodeResult } from "@/lib/canvas/canvas-generation-task-sync";
import { readImageMeta } from "@/lib/image-utils";
import { getActiveUserScope } from "@/lib/user-scope";
import { queryBrowserGenerationTask, updateBrowserTaskResult } from "@/services/browser-generation-tasks";
import { storeGenerationArtifactWithProvider } from "@/services/generation-artifact-sink";
import { persistCanvasDocument } from "@/services/local-workspace-repository";
import { getActiveStorageProvider, type StorageProvider } from "@/services/storage-provider";
import { useAssetStore } from "@/stores/use-asset-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { BackendGenerationResult } from "@/services/api/generation-task";
import type { bindBackendCanvasGenerationResult } from "@/services/canvas-generation-consumer";

type VideoLastFrame = NonNullable<NonNullable<BackendGenerationResult["video"]>["lastFrame"]>;

async function persistVideoLastFrame(frame: VideoLastFrame, taskId: string, canvasId: string | undefined, scope: string, provider: StorageProvider | null, assertCurrent: () => void, signal?: AbortSignal): Promise<VideoLastFrame> {
    const effectKey = `materialize:${taskId}:last-frame`;
    const existing = useAssetStore.getState().assets.find((asset) => asset.kind === "image" && asset.metadata?.generationEffectKey === effectKey);
    if (existing?.kind === "image") return { ...existing.data, assetId: existing.id };
    const source = { url: frame.url || frame.dataUrl, storageKey: frame.storageKey, mimeType: frame.mimeType || "image/jpeg" };
    const stored = provider ? await storeGenerationArtifactWithProvider({ source, effectKey, scope, mediaType: "image", provider, signal }) : undefined;
    const url = stored?.url ?? source.url;
    const { width, height } = await readImageMeta(url, signal);
    assertCurrent();
    const data = { dataUrl: url, storageKey: stored?.storageKey ?? frame.storageKey, width, height, bytes: stored?.bytes ?? frame.bytes ?? 0, mimeType: stored?.mimeType ?? source.mimeType };
    const assetId = await useAssetStore.getState().addGenerationAsset(effectKey, {
        kind: "image", title: "方舟视频尾帧", coverUrl: url, tags: ["生成", "尾帧"], status: "confirmed", source: "画布生成",
        metadata: { taskId, canvasId, generationEffectKey: effectKey, role: "last_frame" },
        data,
    }, signal);
    return { ...data, assetId };
}

export async function materializeBrowserGenerationResult(input: {
    taskId: string;
    canvasId?: string;
    signal?: AbortSignal;
    assertOwner?: () => void;
    onSaving?: () => void;
}) {
    const scope = getActiveUserScope();
    const assertCurrent = () => {
        if (input.signal?.aborted || getActiveUserScope() !== scope) throw new DOMException("画布操作已结束", "AbortError");
        input.assertOwner?.();
    };
    assertCurrent();
    return navigator.locks.request(`browser-result:${input.taskId}`, { signal: input.signal }, async () => {
        assertCurrent();
        const task = await queryBrowserGenerationTask(input.taskId, input.signal);
        assertCurrent();
        const completedAssetId = task.outputs?.[0]?.materializedAssetId;
        if (task.resultState === "READY" && completedAssetId && useAssetStore.getState().assets.some((asset) => asset.id === completedAssetId)) return task;
        const result = JSON.parse(task.resultJson || "{}") as BackendGenerationResult;
        if (!result.video) throw new Error("任务没有可用的视频结果");
        const { mimeType } = result.video;
        if (!mimeType) throw new Error("任务没有返回视频格式信息");
        const url = result.video.url || result.video.dataUrl;
        if (!url) throw new Error("任务没有返回视频链接");
        input.onSaving?.();
        const effectKey = `materialize:${task.id}:0`;
        const provider = task.resultState === "READY" ? null : getActiveStorageProvider();
        const assertPersistCurrent = () => {
            assertCurrent();
            if (task.resultState !== "READY" && getActiveStorageProvider() !== provider) throw new Error("存储提供者已更改，请继续取回原任务");
        };
        const existing = useAssetStore.getState().assets.find((asset) => asset.kind === "video" && asset.metadata?.generationEffectKey === effectKey);
        const stored = existing?.kind === "video"
            ? existing.data
            : provider
              ? await storeGenerationArtifactWithProvider({ source: { url, mimeType }, effectKey, scope, mediaType: "video", provider, signal: input.signal })
              : undefined;
        assertPersistCurrent();
        // 启用存储提供者时先落盘再发布结果。默认情况下保留服务商链接直显。
        const storedUrl = stored?.url ?? url;
        result.video = { ...result.video, dataUrl: storedUrl, url: storedUrl, storageKey: stored?.storageKey ?? result.video.storageKey, bytes: stored?.bytes ?? result.video.bytes, mimeType: stored?.mimeType ?? mimeType };
        if (result.video.lastFrame && !result.video.lastFrame.assetId) {
            result.video.lastFrame = await persistVideoLastFrame(result.video.lastFrame, task.id, input.canvasId, scope, provider, assertPersistCurrent, input.signal);
            assertPersistCurrent();
        }
        const assetId = await useAssetStore.getState().addGenerationAsset(effectKey, {
            kind: "video", title: "方舟生成视频", coverUrl: "", tags: ["生成"], status: "confirmed", source: "画布生成",
            metadata: { taskId: task.id, canvasId: input.canvasId, generationEffectKey: effectKey, outputIndex: 0, ...(result.video.lastFrame?.assetId ? { lastFrameAssetId: result.video.lastFrame.assetId } : {}) },
            data: { url: storedUrl, storageKey: result.video.storageKey, width: result.video.width ?? 0, height: result.video.height ?? 0, durationMs: result.video.durationMs, bytes: result.video.bytes ?? 0, mimeType: result.video.mimeType || mimeType },
        }, input.signal);
        assertPersistCurrent();
        return updateBrowserTaskResult(task.id, result, assetId, input.signal);
    });
}

export async function bindBrowserGenerationResult(input: Parameters<typeof bindBackendCanvasGenerationResult>[0]) {
    const scope = getActiveUserScope();
    const assertCurrent = () => {
        if (input.signal?.aborted || getActiveUserScope() !== scope || !input.isCurrent() || (input.isNodeOwned && !input.isNodeOwned())) throw new DOMException("画布操作已结束", "AbortError");
    };
    if ((input.outputIndex || 0) !== 0) throw new Error("方舟视频任务只有一个视频输出");
    const completed = await materializeBrowserGenerationResult({ taskId: input.task.id, canvasId: input.canvasId, signal: input.signal, assertOwner: assertCurrent, onSaving: () => input.onPhaseChange?.("saving") });
    assertCurrent();
    const project = useCanvasStore.getState().openProject(input.canvasId);
    const target = project?.nodes.find(node => node.id === input.nodeId);
    if (!project || !target) return;
    const updated = await buildGenerationTaskNodeResult(target, completed, project.nodes);
    assertCurrent();
    const current = useCanvasStore.getState().openProject(input.canvasId);
    if (!current?.nodes.some(node => node.id === input.nodeId)) return;
    const assetId = completed.outputs?.[0]?.materializedAssetId;
    const nodes = current.nodes.map(node => node.id === input.nodeId ? { ...updated, metadata: { ...updated.metadata, assetId } } : node);
    await persistCanvasDocument(project.id, { nodes, connections: current.connections });
    if (input.isCurrent() && getActiveUserScope() === scope) { input.nodesRef.current = nodes; input.setNodes(nodes); }
}
