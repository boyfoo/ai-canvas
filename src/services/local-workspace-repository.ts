import { canvasUnconfirmedDiagnostic, type CanvasUnconfirmedState } from "@/lib/canvas/canvas-unconfirmed-edits";
import { remapCanvasProjectIds, type CanvasIdMaps } from "@/lib/canvas/canvas-id-remap";
import { DEFAULT_CANVAS_BACKGROUND_MODE, normalizeCanvasAppearance, readCanvasAppearanceDefault } from "@/lib/canvas/canvas-appearance";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getActiveUserScope } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import { canvasCloudContentMatches, cloudCanvasPatch, createCloudCanvas, deleteCloudCanvas, getCloudCanvas, listCloudCanvases, patchCloudCanvas, purgeCloudCanvas, restoreCloudCanvasRevision } from "@/services/canvas-cloud-client";
import { ensureCanvasDraftDrawingIds } from "@/services/canvas-drawing-identity";
import { CanvasBackendSubmitPausedError, canvasBackendSubmitPaused, isCanvasRevisionConflict, pauseCanvasBackendSubmit } from "@/services/canvas-revision-conflict";
import { preserveCanvasSyncDraft, readCanvasSyncDrafts } from "@/services/canvas-sync-drafts";
import { notifyCanvasRefresh } from "@/services/local-workspace-sync";
import { beginCanvasHydration, finishCanvasHydration } from "@/services/canvas-hydration-health";
import { applyExternalCanvasRevision, canvasExternalRevisionConflict, clearCanvasExternalRevisionConflict, clearCanvasDocumentBase, flushCanvasStorePersistence, recordCanvasDocumentBase, useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasHistoryStore } from "@/stores/canvas/use-canvas-history-store";
import { projectSyncProgress, useSyncProgressStore } from "@/stores/use-sync-progress-store";

type LocalCanvasContent = Partial<Pick<CanvasProject, "canvasTitle" | "nodes" | "connections" | "chatSessions" | "activeChatId">>;
type CanvasDocumentPersistPatch = Partial<Pick<CanvasProject, "nodes" | "connections" | "timeline" | "chatSessions" | "activeChatId" | "appearance" | "backgroundMode" | "showImageInfo" | "title" | "folderId" | "directorScenes">>;
type SaveCanvasOptions = { checkpoint?: boolean };
type CloudBaseline = { project: CanvasProject; ids: CanvasIdMaps };
const emptyIds: CanvasIdMaps = { nodes: {}, connections: {}, clips: {}, drawings: {} };
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const canvasChanges = new Map<string, Promise<unknown>>();
const cloudBaselines = new Map<string, CloudBaseline | null>();
const cloudDirectoryLoads = new Map<string, Promise<void>>();
const loadedCloudDirectories = new Set<string>();

function canvasKey(scope: string, id: string) {
    return `${scope}\0${id}`;
}

function baselineKey(id: string) {
    return `infinite-canvas:cloud-baseline:${id}`;
}

function assertCloudScope(scope: string) {
    if (scope !== getActiveUserScope() || !scope.startsWith("cloud:")) {
        throw new Error("云端工作区会话已切换，请重新打开画布");
    }
}

function withCloudCanvasChange<T>(scope: string, id: string, callback: () => Promise<T>) {
    const key = canvasKey(scope, id);
    const change = (canvasChanges.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => {
        assertCloudScope(scope);
        return callback();
    });
    canvasChanges.set(key, change);
    void change.finally(() => {
        if (canvasChanges.get(key) === change) canvasChanges.delete(key);
    }).catch(() => undefined);
    return change;
}

async function readCloudBaseline(scope: string, id: string) {
    const key = canvasKey(scope, id);
    if (cloudBaselines.has(key)) return cloudBaselines.get(key)?.project;
    const raw = await localForageStorageForScope(scope).getItem(baselineKey(id));
    const value = raw ? JSON.parse(raw) as CloudBaseline : null;
    cloudBaselines.set(key, value);
    if (value) recordCanvasDocumentBase(value.project, scope);
    return value?.project;
}

function canvasIds(scope: string, id: string) {
    return cloudBaselines.get(canvasKey(scope, id))?.ids ?? emptyIds;
}

