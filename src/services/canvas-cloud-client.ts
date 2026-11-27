import { canonicalize } from "json-canonicalize";
import { DEFAULT_CANVAS_BACKGROUND_MODE } from "@/lib/canvas/canvas-appearance";
import { canvasWorkspaceProjectId } from "@/lib/canvas/canvas-workspace-project";
import type { CloudAccount } from "@/lib/user-session";
import { ApiError } from "@/services/api/request";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineProject } from "@/types/timeline";

const ACCESS_TOKEN_KEY = "canvas:access-token";

export function cloudUtcTimestamp(value: string): string {
    return `${value.replace(" ", "T")}Z`;
}

export async function cloudRequest<T>(path: string, options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
} = {}): Promise<T> {
    if (!path.startsWith("/")) throw new Error("画布同步接口需要相对路径");
    const { method = "GET", body, signal } = options;
    const token = path === "/session" && method === "POST" ? null : window.localStorage.getItem(ACCESS_TOKEN_KEY);
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(`/canvas-sync${path}`, {
        method,
        credentials: "omit",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
    });
    if (!response.ok) {
        if (response.status === 401 && token && window.localStorage.getItem(ACCESS_TOKEN_KEY) === token) {
            window.localStorage.removeItem(ACCESS_TOKEN_KEY);
        }
        const failure = await response.json().catch(() => undefined) as { message?: string; reason?: string } | undefined;
        throw new ApiError(failure?.message || `画布同步请求失败（HTTP ${response.status}）`, { status: response.status, reason: failure?.reason });
    }
    return await (response.status === 204 ? undefined : response.json()) as T;
}

export async function loginCloudWorkspace(input: { username: string; password: string }) {
    const { user, access_token } = await cloudRequest<{ user: CloudAccount; access_token: string }>("/session", { method: "POST", body: input });
    if (!access_token) throw new Error("登录服务未返回令牌");
    window.localStorage.setItem(ACCESS_TOKEN_KEY, access_token);
    return user;
}

export type CloudCanvasRow = {
    id: string;
    project_id: string;
    project_title: string;
    canvas_title: string;
    revision: number;
    created_at: string;
    updated_at: string;
    settings_json: string;
};

type NodeRow = {
    id: string;
    type: CanvasNodeData["type"];
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    sort_order: number;
    parent_node_id: string | null;
    version_owner_node_id: string | null;
    data_json: string;
};

type ConnectionRow = {
    id: string;
    from_node_id: string;
    to_node_id: string;
    from_handle_id: string | null;
    to_handle_id: string | null;
    sort_order: number;
    data_json: string;
};

type ClipRow = {
    id: string;
    track_id: string;
    start_ms: number;
    duration_ms: number;
    sort_order: number;
    data_json: string;
};

type CloudCanvasGraph = {
    canvas: CloudCanvasRow;
    nodes: NodeRow[];
    connections: ConnectionRow[];
    timeline: { settings_json: string; clips: ClipRow[] } | null;
};

export type CloudCanvasRevision = {
    id: string;
    revision: number;
    created_at: string;
    title: string;
    node_count: number;
    connection_count: number;
    payload_bytes: number;
    content_updated_at: string;
    reason: "manual" | "before_restore";
};

type CanvasSettings = Pick<CanvasProject, "projectId" | "folderId" | "chatSessions" | "activeChatId" | "starterMode" | "appearance" | "backgroundMode" | "showImageInfo" | "directorScenes">;
type NodeSettings = Pick<CanvasNodeData, "createdAt" | "updatedAt" | "metadata">;
type ConnectionSettings = Omit<CanvasConnection, "id" | "fromNodeId" | "toNodeId" | "fromHandleId" | "toHandleId">;
type ClipSettings = Omit<TimelineClip, "id" | "trackId" | "startMs" | "durationMs">;

function canvasSettings(project: CanvasProject) {
    const { projectId, folderId, chatSessions, activeChatId, starterMode, appearance, backgroundMode, showImageInfo, directorScenes } = project;
    return canonicalize({ projectId, folderId, chatSessions, activeChatId, starterMode, appearance, backgroundMode, showImageInfo, directorScenes });
}

