import type { CanvasProject } from "../../stores/canvas/use-canvas-store";
import type { CanvasConnection, CanvasNodeData } from "../../types/canvas";

type IdMap<T extends string | number = string | number> = Readonly<Record<string, T>>;

export type CanvasIdMaps<T extends string | number = number> = {
    nodes: IdMap<T>;
    connections: IdMap<T>;
    clips: IdMap<T>;
    drawings?: IdMap<T>;
};

const specialNodeReferences = new Set([
    "parentId", "versionStackOwnerId", "batchRootId", "batchChildIds", "primaryImageId",
    "referenceSetId", "videoReferenceOrder",
]);

// These subdocuments own IDs outside the current canvas graph.
const independentDocuments = new Set([
    "importSource", "pluginData", "pluginNodeId", "providerOptions", "reusableWorkflow", "workflowParameters",
]);

function remapId(id: string, map?: IdMap) {
    return map && Object.hasOwn(map, id) ? String(map[id]) : id;
}

function remapNodeEffectKey(key: string, nodes: IdMap) {
    const prefix = "attach-node:";
    if (!key.startsWith(prefix)) return key;
    const outputSeparator = key.lastIndexOf(":");
    if (!/^\d+$/.test(key.slice(outputSeparator + 1))) return key;
    // 任务 ID 和插件节点 ID 可以带冒号，优先匹配最长的已知节点 ID。
    let nodeSeparator = key.indexOf(":", prefix.length);
    while (nodeSeparator !== -1 && nodeSeparator < outputSeparator) {
        const nodeId = key.slice(nodeSeparator + 1, outputSeparator);
        if (Object.hasOwn(nodes, nodeId)) {
            return `${key.slice(0, nodeSeparator + 1)}${nodes[nodeId]}${key.slice(outputSeparator)}`;
        }
        nodeSeparator = key.indexOf(":", nodeSeparator + 1);
    }
    return key;
}

function hasMappings(map?: IdMap) {
    if (!map) return false;
    for (const id in map) {
        if (Object.hasOwn(map, id)) return true;
    }
    return false;
}

function mapChanged<T>(items: T[], transform: (item: T) => T) {
    const next = items.map(transform);
    return next.some((item, index) => item !== items[index]) ? next : items;
}

function remapIdentity<T extends { id: string }>(item: T, map: IdMap): T {
    const id = remapId(item.id, map);
    return id === item.id ? item : { ...item, id };
}

/** Remap references in the shared canvas document and in its serialized JSON fields. */
export function remapCanvasReferences<T>(value: T, maps: CanvasIdMaps<string | number>): T {
    if (!hasMappings(maps.nodes) && !hasMappings(maps.connections) && !hasMappings(maps.clips) && !hasMappings(maps.drawings)) return value;

    function walk(entry: unknown, field = "", parent = "", record?: Record<string, unknown>): unknown {
        if (independentDocuments.has(field)) return entry;
        if (Array.isArray(entry)) return mapChanged(entry, (item) => walk(item, field, parent, record));
        if (typeof entry === "string") {
            if (field === "drawingId") return remapId(entry, maps.drawings);
            if (field === "connectionId" || field === "connectionIds") return remapId(entry, maps.connections);
            if (field === "clipId" || field === "clipIds") return remapId(entry, maps.clips);
            if (field === "generationEffectKeys" || field === "effectKey") return remapNodeEffectKey(entry, maps.nodes);
            const assistantNode = field === "id" && parent === "references"
                && (record?.kind === "canvas" || (typeof record?.type === "string" && typeof record?.title === "string"));
            const nodeReference = field === "nodeId" || field === "nodeIds" || /NodeIds?$/.test(field) || specialNodeReferences.has(field)
                || (field === "instanceId" && parent === "workflowSlot") || parent === "characterViewNodeIds" || assistantNode;
            if (nodeReference && !(field === "nodeId" && (parent === "workflowSlot" || record?.directMedia))) {
                return remapId(entry, maps.nodes);
            }
            if (field === "prompt" || field.endsWith("Prompt") || field === "composerContent" || field === "content" || field === "text" || field === "mentionToken"
                || parent === "promptTemplateVariables" || parent.endsWith("PromptTemplateVariables")) {
                return entry.replace(/@\[(node|legacy-slot):([^\]]+)\]/g, (_, kind: string, id: string) => `@[${kind}:${remapId(id, maps.nodes)}]`);
            }
            return entry;
        }
        if (!entry || typeof entry !== "object") return entry;

        const original = entry as Record<string, unknown>;
        let updated: Record<string, unknown> | undefined;
        for (const [key, child] of Object.entries(original)) {
            const next = walk(child, key, field, original);
            if (next !== child) {
                updated ??= { ...original };
                updated[key] = next;
            }
        }
        return updated ?? entry;
    }

    return walk(value) as T;
}

export function remapCanvasNodeIds(node: CanvasNodeData, maps: CanvasIdMaps<string | number>) {
    return remapIdentity(remapCanvasReferences(node, maps), maps.nodes);
}

export function remapCanvasConnectionIds(connection: CanvasConnection, maps: CanvasIdMaps<string | number>) {
    return remapIdentity(remapCanvasReferences(connection, maps), maps.connections);
}

export function remapCanvasProjectIds(project: CanvasProject, maps: CanvasIdMaps<string | number>): CanvasProject {
    const content = remapCanvasReferences(project, maps);
    const nodes = mapChanged(content.nodes, (node) => remapIdentity(node, maps.nodes));
    const connections = mapChanged(content.connections, (connection) => remapIdentity(connection, maps.connections));
    let timeline = content.timeline;
    if (timeline) {
        const clips = mapChanged(timeline.clips, (clip) => remapIdentity(clip, maps.clips));
        if (clips !== timeline.clips) timeline = { ...timeline, clips };
    }
    return nodes === content.nodes && connections === content.connections && timeline === content.timeline
        ? content
        : { ...content, nodes, connections, timeline };
}