async function rememberCloudBaseline(scope: string, project: CanvasProject, ids = canvasIds(scope, project.id)) {
    const baseline = { project, ids };
    await localForageStorageForScope(scope).setItem(baselineKey(project.id), JSON.stringify(baseline));
    cloudBaselines.set(canvasKey(scope, project.id), baseline);
    recordCanvasDocumentBase(project, scope);
}

async function forgetCloudBaseline(scope: string, id: string) {
    await localForageStorageForScope(scope).removeItem(baselineKey(id));
    cloudBaselines.set(canvasKey(scope, id), null);
    clearCanvasDocumentBase(id, scope);
}

function setCloudProgress(scope: string, id: string, phase: "pending" | "saving" | "done" | "error" | "conflict", message: string) {
    useSyncProgressStore.getState().setProjectProgress(id, { phase, message }, scope);
}

function clearSaveTimer(scope: string, id: string) {
    const key = canvasKey(scope, id);
    const timer = saveTimers.get(key);
    if (timer) clearTimeout(timer);
    saveTimers.delete(key);
}

export function openLocalCanvasProject(id: string) {
    return useCanvasStore.getState().openProject(id);
}

function unconfirmedState(id: string): CanvasUnconfirmedState {
    const scope = getActiveUserScope();
    const progress = projectSyncProgress(id, scope);
    return {
        live: openLocalCanvasProject(id) ?? undefined,
        durable: cloudBaselines.get(canvasKey(scope, id))?.project,
        pending: progress?.phase === "pending" || progress?.phase === "saving" || progress?.phase === "error",
        blocked: progress?.phase === "conflict" || Boolean(canvasExternalRevisionConflict(scope, id)),
        inFlight: false,
        pendingProjection: false,
    };
}

export function getUnconfirmedCanvasDiagnostic(id: string) {
    return canvasUnconfirmedDiagnostic(unconfirmedState(id));
}

export function hasUnconfirmedCanvasEdits(id: string) {
    const state = unconfirmedState(id);
    return Boolean(state.live && (state.pending || state.blocked || !state.durable || !canvasCloudContentMatches(state.live, state.durable)));
}

/** 云端提交之前先持久化本地编辑，只有服务端确认后才标记已同步。 */
export async function saveLocalCanvasProject(id: string, options: SaveCanvasOptions = {}) {
    if (!openLocalCanvasProject(id)) throw new Error("本地画布不存在");
    const scope = getActiveUserScope();
    clearSaveTimer(scope, id);
    return withCloudCanvasChange(scope, id, () => saveCloudCanvas(scope, id, options));
}

export function flushCanvasDraftBeforeReload(id: string) {
    clearSaveTimer(getActiveUserScope(), id);
    return flushCanvasStorePersistence();
}

export function scheduleLocalCanvasSave(id: string) {
    const scope = getActiveUserScope();
    const key = canvasKey(scope, id);
    clearSaveTimer(scope, id);
    if (!canvasBackendSubmitPaused(id, scope)) {
        setCloudProgress(scope, id, "pending", "等待同步画布");
    }
    saveTimers.set(key, setTimeout(() => {
        saveTimers.delete(key);
        if (scope !== getActiveUserScope()) return;
        void saveLocalCanvasProject(id).catch((error) => {
            if (!(error instanceof CanvasBackendSubmitPausedError)) console.error("画布保存失败", error);
        });
    }, 500));
}

function markCloudCanvasConflict(scope: string, id: string, remote?: CanvasProject) {
    if (remote) holdExternalCanvasRevisionForEditor(remote, scope);
    pauseCanvasBackendSubmit(id, scope, remote
        ? "云端画布已更新，当前编辑已保留在本机。"
        : "云端画布已删除，当前编辑已保留在本机。");
}

function updateCloudSaveProgress(scope: string, remote: CanvasProject) {
    const live = openLocalCanvasProject(remote.id);
    if (!live) return;
    if (canvasCloudContentMatches(live, remote)) {
        setCloudProgress(scope, remote.id, "done", "画布已同步到云端");
    } else {
        setCloudProgress(scope, remote.id, "pending", "本机有待同步的编辑");
    }
}

