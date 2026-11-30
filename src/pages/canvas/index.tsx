import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { getCanvasHydrationHealth,subscribeCanvasHydrationHealth } from "@/services/canvas-hydration-health";
import { useNavigate, useSearchParams } from "react-router";
import { App, Button, Dropdown, Input, Modal } from "antd";
import { Download, FolderPlus, Image as ImageIcon, MoreHorizontal, Pencil, Plus, Trash2, Upload } from "lucide-react";

import { CollectionGrid, PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { ExpandableSearch } from "@/components/layout/expandable-search";
import { WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";

import { CanvasFolderCard } from "@/components/canvas/canvas-folder-card";
import { CanvasDeleteConfirmation } from "@/components/canvas/canvas-delete-confirmation";
import { RecycleBinDialog } from "@/components/canvas/recycle-bin-dialog";
import { LibraryCardShell } from "@/components/canvas/library-card-shell";
import { flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { copyCanvasProject } from "@/lib/canvas/canvas-copy";
import { awaitCanvasExportStep, canvasExportProgressLabel, exportCanvasProjects, type CanvasExportProgress } from "@/lib/canvas/canvas-export";
import { restoreCanvasArchive } from "@/lib/canvas/canvas-archive-restore";
import { createCanvasLibraryFolder, deleteCanvasLibraryFolder, persistCanvasFolderCover, renameCanvasLibraryFolder } from "@/lib/canvas/canvas-folder-storage";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import { deleteLocalCanvasProjects, hydrateLocalCanvasProjects, saveLocalCanvasProject } from "@/services/local-workspace-repository";
import { createWorkspaceCanvasProject } from "@/services/workspace-project-repository";
import type { CanvasLibrarySummary } from "@/services/api/workspace-data";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { cn } from "@/lib/utils";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { canvasIdsForWorkspaceProjects, canvasWorkspaceProjectId, listCanvasWorkspaceProjectCanvases, listCanvasWorkspaceProjectRoots, previewNodesForWorkspaceProject } from "@/lib/canvas/canvas-workspace-project";

const CanvasDeleteProjectsDialog = lazy(() => import("@/components/canvas/canvas-delete-projects-dialog").then((module) => ({ default: module.CanvasDeleteProjectsDialog })));

export default function CanvasPage() {
    const canvasHealth = useSyncExternalStore(subscribeCanvasHydrationHealth,getCanvasHydrationHealth);
    const { message } = App.useApp();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef(false);
    const creatingRef = useRef(false);
    const [keyword, setKeyword] = useState("");
    const [folderFilter, setFolderFilter] = useState("all");
    const [folderDialogOpen, setFolderDialogOpen] = useState(false);
    const [folderName, setFolderName] = useState("");
    const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
    const [deletingFolder, setDeletingFolder] = useState<{ id: string; name: string } | null>(null);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const [loadedProjectCount, setLoadedProjectCount] = useState(50);
    const [creationError, setCreationError] = useState(false);
    const exportController = useRef<AbortController | null>(null);
    const [exportProgress, setExportProgress] = useState<CanvasExportProgress | null>(null);
    const [exportError, setExportError] = useState("");
    useEffect(() => () => exportController.current?.abort(), []);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const localProjects = useCanvasStore((state) => state.projects);
    const folders = useCanvasStore((state) => state.folders);
    const moveProjectsToFolder = useCanvasStore((state) => state.moveProjectsToFolder);
    useEffect(() => {
        if (!hydrated) return;
        void hydrateLocalCanvasProjects().catch((error) => {
            message.error(error instanceof Error ? error.message : "云端画布列表读取失败");
        });
    }, [hydrated, message]);
    const projects = useMemo<CanvasLibrarySummary[]>(() => listCanvasWorkspaceProjectRoots(localProjects).map((project) => ({
        ...project, nodeCount: project.nodes.length, previewNodes: previewNodesForWorkspaceProject(localProjects, canvasWorkspaceProjectId(project)),
    })), [localProjects]);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const deleteSelectedProjects = () => {
        setDeleteIds(selectedCanvasIds);
    };
    const [historyOpen, setHistoryOpen] = useState(() => searchParams.get("history") === "all" || searchParams.get("history") === "deleted");

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const handoffMode = mode === "handoff";
    const forwardedQuery = agentMode || handoffMode || searchParams.get("agent") === "1" ? `?${searchParams.toString()}` : "";
    const preloadProject = useCallback(() => {
        void loadCanvasProjectPage();
    }, []);
    const enterProject = useCallback(
        (id: string) => {
            preloadProject();
            navigate(`/canvas/${id}${forwardedQuery}`);
        },
        [forwardedQuery, navigate, preloadProject],
    );
    const createAndEnter = useCallback(async (stayOnPage: boolean) => {
        if (creatingRef.current) return;
        creatingRef.current = true;
        setCreationError(false);
        try {
            const { id } = await createWorkspaceCanvasProject("未命名项目");
            if (!stayOnPage) enterProject(id);
        } catch (error) {
            setCreationError(true);
            message.error(error instanceof Error ? error.message : "创建项目失败，请重试");
        } finally {
            creatingRef.current = false;
        }
    }, [enterProject, message]);
    const duplicateCanvasProject = useCallback(async (project: CanvasLibrarySummary) => {
        const sourceCanvases = listCanvasWorkspaceProjectCanvases(localProjects, project.id);
        const title = `${project.title || "未命名项目"} 副本`;
        const copiedCanvasIds: string[] = [];
        let copiedWorkspaceProjectId: string | undefined;
        try {
            for (const source of sourceCanvases) {
                const copy = await copyCanvasProject({ ...source, title, folderId: undefined }, copiedWorkspaceProjectId);
                copiedCanvasIds.push(copy.id);
                copiedWorkspaceProjectId = copy.workspaceProjectId;
            }
        } catch (error) {
            try {
                await deleteLocalCanvasProjects(copiedCanvasIds, { purge: true });
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], "项目复制失败，部分副本未能清理");
            }
            throw error;
        }
        const firstCanvasId = copiedCanvasIds[0];
        if (!firstCanvasId) throw new Error("项目不存在");
        message.success(`项目副本已创建，共 ${sourceCanvases.length} 张画布`);
        enterProject(firstCanvasId);
    }, [enterProject, localProjects, message]);
    const filteredProjects = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const knownFolders = new Set(folders.map(({ id }) => id));
        const scoped = projects.filter((project) => {
            const visibleAtRoot = !project.folderId || !knownFolders.has(project.folderId);
            return folderFilter === "all" ? visibleAtRoot : project.folderId === folderFilter;
        });
        const values = query ? scoped.filter((project) => project.title.toLowerCase().includes(query)) : scoped;
        values.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
        return values;
    }, [folderFilter, folders, keyword, projects]);
    const visibleProjects = filteredProjects.slice(0, loadedProjectCount);
    const hasMore = visibleProjects.length < filteredProjects.length;
    const selectedCanvasIds = canvasIdsForWorkspaceProjects(localProjects, selectedIds);
    // Folder tiles belong to the root library only. Once a folder is opened,
    // the grid represents that folder's contents; rendering the active folder
    // tile again makes an empty folder look like it contains itself.
    const visibleFolders = folderFilter === "all" ? folders : [];
    const activeFolder = folderFilter === "all" ? undefined : folders.find((folder) => folder.id === folderFilter);
    const saveFolderRename = () => {
        const nextName = folderName.trim() || "未命名文件夹";
        const id = editingFolderId;
        setFolderName("");
        setEditingFolderId(null);
        setFolderDialogOpen(false);
        if (!id) return;
        void renameCanvasLibraryFolder(id, nextName).catch((error) => {
            message.error(error instanceof Error ? error.message : "文件夹没有保存成功");
        });
    };
    useEffect(() => {
        setLoadedProjectCount(50);
    }, [folderFilter, keyword]);
    useEffect(() => {
        const node = loadMoreRef.current;
        if (!node || !hasMore) return;
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                setLoadedProjectCount((count) => Math.min(count + 50, filteredProjects.length));
            },
            { rootMargin: "600px" },
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [filteredProjects.length, visibleProjects.length, hasMore]);
    const exportSelected = async () => {
        if (exportController.current) return;
        const controller = new AbortController();
        exportController.current = controller;
        setExportError("");
        setExportProgress({ phase: "loading" });
        try {
            const selected = [];
            for (const id of selectedCanvasIds) {
                const project = await awaitCanvasExportStep(loadCanvasProjectForEditing(id), controller.signal);
                controller.signal.throwIfAborted();
                if (!project) throw new Error("画布不存在，无法导出");
                selected.push(project);
            }
            await exportCanvasProjects(selected, `${brandName}画布-${selected.length}个画布`, { folders, signal: controller.signal, onProgress: setExportProgress });
        } catch (error) {
            if (controller.signal.aborted) {
                recordDiagnosticEvent({ category: "action", level: "info", code: "canvas_export_cancelled", message: "已取消画布导出" });
            } else {
                setExportError(error instanceof Error ? error.message : "导出失败，请重试");
                recordDiagnosticEvent({ category: "action", level: "error", code: "canvas_export_failed", message: "画布导出失败" });
            }
        } finally {
            exportController.current = null;
            setExportProgress(null);
        }
    };
    const importCanvas = async (file?: File) => {
        if (!file) return;
        const hideLoading = message.loading({ content: "正在解压并准备导入画布...", duration: 0 });
        try {
            const result = await restoreCanvasArchive(file, {
                onProjectProgress: (projectId, progress) => {
                    useSyncProgressStore.getState().setProjectProgress(projectId, progress);
                },
            });
            hideLoading();
            message.success(`已导入 ${result.count} 张画布`);
        } catch (error) {
            hideLoading();
            console.error("导入画布失败", error);
            message.error(error instanceof Error ? `导入失败：${error.message}` : "导入失败，请选择有效的画布压缩包");
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || autoOpenRef.current || (mode !== "new" && mode !== "recent" && mode !== "handoff")) return;
        if (mode !== "new" && (canvasHealth.loading || canvasHealth.error)) return;
        autoOpenRef.current = true;
        if (mode === "recent" && projects[0]?.id) {
            enterProject(projects[0].id);
            return;
        }
        void createAndEnter(false);
    }, [hydrated, mode, projects, canvasHealth, enterProject, createAndEnter]);

    if (!creationError && !canvasHealth.error && (mode === "new" || mode === "recent" || mode === "handoff")) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <WorkspacePage className="studio-collection-page lib-tv-project-page">
            <PageHeader
                title={activeFolder?.name || "全部项目"}
                leading={activeFolder ? <button type="button" className="libtv-project-breadcrumb-button" onClick={() => setFolderFilter("all")}>全部项目 /</button> : undefined}
                actions={(
                    <div className="libtv-project-actions">
                    <ExpandableSearch value={keyword} placeholder="搜索项目" onChange={setKeyword} />
                    <Button icon={<Upload />} disabled={!hydrated} onClick={() => inputRef.current?.click()}>导入画布</Button>
                    <Button icon={<Trash2 />} onClick={() => setHistoryOpen(true)}>回收站</Button>
                    <Button icon={<FolderPlus />} disabled={!hydrated} onClick={() => {
                        void createCanvasLibraryFolder("未命名文件夹").catch((error) => {
                            message.error(error instanceof Error ? error.message : "文件夹没有保存成功");
                        });
                    }}>新建文件夹</Button>
                    </div>
                )}
            />

            <div className="collection-content">
                {selectedIds.length || exportProgress ? (
                    <div className="collection-selection-bar">
                        <strong className="mr-auto font-medium">{exportProgress ? "正在导出画布" : `已选 ${selectedIds.length} 个项目`}</strong>
                        <Button size="small" aria-label="导出" disabled={!hydrated} loading={Boolean(exportProgress)} icon={<Download className="size-3.5" />} onClick={() => void exportSelected()}>
                            导出
                        </Button>
                        {exportProgress ? <>
                            <span className="text-sm text-foreground/65" role="status" aria-live="polite">{canvasExportProgressLabel(exportProgress)}</span>
                            <Button size="small" disabled={exportProgress.phase === "saving"} onClick={() => exportController.current?.abort()}>取消导出</Button>
                        </> : null}
                        <Button size="small" danger disabled={!hydrated || Boolean(exportProgress)} onClick={deleteSelectedProjects}>
                            删除
                        </Button>
                    </div>
                ) : null}

                {exportError ? <p role="alert" className="mb-4 whitespace-pre-wrap break-words text-sm text-destructive">{exportError}</p> : null}

                {canvasHealth.error ? <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 text-sm"><span>{canvasHealth.error}</span><Button loading={canvasHealth.loading} onClick={() => void hydrateLocalCanvasProjects().catch(() => undefined)}>重试加载</Button></div> : null}
                {!hydrated || (canvasHealth.loading && !projects.length) ? (
                    <WorkspaceLoadingState label="正在读取云端画布" detail="同步项目列表" />
                ) : visibleProjects.length || !keyword ? (
                    <CollectionGrid className="canvas-collection-grid">
                        <div className="libtv-create-project-entry">
                            <article className="libtv-create-project-card" role="button" tabIndex={0} onClick={() => void createAndEnter(searchParams.get("stay") === "1")} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void createAndEnter(searchParams.get("stay") === "1"); } }}>
                                <div className="libtv-create-project-icon"><Plus /></div>
                                <strong>开始创作</strong>
                            </article>
                            <p className="libtv-create-project-subtitle">创建新的视频项目</p>
                        </div>
                        {visibleFolders.map((folder) => <CanvasLibraryFolderTile key={folder.id} folder={folder} onOpen={() => setFolderFilter(folder.id)} onRename={() => { setFolderName(folder.name); setEditingFolderId(folder.id); setFolderDialogOpen(true); } } onDelete={() => setDeletingFolder({ id: folder.id, name: folder.name })} onCoverChange={(dataUrl) => {
                            void persistCanvasFolderCover(folder.id, dataUrl).then(() => {
                                message.success("文件夹封面已更新");
                            }).catch((error) => {
                                message.error(error instanceof Error ? error.message : "封面没有保存成功");
                            });
                        }} />)}
                        {visibleProjects.map((project) => (
                            <CanvasFolderCard
                                key={project.id}
                                project={project}
                                folders={folders}
                                onMoveToFolder={async (folderId) => {
                                    try {
                                        // Keep the menu action transactional: validate the selected
                                        // folder, update the local store, then verify the in-memory
                                        // relation before reporting success. This prevents a stale
                                        // menu/list state from making a failed move look successful.
                                        if (folderId && !folders.some((folder) => folder.id === folderId)) {
                                            throw new Error("目标文件夹不存在");
                                        }
                                        const projectCanvasIds = canvasIdsForWorkspaceProjects(localProjects, [project.id]);
                                        moveProjectsToFolder(projectCanvasIds, folderId);
                                        await flushCanvasStorePersistence();
                                        const movedProject = useCanvasStore.getState().projects.find((item) => item.id === project.id);
                                        if (!movedProject || (movedProject.folderId || undefined) !== (folderId || undefined)) {
                                            throw new Error("项目移动未完成，请重试");
                                        }
                                        await Promise.all(projectCanvasIds.map((id) => saveLocalCanvasProject(id)));
                                        message.success(folderId ? "已移动到文件夹" : "已移出文件夹");
                                    } catch (error) {
                                        message.error(error instanceof Error ? error.message : "移动项目失败");
                                    }
                                }}
                                onDuplicate={() => duplicateCanvasProject(project)}
                                onDelete={() => {
                                    setDeleteIds(canvasIdsForWorkspaceProjects(useCanvasStore.getState().projects, [project.id]));
                                }}
                                onClick={() => enterProject(project.id)}
                                onPrefetch={preloadProject}
                            />
                        ))}
                    </CollectionGrid>
                ) : (
                    <WorkspaceState icon="canvas" title="没有匹配的项目" description="换一个项目名称试试。" />
                )}
                {hydrated && visibleProjects.length > 0 && hasMore ? (
                    <div ref={loadMoreRef} className="library-load-more" aria-live="polite">
                        继续下滑加载更多
                    </div>
                ) : null}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <Modal
                className="libtv-folder-dialog"
                wrapClassName="libtv-folder-dialog-wrap"
                title="重命名文件夹"
                open={folderDialogOpen}
                okText="保存"
                okButtonProps={{ type: "default" }}
                cancelText="取消"
                onCancel={() => { setFolderDialogOpen(false); setEditingFolderId(null); setFolderName(""); }}
                onOk={saveFolderRename}
            >
                <Input autoFocus value={folderName} placeholder="例如：短片项目" onChange={(event) => setFolderName(event.target.value)} onPressEnter={saveFolderRename} />
            </Modal>
            <RecycleBinDialog open={historyOpen} onClose={() => setHistoryOpen(false)} />
            {deletingFolder ? <CanvasDeleteConfirmation title={`删除文件夹「${deletingFolder.name}」？`}
                description={`将删除此文件夹及其中 ${localProjects.filter((project) => project.folderId === deletingFolder.id).length} 个画布，画布里的节点和连线也会一起移除。`}
                onCancel={() => setDeletingFolder(null)} onConfirm={async () => {
                    const folderId = deletingFolder.id;
                    const ids = useCanvasStore.getState().projects.filter((project) => project.folderId === folderId).map((project) => project.id);
                    if (ids.length) await deleteLocalCanvasProjects(ids);
                    await deleteCanvasLibraryFolder(folderId);
                    message.success(ids.length ? `已删除文件夹及其中 ${ids.length} 个画布` : "文件夹已删除");
                }} /> : null}
            {deleteDialogOpen ? <Suspense fallback={null}><CanvasDeleteProjectsDialog /></Suspense> : null}
        </WorkspacePage>
    );
}

