import { createContext, useContext } from "react";

import type { GenerationTask } from "@/services/api/task-center";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type CanvasGenerationPreviews = {
    canvasId: string;
    tasks: ReadonlyMap<string, NonNullable<GenerationTask["preview"]>>;
};

export const CanvasGenerationPreviewContext = createContext<CanvasGenerationPreviews | undefined>(undefined);

/** Temporary provider media only participates in rendering the open editor. */
export function useCanvasGenerationPreview(canvasId: string | undefined, node: CanvasNodeData) {
    const previews = useContext(CanvasGenerationPreviewContext);
    const taskId = node.metadata?.taskId;
    if (!taskId || !previews || previews.canvasId !== canvasId) return undefined;
    const preview = previews.tasks.get(taskId);
    if (node.type === CanvasNodeType.Video) return preview?.video;
    if (node.type !== CanvasNodeType.Image) return undefined;
    const position = node.metadata?.taskOutputIndex ?? 0;
    return preview?.images?.find(image => image.outputIndex === position);
}