async function acknowledgeCloudSave(scope: string, remote: CanvasProject, submitted?: CanvasProject, ids?: CanvasIdMaps) {
    await rememberCloudBaseline(scope, remote, ids);
    assertCloudScope(scope);
    useCanvasStore.setState((state) => ({ projects: state.projects.map((project) => {
        if (project.id !== remote.id) return project;
        const saved = {
            ...project,
            title: submitted && project.title === submitted.title ? remote.title : project.title,
            canvasTitle: submitted && project.canvasTitle === submitted.canvasTitle ? remote.canvasTitle : project.canvasTitle,
            revision: remote.revision,
            createdAt: remote.createdAt,
        };
        return { ...saved, updatedAt: canvasCloudContentMatches(saved, remote) ? remote.updatedAt : project.updatedAt };
    }) }));
    clearCanvasExternalRevisionConflict(scope, remote.id);
    await flushCanvasStorePersistence();
    assertCloudScope(scope);
    updateCloudSaveProgress(scope, remote);
}

async function getCloudCanvasIfPresent(id: string) {
    try {
        return await getCloudCanvas(id);
    } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        return undefined;
    }
}

// 云端下发正式号。本机草稿使用原来的节点身份，撤销记录和在途动作可以继续定位它们。
function projectWithDraftIds(project: CanvasProject, ids: CanvasIdMaps) {
    const inverse = (entries: Readonly<Record<string, number>> = {}) => Object.fromEntries(Object.entries(entries).map(([draftId, id]) => [id, draftId]));
    return remapCanvasProjectIds(project, {
        nodes: inverse(ids.nodes), connections: inverse(ids.connections), clips: inverse(ids.clips), drawings: inverse(ids.drawings),
    });
}

function recoverCommittedIds(submitted: CanvasProject, baseline: CanvasProject, remote: CanvasProject, ids: CanvasIdMaps): CanvasIdMaps | undefined {
    if (remote.revision !== (baseline.revision ?? 0) + 1) return undefined;
    function recover(current: readonly { id: string }[], previous: readonly { id: string }[], stored: readonly { id: string }[], aliases: Readonly<Record<string, number>>) {
        if (current.length !== stored.length) return undefined;
        const known = new Set(previous.map(({ id }) => id));
        const resolved = new Map(Object.entries(aliases));
        for (const [index, { id }] of current.entries()) {
            const actual = Number(stored[index].id);
            if (known.has(id) && actual !== (resolved.get(id) ?? Number(id))) return undefined;
            if (!known.has(id)) resolved.set(id, actual);
        }
        return Object.fromEntries(resolved);
    }
    const nodes = recover(submitted.nodes, baseline.nodes, remote.nodes, ids.nodes);
    const connections = recover(submitted.connections, baseline.connections, remote.connections, ids.connections);
    const clips = recover(submitted.timeline?.clips ?? [], baseline.timeline?.clips ?? [], remote.timeline?.clips ?? [], ids.clips);
    if (nodes && connections && clips) return { nodes, connections, clips, drawings: ids.drawings };
}

