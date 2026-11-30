import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getActiveUserScope } from "@/lib/user-scope";
import { cloudRequest } from "@/services/canvas-cloud-client";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType } from "@/types/canvas";

function numericId(value: string | number) {
    if (typeof value === "string" && !/^[1-9]\d*$/u.test(value)) return undefined;
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function drawingIdentityKey(canvasId: string | number, drawingId: string) {
    return `infinite-canvas:drawing-id:${canvasId}:${drawingId}`;
}

export function assertDrawingScope(scope: string) {
    if (scope !== getActiveUserScope()) throw new Error("工作区已切换，本地画板草稿已保留");
}

export async function readCloudDrawingId(canvasId: string | number, drawingId: string, scope = getActiveUserScope()) {
    const canonical = numericId(drawingId);
    if (canonical) return canonical;
    const stored = await localForageStorageForScope(scope).getItem(drawingIdentityKey(canvasId, drawingId));
    return stored ? numericId(stored) : undefined;
}

export async function ensureCloudDrawingId(canvasId: string | number, drawingId: string, scope = getActiveUserScope()) {
    assertDrawingScope(scope);
    if (!numericId(canvasId)) throw new Error("画布尚未获得云端 ID");
    const existing = await readCloudDrawingId(canvasId, drawingId, scope);
    assertDrawingScope(scope);
    if (existing) return existing;

    const storageKey = drawingIdentityKey(canvasId, drawingId);
    return navigator.locks.request(`${storageKey}:${scope}`, async () => {
        assertDrawingScope(scope);
        const existing = await readCloudDrawingId(canvasId, drawingId, scope);
        assertDrawingScope(scope);
        if (existing) return existing;
        const { id } = await cloudRequest<{ id: number }>(`/canvases/${canvasId}/drawings`, {
            method: "POST",
            body: {
                engine: "excalidraw",
                document_json: JSON.stringify({
                    version: 2,
                    engine: "excalidraw",
                    snapshot: { elements: [], appState: {}, files: {} },
                    shapeCount: 0,
                    pageCount: 1,
                }),
            },
        });
        if (typeof id !== "number" || !numericId(id)) throw new Error("服务端未返回有效的画板 ID");
        await localForageStorageForScope(scope).setItem(storageKey, String(id));
        assertDrawingScope(scope);
        return id;
    });
}

export async function ensureCanvasDraftDrawingIds(canvasId: string | number, project: CanvasProject, scope = getActiveUserScope()) {
    const ids = new Set(project.nodes.flatMap((node) => {
        const id = node.metadata?.drawingId;
        return node.type === CanvasNodeType.Drawing && id && !numericId(id) ? [id] : [];
    }));
    const pairs = await Promise.all([...ids].map(async (id) => [id, await ensureCloudDrawingId(canvasId, id, scope)] as const));
    return Object.fromEntries(pairs);
}
