import { nanoid } from "nanoid";

import { cloneCanvasDrawing, type CanvasDrawingSnapshot } from "@/lib/canvas/canvas-drawing-storage";
import { remapCanvasProjectIds } from "@/lib/canvas/canvas-id-remap";
import { createLocalCanvasDraft, deleteLocalCanvasProjects, saveLocalCanvasProject } from "@/services/local-workspace-repository";
import { storageProviderURL } from "@/services/storage-provider";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";

export function rekeyCanvasProjectDrafts(project: CanvasProject, extraDrawingIds: readonly string[] = []) {
    const sourceDrawingIds = new Set(extraDrawingIds);
    for (const { metadata } of project.nodes) {
        if (metadata?.drawingId) sourceDrawingIds.add(metadata.drawingId);
    }
    const drawings = Object.fromEntries(Array.from(sourceDrawingIds, (id) => [id, `drawing-${nanoid()}`]));
    const ids = {
        nodes: Object.fromEntries(project.nodes.map(({ id }) => [id, `node-${nanoid()}`])),
        connections: Object.fromEntries(project.connections.map(({ id }) => [id, `connection-${nanoid()}`])),
        clips: Object.fromEntries((project.timeline?.clips ?? []).map(({ id }) => [id, `clip-${nanoid()}`])),
        drawings,
    };
    return { project: remapCanvasProjectIds(project, ids), drawings };
}

export async function saveCopiedCanvasDrawingMetadata(canvasId: string, drawings: ReadonlyMap<string, CanvasDrawingSnapshot>) {
    if (!drawings.size) return;
    const store = useCanvasStore.getState();
    const canvas = store.openProject(canvasId);
    if (!canvas) throw new Error("绘图所属的画布不存在");
    store.updateProject(canvasId, { nodes: canvas.nodes.map((node) => {
        const saved = node.metadata?.drawingId && drawings.get(node.metadata.drawingId);
        if (!saved) return node;
        return { ...node, metadata: {
            ...node.metadata,
            drawingEngine: saved.engine,
            drawingRevision: saved.revision,
            drawingUpdatedAt: saved.updatedAt,
            drawingShapeCount: saved.shapeCount,
            drawingPageCount: saved.pageCount,
            drawingPreviewStorageKey: saved.previewStorageKey,
            drawingPreviewUrl: storageProviderURL(saved.previewStorageKey),
        } };
    }) });
    await saveLocalCanvasProject(canvasId);
}

export async function copyCanvasProject(source: CanvasProject, workspaceProjectId?: string) {
    const { project, drawings } = rekeyCanvasProjectDrafts(source);
    const copy = await createLocalCanvasDraft(project, workspaceProjectId);
    try {
        await saveLocalCanvasProject(copy.id);
        const results = await Promise.allSettled(Object.entries(drawings).map(async ([originalId, draftId]) => ({
            draftId,
            saved: await cloneCanvasDrawing(source.id, originalId, draftId, copy.id),
        })));
        const savedDrawings = new Map<string, CanvasDrawingSnapshot>();
        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            if (result.value.saved) savedDrawings.set(result.value.draftId, result.value.saved);
        }
        await saveCopiedCanvasDrawingMetadata(copy.id, savedDrawings);
        return copy;
    } catch (error) {
        try {
            await deleteLocalCanvasProjects([copy.id], { purge: true });
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "画布复制失败，副本未能清理");
        }
        throw error;
    }
}