async function saveCloudCanvas(scope: string, id: string, options: SaveCanvasOptions) {
    let localSaved = false;
    try {
        await flushCanvasStorePersistence();
        localSaved = true;
        assertCloudScope(scope);
        if (canvasBackendSubmitPaused(id, scope) || canvasExternalRevisionConflict(scope, id)) throw new CanvasBackendSubmitPausedError();
        const project = openLocalCanvasProject(id);
        if (!project) throw new Error("本地画布不存在");
        setCloudProgress(scope, id, "saving", "正在同步到云端");
        const baseline = await readCloudBaseline(scope, id);
        assertCloudScope(scope);
        if (!baseline) {
            throw new Error("本机缺少画布保存基线，请重新加载云端画布");
        }
        if (canvasCloudContentMatches(project, baseline) && !options.checkpoint) {
            if (project.revision === baseline.revision && project.createdAt === baseline.createdAt) updateCloudSaveProgress(scope, baseline);
            else await acknowledgeCloudSave(scope, baseline);
            return;
        }
        const knownIds = canvasIds(scope, id);
        const drawingIds = await ensureCanvasDraftDrawingIds(id, project, scope);
        assertCloudScope(scope);
        const ids = { ...knownIds, drawings: { ...knownIds.drawings, ...drawingIds } };
        const patch = cloudCanvasPatch(project, baseline, ids, Boolean(options.checkpoint));
        try {
            const { idMaps, ...result } = await patchCloudCanvas(id, patch);
            assertCloudScope(scope);
            await acknowledgeCloudSave(scope, { ...project, ...result, createdAt: baseline.createdAt }, project, {
                nodes: { ...ids.nodes, ...idMaps.nodes },
                connections: { ...ids.connections, ...idMaps.connections },
                clips: { ...ids.clips, ...idMaps.clips },
                drawings: ids.drawings,
            });
            if (patch.project_title !== undefined) {
                const pendingDirectory = cloudDirectoryLoads.get(scope) ?? Promise.resolve();
                void pendingDirectory.catch(() => undefined).then(() => hydrateCloudCanvases(scope)).catch((error: unknown) => {
                    if (getActiveUserScope() === scope) console.warn("云端画布目录加载失败", error);
                });
            }
        } catch (error) {
            if (!isCanvasRevisionConflict(error) && (!(error instanceof ApiError) || error.status !== 404)) throw error;
            const stored = await getCloudCanvasIfPresent(id);
            assertCloudScope(scope);
            const recovered = stored && !options.checkpoint ? recoverCommittedIds(project, baseline, stored, ids) : undefined;
            const remote = stored && projectWithDraftIds(stored, recovered ?? ids);
            const candidate = remote && patch.project_title === undefined ? { ...project, title: remote.title } : project;
            if (remote && !options.checkpoint && canvasCloudContentMatches(candidate, remote)) {
                await acknowledgeCloudSave(scope, remote, project, recovered ?? ids);
                return;
            }
            markCloudCanvasConflict(scope, id, stored && projectWithDraftIds(stored, ids));
            throw new CanvasBackendSubmitPausedError();
        }
    } catch (error) {
        if (!(error instanceof CanvasBackendSubmitPausedError) && !canvasBackendSubmitPaused(id, scope)) {
            const message = error instanceof Error ? error.message : "请稍后重试";
            setCloudProgress(scope, id, "error", localSaved ? `本地编辑已保留，云端同步失败。${message}` : `本地草稿保存失败。${message}`);
        }
        throw error;
    }
}

export async function createLocalCanvasDraft(source: Partial<CanvasProject>, workspaceProjectId?: string) {
    const scope = getActiveUserScope();
    assertCloudScope(scope);
    const defaults = readCanvasAppearanceDefault();
    const remote = await createCloudCanvas({
        title: source.title || "未命名项目", projectId: source.projectId,
        canvasTitle: source.canvasTitle,
        appearance: source.appearance ? normalizeCanvasAppearance(source.appearance, "dark") : defaults?.appearance ?? { mode: "follow" },
        backgroundMode: source.backgroundMode ?? defaults?.backgroundMode ?? DEFAULT_CANVAS_BACKGROUND_MODE,
    }, workspaceProjectId);
    assertCloudScope(scope);
    return withCloudCanvasChange(scope, remote.id, async () => {
        await rememberCloudBaseline(scope, remote, emptyIds);
        assertCloudScope(scope);
        const draft = {
            ...remote,
            canvasTitle: source.canvasTitle ?? remote.canvasTitle, folderId: source.folderId,
            nodes: source.nodes ?? [], connections: source.connections ?? [], timeline: source.timeline,
            chatSessions: source.chatSessions ?? [], activeChatId: source.activeChatId ?? null,
            starterMode: source.starterMode, showImageInfo: source.showImageInfo ?? false,
            viewport: source.viewport ?? remote.viewport, directorScenes: source.directorScenes ?? [],
        } satisfies CanvasProject;
        useCanvasStore.setState((state) => ({ projects: [draft, ...state.projects.filter(({ id }) => id !== draft.id)] }));
        await flushCanvasStorePersistence();
        assertCloudScope(scope);
        return draft;
    });
}

