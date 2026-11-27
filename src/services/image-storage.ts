import { nanoid } from "nanoid";
import { readImageMeta } from "@/lib/image-utils";
import { mediaMimeTypeFromName } from "@/lib/media-metadata";
import { getActiveUserScope } from "@/lib/user-scope";
import { isResourceUrl, resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { cacheResourceObjectUrl, getCachedResourceBlob, getCachedResourceObjectUrl } from "@/services/resource-blob-cache";
import { getStorageProviderBlob, isStorageProviderKey, storageProviderForUpload, storageProviderURL, storeProviderFile, type StorageProvider } from "@/services/storage-provider";

export type UploadedImage = {
    url: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

export type MediaUploadOptions = { provider?: StorageProvider | null; signal?: AbortSignal };

export async function uploadImage(input: string | Blob, onProgress?: (uploadedBytes: number, totalBytes: number) => void, options: MediaUploadOptions = {}): Promise<UploadedImage> {
    const provider = storageProviderForUpload(options.provider);
    const key = `image:${getActiveUserScope()}:${nanoid()}`;
    let blob: Blob;
    if (typeof input === "string") {
        const response = await fetch(input, { signal: options.signal });
        if (!response.ok) throw new Error(`无法读取图片（HTTP ${response.status}）`);
        blob = await response.blob();
    } else {
        blob = input;
    }
    const filename = input instanceof File ? input.name : typeof input === "string" ? input : undefined;
    blob = await normalizeImageBlob(blob, filename);
    const previewUrl = URL.createObjectURL(blob);
    try {
        const meta = await readImageMeta(previewUrl, options.signal);
        const stored = await storeProviderFile(blob, { kind: "image", key, filename, onProgress, provider, signal: options.signal });
        return { ...stored, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType };
    } finally {
        URL.revokeObjectURL(previewUrl);
    }
}

export async function resolveImageUrl(storageKey?: string, fallback = "", options?: { cacheMiss?: boolean }) {
    if (!storageKey) return fallback;
    const providerUrl = storageProviderURL(storageKey);
    if (providerUrl) return providerUrl;
    const resourceId = resourceIdFromStorageKey(storageKey);
    if (resourceId) {
        const cached = await getCachedResourceObjectUrl(storageKey).catch(() => "");
        if (cached) return cached;
        if (options?.cacheMiss) {
            const populated = await cacheResourceObjectUrl(storageKey).catch(() => "");
            if (populated) return populated;
        }
        return resourceFileUrl(resourceId);
    }
    return fallback;
}

export async function getImageBlob(storageKey: string) {
    if (isStorageProviderKey(storageKey)) return getStorageProviderBlob(storageKey);
    return resourceIdFromStorageKey(storageKey) ? getCachedResourceBlob(storageKey) : null;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string; name?: string; type?: string; mimeType?: string }) {
    if (image.storageKey) {
        const blob = await getImageBlob(image.storageKey);
        if (blob) return blobToDataUrl(await normalizeImageBlob(blob, image.name || image.url));
    }
    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));
    if (!url) return url;
    if (url.startsWith("data:image/")) return url;
    if (url.startsWith("data:")) return blobToDataUrl(await normalizeImageBlob(await (await fetch(url)).blob(), image.name));
    const blob = await (await fetch(url, { credentials: isResourceUrl(url) ? "include" : "same-origin" })).blob();
    return blobToDataUrl(await normalizeImageBlob(blob, image.name || url));
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}

async function normalizeImageBlob(blob: Blob, sourceName = "") {
    if (blob.type.startsWith("image/")) return blob;
    const bytes = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    const mimeType = detectImageMimeType(bytes) || mediaMimeTypeFromName(sourceName);
    if (!mimeType.startsWith("image/")) throw new Error("无法识别图片格式，请重新上传图片文件");
    return blob.slice(0, blob.size, mimeType);
}

function detectImageMimeType(bytes: Uint8Array) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 6)).startsWith("GIF8")) return "image/gif";
    if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    return "";
}
