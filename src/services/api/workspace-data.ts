import { cloudUtcTimestamp, getCloudCanvas, getCloudCanvasRevision, listCloudCanvasRevisions, type CloudCanvasRevision } from "@/services/canvas-cloud-client";
import type { Asset } from "@/stores/use-asset-store";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { http, type HttpRequestConfig } from "@/services/api/request";

export type AssetFolder = {
    id: string;
    name: string;
    position: number;
    createdAt: string;
    updatedAt: string;
};

export type CanvasLibrarySummary = Pick<CanvasProject, "id" | "workspaceProjectId" | "projectId" | "folderId" | "title" | "revision" | "createdAt" | "updatedAt"> & {
    nodeCount: number;
    previewNodes: CanvasProject["nodes"];
};

export function listAssetFolders(config?: HttpRequestConfig) {
    return http.get<{ folders: AssetFolder[] }>("/asset-folders", config);
}

export function createAssetFolder(name: string, config?: HttpRequestConfig) {
    return http.post<{ folder: AssetFolder }>("/asset-folders", { name }, config);
}

export function updateAssetFolder(id: string, name: string, config?: HttpRequestConfig) {
    return http.patch<{ folder: AssetFolder }>(`/asset-folders/${encodeURIComponent(id)}`, { name }, config);
}

export function deleteAssetFolder(id: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string }>(`/asset-folders/${encodeURIComponent(id)}`, config);
}

export function moveAssetsToFolder(assetIds: string[], folderId = "", config?: HttpRequestConfig) {
    return http.patch<{ assetIds: string[]; folderId: string }>("/assets/folder", { assetIds, folderId }, config);
}

export function getWorkspaceAsset(id: string, signal?: AbortSignal, config?: HttpRequestConfig) {
    return http.get<{ asset: Asset }>(`/assets/${encodeURIComponent(id)}`, { signal, ...config });
}

export type WorkspaceAssetSummary = {
    id: string;
    folderId?: string;
    kind?: string;
    category?: string;
    status?: string;
    title: string;
    createdAt: string;
    updatedAt: string;
};

export function putWorkspaceAsset(id: string, asset: Asset, config?: HttpRequestConfig) {
    return http.put<{ asset: WorkspaceAssetSummary }>(`/assets/${encodeURIComponent(id)}`, { asset }, config);
}

export function deleteWorkspaceAssetRecord(id: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string }>(`/assets/${encodeURIComponent(id)}`, config);
}

export type CanvasHistoryEntry = {
    id: string;
    canvasId: string;
    revision: number;
    title: string;
    nodeCount: number;
    connectionCount: number;
    payloadBytes: number;
    reason: "automatic" | "manual" | "before_restore";
    createdAt: string;
    contentUpdatedAt: string;
};

function canvasHistoryEntry(id: string, row: CloudCanvasRevision): CanvasHistoryEntry {
    return {
        id: String(row.id),
        canvasId: id,
        revision: row.revision,
        title: row.title,
        nodeCount: row.node_count,
        connectionCount: row.connection_count,
        payloadBytes: row.payload_bytes,
        reason: row.reason,
        createdAt: cloudUtcTimestamp(row.created_at),
        contentUpdatedAt: cloudUtcTimestamp(row.content_updated_at),
    };
}

export async function listCanvasHistory(id: string, signal?: AbortSignal) {
    const [rows, project] = await Promise.all([listCloudCanvasRevisions(id, signal), getCloudCanvas(id, signal)]);
    return { snapshots: rows.map((row) => canvasHistoryEntry(id, row)), currentRevision: project.revision ?? 0 };
}

export async function getCanvasHistoryEntry(id: string, snapshotId: string, signal?: AbortSignal) {
    const { project, revision } = await getCloudCanvasRevision(id, snapshotId, signal);
    return { project, snapshot: canvasHistoryEntry(id, revision) };
}