export async function createLocalCanvasProject(title: string, projectId?: string, initialContent?: LocalCanvasContent, workspaceProjectId?: string) {
    const draft = await createLocalCanvasDraft({ title, projectId, ...initialContent }, workspaceProjectId);
    await saveLocalCanvasProject(draft.id);
    return { id: draft.id, workspaceProjectId: draft.workspaceProjectId };
}

export async function verifyLocalCanvasSaved(id: string) {
    const scope = getActiveUserScope();
    return withCloudCanvasChange(scope, id, async () => {
        const baseline = await readCloudBaseline(scope, id);
        const remote = await getCloudCanvas(id);
        assertCloudScope(scope);
        return Boolean(baseline && canvasCloudContentMatches(baseline, projectWithDraftIds(remote, canvasIds(scope, id))));
    });
}

export async function hydrateLocalCanvasProjects() {
    const scope = getActiveUserScope();
    const attempt = beginCanvasHydration();
    try {
        await flushCanvasStorePersistence();
        await useCanvasStore.persist.rehydrate();
        await hydrateCloudCanvases(scope);
        finishCanvasHydration(attempt);
    } catch (error) {
        finishCanvasHydration(attempt, error instanceof Error ? error.message : "读取云端画布失败");
        throw error;
    }
}

async function applyCloudCanvas(scope: string, remote: CanvasProject, expectedLocal: CanvasProject | undefined) {
    assertCloudScope(scope);
    const previous = openLocalCanvasProject(remote.id) ?? undefined;
    if (previous && (!expectedLocal || !canvasCloudContentMatches(previous, expectedLocal))) {
        markCloudCanvasConflict(scope, remote.id, remote);
        throw new CanvasBackendSubmitPausedError("加载期间画布又有修改，编辑已保留在本机");
    }
    const project = previous ? { ...remote, viewport: previous.viewport } : remote;
    useCanvasStore.setState((state) => ({ projects: previous
        ? state.projects.map((item) => item.id === project.id ? project : item)
        : [...state.projects, project] }));
    clearCanvasExternalRevisionConflict(scope, project.id);
    await rememberCloudBaseline(scope, remote);
    await flushCanvasStorePersistence();
    assertCloudScope(scope);
    updateCloudSaveProgress(scope, remote);
    if (!previous || !canvasCloudContentMatches(previous, project)) notifyCanvasRefresh(project, previous);
    return project;
}

function hasCloudDraft(local: CanvasProject, baseline: CanvasProject | undefined) {
    return !baseline || !canvasCloudContentMatches(local, baseline);
}

async function preserveCurrentCanvasDraft(scope: string, id: string) {
    const local = openLocalCanvasProject(id);
    if (!local) return;
    await preserveCanvasSyncDraft(local, scope);
    assertCloudScope(scope);
    const latest = openLocalCanvasProject(id);
    if (latest && !canvasCloudContentMatches(latest, local)) {
        throw new Error("画布在保存草稿期间又有修改，请重新加载云端版本");
    }
    return latest ?? undefined;
}

async function removeCloudCanvasFromCache(scope: string, id: string) {
    assertCloudScope(scope);
    useCanvasStore.getState().deleteProjects([id]);
    clearCanvasExternalRevisionConflict(scope, id);
    useSyncProgressStore.getState().setProjectProgress(id, null, scope);
    await forgetCloudBaseline(scope, id);
    await flushCanvasStorePersistence();
}

