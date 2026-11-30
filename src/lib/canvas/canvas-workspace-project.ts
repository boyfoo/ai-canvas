export type CanvasWorkspaceProjectRecord = {
    id: string;
    createdAt: string;
    updatedAt: string;
    workspaceProjectId?: string;
};

/** An exported canvas without group information forms its own project. */
export function canvasWorkspaceProjectId(canvas: Pick<CanvasWorkspaceProjectRecord, "id" | "workspaceProjectId">) {
    return (typeof canvas.workspaceProjectId === "string" && canvas.workspaceProjectId.trim()) || canvas.id;
}

export function listCanvasWorkspaceProjectCanvases<T extends CanvasWorkspaceProjectRecord>(canvases: readonly T[], currentCanvasId: string): T[] {
    const current = canvases.find((canvas) => canvas.id === currentCanvasId);
    if (!current) return [];
    const workspaceProjectId = canvasWorkspaceProjectId(current);
    return canvases.filter((canvas) => canvasWorkspaceProjectId(canvas) === workspaceProjectId).sort(compareCanvasCreationOrder);
}

export function listCanvasWorkspaceProjectRoots<T extends CanvasWorkspaceProjectRecord>(canvases: readonly T[]): T[] {
    const groups = new Map<string, T[]>();
    for (const canvas of canvases) {
        const workspaceProjectId = canvasWorkspaceProjectId(canvas);
        const group = groups.get(workspaceProjectId);
        if (group) group.push(canvas);
        else groups.set(workspaceProjectId, [canvas]);
    }
    return [...groups.values()].map((group) => group.sort(compareCanvasCreationOrder)[0]);
}

/** Collect media across every canvas in the workspace, before choosing a cover. */
export function previewNodesForWorkspaceProject<T extends CanvasWorkspaceProjectRecord & { nodes: Array<{ type: string; metadata?: { storageKey?: string; content?: string; previewContent?: string; videoPreview?: { content?: string; storageKey?: string } } }> }>(canvases: readonly T[], projectId: string): T["nodes"] {
    return canvases
        .filter((canvas) => canvasWorkspaceProjectId(canvas) === projectId)
        .flatMap((canvas) => canvas.nodes)
        .filter((node) => (node.type === "image" || node.type === "video") && Boolean(node.metadata?.storageKey || node.metadata?.content || node.metadata?.previewContent || node.metadata?.videoPreview?.content || node.metadata?.videoPreview?.storageKey)) as T["nodes"];
}

export function canvasIdsForWorkspaceProjects<T extends CanvasWorkspaceProjectRecord>(canvases: readonly T[], selectedCanvasIds: readonly string[]): string[] {
    const selectedWorkspaceProjectIds = new Set(selectedCanvasIds.flatMap((id) => {
        const canvas = canvases.find((item) => item.id === id);
        return canvas ? [canvasWorkspaceProjectId(canvas)] : [];
    }));
    return canvases
        .filter((canvas) => selectedWorkspaceProjectIds.has(canvasWorkspaceProjectId(canvas)))
        .slice()
        .sort(compareCanvasCreationOrder)
        .map((canvas) => canvas.id);
}

function compareCanvasCreationOrder(left: CanvasWorkspaceProjectRecord, right: CanvasWorkspaceProjectRecord) {
    const created = String(left.createdAt ?? left.updatedAt ?? "").localeCompare(String(right.createdAt ?? right.updatedAt ?? ""));
    return created || left.id.localeCompare(right.id, undefined, { numeric: true });
}
