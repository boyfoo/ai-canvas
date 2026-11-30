import { nanoid } from "nanoid";

import { remapCanvasConnectionIds, remapCanvasNodeIds } from "@/lib/canvas/canvas-id-remap";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

export type CanvasImportSnapshot = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

/** 把导入的节点和连线接在当前画布后面；保存失败时调用方仍持有原来的快照，可以整页撤回去。 */
export function appendCanvasImport(current: CanvasImportSnapshot, importedNodes: CanvasNodeData[], importedConnections: CanvasConnection[]): CanvasImportSnapshot {
    const ids = {
        nodes: Object.fromEntries(importedNodes.map(({ id }) => [id, `node-${nanoid()}`])),
        connections: Object.fromEntries(importedConnections.map(({ id }) => [id, `connection-${nanoid()}`])),
        clips: {},
    };
    if (importedConnections.some(({ fromNodeId, toNodeId }) => !Object.hasOwn(ids.nodes, fromNodeId) || !Object.hasOwn(ids.nodes, toNodeId))) {
        throw new Error("导入连线引用了不存在的节点");
    }
    return {
        nodes: [...current.nodes, ...importedNodes.map((node) => remapCanvasNodeIds(node, ids))],
        connections: [...current.connections, ...importedConnections.map((connection) => remapCanvasConnectionIds(connection, ids))],
    };
}