async function reconcileCloudCanvas(scope: string, id: string, baseline: CanvasProject | undefined, remote: CanvasProject | undefined, latest = false) {
    assertCloudScope(scope);
    let local = openLocalCanvasProject(id);
    if (!remote) {
        if (!local) return undefined;
        if (!baseline) return local;
        if (hasCloudDraft(local, baseline)) {
            markCloudCanvasConflict(scope, id);
            return local;
        }
        await removeCloudCanvasFromCache(scope, id);
        return undefined;
    }
    remote = projectWithDraftIds(remote, canvasIds(scope, id));
    if (baseline && (remote.revision ?? 0) < (baseline.revision ?? 0)) return local ?? undefined;
    if (!local) return applyCloudCanvas(scope, remote, undefined);
    if (!latest && baseline && baseline.title !== remote.title) {
        if (local.title !== baseline.title && local.title !== remote.title) {
            markCloudCanvasConflict(scope, id, remote);
            return local;
        }
        const title = remote.title;
        // 项目改名与各张画布的编辑独立，保留本机画布草稿。
        if (local.title !== title) {
            useCanvasStore.setState((state) => ({ projects: state.projects.map((project) => project.id === id ? { ...project, title } : project) }));
        }
        baseline = { ...baseline, title };
        await rememberCloudBaseline(scope, baseline);
        await flushCanvasStorePersistence();
        assertCloudScope(scope);
        local = openLocalCanvasProject(id);
        if (!local) return applyCloudCanvas(scope, remote, undefined);
    }
    if (canvasCloudContentMatches(local, remote)) {
        await acknowledgeCloudSave(scope, remote);
        return openLocalCanvasProject(id) ?? undefined;
    }
    if (hasCloudDraft(local, baseline)) {
        if (latest) {
            await preserveCurrentCanvasDraft(scope, id);
        } else if (!baseline || baseline.revision !== remote.revision) {
            markCloudCanvasConflict(scope, id, remote);
            return local;
        } else {
            if (!canvasBackendSubmitPaused(id, scope)) updateCloudSaveProgress(scope, baseline);
            return local;
        }
    }
    return applyCloudCanvas(scope, remote, local);
}

function hydrateCloudCanvases(scope: string) {
    const pending = cloudDirectoryLoads.get(scope);
    if (pending) return pending;
    const loading = refreshCloudDirectory(scope).then(() => {
        loadedCloudDirectories.add(scope);
    }).finally(() => {
        cloudDirectoryLoads.delete(scope);
    });
    cloudDirectoryLoads.set(scope, loading);
    return loading;
}

async function refreshCloudDirectory(scope: string) {
    assertCloudScope(scope);
    const cached = await Promise.all(useCanvasStore.getState().projects.map(async ({ id }) => ({ id, baseline: await readCloudBaseline(scope, id) })));
    assertCloudScope(scope);
    const canvases = await listCloudCanvases();
    assertCloudScope(scope);
    const remoteIds = new Set(canvases.map(({ id }) => String(id)));
    // 卡片和预览依赖完整图，缓存的画布版本和项目名称同时匹配时可直接复用。
    for (let offset = 0; offset < canvases.length; offset += 8) {
        await Promise.all(canvases.slice(offset, offset + 8).map(({ id, revision, project_title }) => {
            const canvasId = String(id);
            return withCloudCanvasChange(scope, canvasId, async () => {
                const baseline = await readCloudBaseline(scope, canvasId);
                if (baseline?.revision === revision && baseline.title === project_title && openLocalCanvasProject(canvasId)) {
                    if (!canvasBackendSubmitPaused(canvasId, scope)) updateCloudSaveProgress(scope, baseline);
                    return;
                }
                await reconcileCloudCanvas(scope, canvasId, baseline, await getCloudCanvasIfPresent(canvasId));
            });
        }));
    }
    await Promise.all(cached.filter(({ id, baseline }) => baseline && !remoteIds.has(id)).map(({ id, baseline }) => withCloudCanvasChange(scope, id, async () => {
        if (baseline !== await readCloudBaseline(scope, id)) return;
        await reconcileCloudCanvas(scope, id, baseline, await getCloudCanvasIfPresent(id));
    })));
}

export async function loadLocalCanvasProject(id: string, options: { latest?: boolean } = {}) {
    const scope = getActiveUserScope();
    const project = await withCloudCanvasChange(scope, id, async () => {
        await flushCanvasStorePersistence();
        const baseline = await readCloudBaseline(scope, id);
        return reconcileCloudCanvas(scope, id, baseline, await getCloudCanvasIfPresent(id), options.latest);
    });
    if (project && !loadedCloudDirectories.has(scope)) {
        void hydrateCloudCanvases(scope).catch((error: unknown) => {
            if (getActiveUserScope() === scope) console.warn("云端画布目录加载失败", error);
        });
    }
    return project;
}

