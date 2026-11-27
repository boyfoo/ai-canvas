import { loadCanvasDrawing } from "@/lib/canvas/canvas-drawing-storage";
import { storageProviderURL } from "@/services/storage-provider";
import type { ReferenceImage } from "@/types/image";

export async function resolveCanvasDrawingReference(projectId: string, image: ReferenceImage): Promise<ReferenceImage> {
    const source = image.source;
    if (!source || source.kind !== "drawing") return image;
    if (!source.shapeCount) throw new Error(`绘图“${image.name}”为空，请先完成绘图再生成`);

    const saved = await loadCanvasDrawing(projectId, source.drawingId);
    const render = saved?.cloudRender;
    const url = storageProviderURL(render?.storageKey);
    if (!saved || saved.origin === "draft" || saved.revision !== source.revision || !render || !url) {
        throw new Error(`绘图“${image.name}”缺少当前版本的生成图，请打开绘图并保存后重试`);
    }
    return { ...image, dataUrl: "", url, storageKey: render.storageKey, type: render.mimeType };
}