function encodeNode(node: CanvasNodeData, sort_order: number): NodeRow {
    const { id, type, title, position, width, height, parentId, createdAt, updatedAt, metadata } = node;
    const { versionStackOwnerId, ...data } = metadata ?? {};
    return {
        id, type, title, x: position.x, y: position.y, width, height, sort_order,
        parent_node_id: parentId || null,
        version_owner_node_id: versionStackOwnerId || null,
        data_json: canonicalize({ createdAt, updatedAt, metadata: metadata ? data : undefined }),
    };
}

function encodeConnection(connection: CanvasConnection, sort_order: number): ConnectionRow {
    const { id, fromNodeId, toNodeId, fromHandleId, toHandleId, ...settings } = connection;
    return {
        id, from_node_id: fromNodeId, to_node_id: toNodeId,
        from_handle_id: fromHandleId || null, to_handle_id: toHandleId || null,
        sort_order, data_json: canonicalize(settings),
    };
}

function encodeClip(clip: TimelineClip, sort_order: number): ClipRow {
    const { id, trackId, startMs, durationMs, ...settings } = clip;
    return { id, track_id: trackId, start_ms: Math.round(startMs), duration_ms: Math.round(durationMs), sort_order, data_json: canonicalize(settings) };
}

function graphToProject({ canvas, nodes, connections, timeline }: CloudCanvasGraph): CanvasProject {
    const settings = JSON.parse(canvas.settings_json) as Partial<CanvasSettings>;
    return {
        ...settings,
        id: canvas.id,
        workspaceProjectId: canvas.project_id,
        title: canvas.project_title,
        canvasTitle: canvas.canvas_title || undefined,
        revision: canvas.revision,
        createdAt: cloudUtcTimestamp(canvas.created_at),
        updatedAt: cloudUtcTimestamp(canvas.updated_at),
        chatSessions: settings.chatSessions ?? [],
        activeChatId: settings.activeChatId ?? null,
        backgroundMode: settings.backgroundMode ?? DEFAULT_CANVAS_BACKGROUND_MODE,
        showImageInfo: settings.showImageInfo ?? false,
        viewport: { x: 0, y: 0, k: 1 },
        directorScenes: settings.directorScenes ?? [],
        nodes: nodes.slice().sort(byOrder).map((node) => {
            const data = JSON.parse(node.data_json) as NodeSettings;
            return {
                ...data,
                id: node.id, type: node.type, title: node.title,
                position: { x: node.x, y: node.y }, width: node.width, height: node.height,
                parentId: node.parent_node_id ?? undefined,
                metadata: node.version_owner_node_id ? { ...data.metadata, versionStackOwnerId: node.version_owner_node_id } : data.metadata,
            };
        }),
        connections: connections.slice().sort(byOrder).map((connection) => ({
            ...JSON.parse(connection.data_json) as ConnectionSettings,
            id: connection.id, fromNodeId: connection.from_node_id, toNodeId: connection.to_node_id,
            fromHandleId: connection.from_handle_id ?? undefined, toHandleId: connection.to_handle_id ?? undefined,
        })),
        timeline: timeline ? {
            ...JSON.parse(timeline.settings_json) as Omit<TimelineProject, "clips">,
            clips: timeline.clips.slice().sort(byOrder).map((clip) => ({
                ...JSON.parse(clip.data_json) as ClipSettings,
                id: clip.id, trackId: clip.track_id, startMs: clip.start_ms, durationMs: clip.duration_ms,
            })),
        } : undefined,
    };
}

function byOrder(left: { sort_order: number }, right: { sort_order: number }) {
    return left.sort_order - right.sort_order;
}

function diffRows<T extends { id: string }>(current: T[], previous: T[]) {
    const remaining = new Map(previous.map((row) => [row.id, row]));
    const changed = current.filter((row) => {
        const original = remaining.get(row.id);
        remaining.delete(row.id);
        return !original || canonicalize(original) !== canonicalize(row);
    });
    return { upsert: changed.length ? changed : undefined, deleted: remaining.size ? [...remaining.keys()] : undefined };
}

function timelineSettings({ clips: _clips, ...settings }: TimelineProject) {
    return canonicalize(settings);
}