export async function readLocalCanvasProject(id: string): Promise<CanvasProject> {
    const project = openLocalCanvasProject(id);
    if (!project) throw new Error("本地画布不存在");
    await flushCanvasStorePersistence();
    return openLocalCanvasProject(id) ?? project;
}

export async function persistCanvasDocument(id: string, patch: CanvasDocumentPersistPatch) {
    if (!openLocalCanvasProject(id)) throw new Error("本地画布不存在");
    useCanvasStore.getState().updateProject(id, patch);
    await saveLocalCanvasProject(id);
}

export async function persistCanvasTimeline(id: string, timeline: NonNullable<CanvasProject["timeline"]>) {
    await persistCanvasDocument(id, { timeline });
}

export function refreshLocalCanvasProjectIfChanged(id: string) {
    return loadLocalCanvasProject(id);
}

export function holdExternalCanvasRevisionForEditor(project: CanvasProject, scope = getActiveUserScope()) {
    applyExternalCanvasRevision(project, { scope, hasUnsyncedEdits: true });
}

export function pendingExternalCanvasRevision(id: string) {
    return canvasExternalRevisionConflict(getActiveUserScope(), id);
}

export async function acceptExternalCanvasRevision(id: string) {
    const scope = getActiveUserScope();
    return withCloudCanvasChange(scope, id, async () => {
        if (!canvasExternalRevisionConflict(scope, id)) return undefined;
        const remote = await getCloudCanvasIfPresent(id);
        assertCloudScope(scope);
        if (!remote) {
            markCloudCanvasConflict(scope, id);
            throw new CanvasBackendSubmitPausedError("云端画布已删除，当前编辑已保留在本机");
        }
        const local = await preserveCurrentCanvasDraft(scope, id);
        return applyCloudCanvas(scope, projectWithDraftIds(remote, canvasIds(scope, id)), local);
    });
}

export async function restoreLocalCanvasProjectFromHistory(id: string, options: { snapshotId: string; revision: number }) {
    const drafts = await readCanvasSyncDrafts(id);
    const snapshot = drafts.find((draft) => draft.id === options.snapshotId);
    const scope = getActiveUserScope();
    return withCloudCanvasChange(scope, id, async () => {
        const previous = await preserveCurrentCanvasDraft(scope, id);
        if (!snapshot) {
            const remote = await restoreCloudCanvasRevision(id, options.snapshotId, options.revision);
            return applyCloudCanvas(scope, projectWithDraftIds(remote, canvasIds(scope, id)), previous);
        }
        if (!previous) throw new Error("本地画布不存在");
        const restored = { ...snapshot.project, title: previous.title, revision: previous.revision, createdAt: previous.createdAt, viewport: previous.viewport };
        useCanvasStore.setState((state) => ({ projects: state.projects.map((project) => project.id === id ? restored : project) }));
        await saveCloudCanvas(scope, id, {});
        const saved = openLocalCanvasProject(id) ?? restored;
        notifyCanvasRefresh(saved, previous);
        return saved;
    });
}

export async function deleteLocalCanvasProjects(ids: readonly string[], options: { purge?: boolean } = {}) {
    const selected = [...new Set(ids)];
    const snapshots = selected.map(openLocalCanvasProject).filter((project): project is CanvasProject => Boolean(project));
    const scope = getActiveUserScope();
    selected.forEach((id) => clearSaveTimer(scope, id));
    await Promise.all(selected.map((id) => withCloudCanvasChange(scope, id, async () => {
        await flushCanvasStorePersistence();
        assertCloudScope(scope);
        try {
            await deleteCloudCanvas(id);
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        assertCloudScope(scope);
        if (options.purge) {
            try {
                await purgeCloudCanvas(id);
            } catch (error) {
                if (!(error instanceof ApiError) || error.status !== 404) throw error;
            }
            assertCloudScope(scope);
            useCanvasHistoryStore.getState().removeDeletedHistoryItem(id);
        } else {
            const snapshot = openLocalCanvasProject(id);
            if (snapshot) useCanvasHistoryStore.getState().recordDeletedProjects([snapshot]);
        }
        await removeCloudCanvasFromCache(scope, id);
    })));
    return snapshots;
}