function CanvasLibraryFolderTile({ folder, onOpen, onRename, onDelete, onCoverChange }: { folder: { id: string; name: string; updatedAt: string; coverDataUrl?: string }; onOpen: () => void; onRename: () => void; onDelete: () => void; onCoverChange: (dataUrl: string) => void }) {
    const { message } = App.useApp();
    const coverInputRef = useRef<HTMLInputElement>(null);
    const chooseCover = (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;
        if (!file.type.startsWith("image/")) { message.error("封面请选择图片文件"); return; }
        if (file.size > 12 * 1024 * 1024) { message.error("封面图片不能超过 12MB"); return; }
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result !== "string") return;
            const image = new Image();
            image.onload = () => {
                const maxSize = 1280;
                const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight));
                const canvas = document.createElement("canvas");
                canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
                canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
                onCoverChange(canvas.toDataURL("image/jpeg", 0.84));
            };
            image.src = reader.result;
        };
        reader.readAsDataURL(file);
        event.target.value = "";
    };
    return (
        <LibraryCardShell
            ariaLabel={`打开文件夹 ${folder.name}`}
            className="libtv-folder-card"
            updatedAt={folder.updatedAt}
            onOpen={onOpen}
            title={folder.name}
            cover={<div className={cn("libtv-folder-cover-art", folder.coverDataUrl && "has-custom-cover")} style={folder.coverDataUrl ? { backgroundImage: `url(${folder.coverDataUrl})`, backgroundSize: "cover", backgroundPosition: "center" } : undefined} />}
            actions={<>
                <Dropdown
                trigger={["click"]}
                placement="bottomRight"
                overlayClassName="project-library-menu folder-library-menu"
                menu={{
                    onClick: ({ domEvent }) => domEvent.stopPropagation(),
                    items: [
                        { key: "open", label: "打开", onClick: onOpen },
                        { key: "rename", label: "重命名", onClick: onRename },
                        { key: "cover", label: "更换封面", onClick: () => coverInputRef.current?.click() },
                        { type: "divider" },
                        { key: "delete", danger: true, label: "删除文件夹", onClick: onDelete },
                    ],
                }}
                >
                    <button type="button" className="product-icon-button libtv-folder-card-more" aria-label={`${folder.name} 文件夹操作`} title="更多操作" onClick={(event) => event.stopPropagation()}><MoreHorizontal /></button>
                </Dropdown>
                <input ref={coverInputRef} type="file" accept="image/*" className="hidden" onChange={chooseCover} />
            </>}
        />
    );
}