export function cloudCanvasPatch(project: CanvasProject, baseline: CanvasProject, checkpoint = false) {
    const nodes = diffRows(project.nodes.map(encodeNode), baseline.nodes.map(encodeNode));
    const connections = diffRows(project.connections.map(encodeConnection), baseline.connections.map(encodeConnection));
    let timeline;
    if (project.timeline) {
        const settings = timelineSettings(project.timeline);
        const previous = baseline.timeline;
        const clips = diffRows(project.timeline.clips.map(encodeClip), previous?.clips.map(encodeClip) ?? []);
        if (!previous || settings !== timelineSettings(previous) || clips.upsert || clips.deleted) {
            timeline = { settings_json: settings, upsert_clips: clips.upsert, delete_clip_ids: clips.deleted };
        }
    } else if (baseline.timeline) {
        timeline = null;
    }
    const settings = canvasSettings(project);
    const canvasTitle = project.canvasTitle?.trim() ?? "";
    return {
        base_revision: baseline.revision ?? 0,
        project_title: project.title === baseline.title ? undefined : project.title,
        canvas_title: canvasTitle === (baseline.canvasTitle?.trim() ?? "") ? undefined : canvasTitle,
        settings_json: settings === canvasSettings(baseline) ? undefined : settings,
        upsert_nodes: nodes.upsert,
        delete_node_ids: nodes.deleted,
        upsert_connections: connections.upsert,
        delete_connection_ids: connections.deleted,
        timeline,
        checkpoint: checkpoint || undefined,
    };
}

export function canvasCloudContentMatches(project: CanvasProject, baseline: CanvasProject) {
    const { base_revision: _revision, ...changes } = cloudCanvasPatch(project, baseline);
    return !Object.values(changes).some((value) => value !== undefined);
}

function canvasPath(id: string): `/canvases/${string}` {
    return `/canvases/${encodeURIComponent(id)}`;
}

export function listCloudCanvases(signal?: AbortSignal) {
    return cloudRequest<CloudCanvasRow[]>("/canvases", { signal });
}

export async function getCloudCanvas(id: string, signal?: AbortSignal) {
    return graphToProject(await cloudRequest<CloudCanvasGraph>(canvasPath(id), { signal }));
}

export async function createCloudCanvas(project: CanvasProject) {
    const canvas = await cloudRequest<CloudCanvasRow>("/canvases", {
        method: "POST",
        body: { id: project.id, project_id: canvasWorkspaceProjectId(project), project_title: project.title, canvas_title: project.canvasTitle?.trim() ?? "", settings_json: canvasSettings(project) },
    });
    return graphToProject({ canvas, nodes: [], connections: [], timeline: null });
}

export async function patchCloudCanvas(id: string, body: ReturnType<typeof cloudCanvasPatch>) {
    const result = await cloudRequest<Pick<CloudCanvasRow, "revision" | "updated_at" | "project_title" | "canvas_title">>(canvasPath(id), { method: "PATCH", body });
    return {
        revision: result.revision,
        updatedAt: cloudUtcTimestamp(result.updated_at),
        title: result.project_title,
        canvasTitle: result.canvas_title || undefined,
    };
}

export function deleteCloudCanvas(id: string) {
    return cloudRequest<void>(canvasPath(id), { method: "DELETE" });
}

export function purgeCloudCanvas(id: string) {
    return cloudRequest<void>(`${canvasPath(id)}/purge`, { method: "DELETE" });
}

export function listCloudCanvasRevisions(id: string, signal?: AbortSignal) {
    return cloudRequest<CloudCanvasRevision[]>(`${canvasPath(id)}/revisions`, { signal });
}

export async function getCloudCanvasRevision(id: string, revisionId: string, signal?: AbortSignal) {
    const { graph, revision } = await cloudRequest<{ graph: CloudCanvasGraph; revision: CloudCanvasRevision }>(`${canvasPath(id)}/revisions/${encodeURIComponent(revisionId)}`, { signal });
    return { project: graphToProject(graph), revision };
}

export async function restoreCloudCanvasRevision(id: string, revisionId: string, baseRevision: number) {
    return graphToProject(await cloudRequest<CloudCanvasGraph>(`${canvasPath(id)}/revisions/${encodeURIComponent(revisionId)}/restore`, {
        method: "POST",
        body: { base_revision: baseRevision },
    }));
}
