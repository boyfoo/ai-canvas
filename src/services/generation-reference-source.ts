import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import { ownedResourceIdFromMediaRef, resourceStorageKey } from "@/services/api/resources";

export async function readGenerationReferenceBlob(media: {
    name: string;
    url?: string;
    dataUrl?: string;
    storageKey?: string;
}, kind: "image" | "video" | "audio", signal?: AbortSignal): Promise<Blob> {
    signal?.throwIfAborted();
    const source = media.url || media.dataUrl;
    const resourceId = ownedResourceIdFromMediaRef(media.storageKey, source);
    const storageKey = resourceId ? resourceStorageKey(resourceId) : media.storageKey;
    if (storageKey) {
        const blob = await (kind === "image" ? getImageBlob(storageKey) : getMediaBlob(storageKey));
        signal?.throwIfAborted();
        if (blob) return blob;
    }
    if (source && /^(blob:|data:|https?:\/\/)/i.test(source)) {
        const response = await fetch(source, { signal });
        if (response.ok) return response.blob();
    }
    throw new Error(`参考素材不可读取：${media.name}，请重新导入素材`);
}
