export async function loadOrStoreGenerationArtifact<TArtifact>(dependencies: {
    effectKey: string;
    read: (effectKey: string) => Promise<TArtifact | null>;
    materialize: () => Promise<TArtifact>;
    write: (effectKey: string, artifact: TArtifact) => Promise<void>;
}): Promise<TArtifact> {
    const existing = await dependencies.read(dependencies.effectKey);
    if (existing) return existing;
    const materialized = await dependencies.materialize();
    await dependencies.write(dependencies.effectKey, materialized);
    return (await dependencies.read(dependencies.effectKey)) ?? materialized;
}

export function generationArtifactStorageKey(effectKey: string, mediaType: "image" | "video" | "audio", scope = "local"): string {
    return `generation-${mediaType}:${scope}:${encodeURIComponent(effectKey)}`;
}
import { getResourceBlob, resourceIdFromStorageKey } from "@/services/api/resources";
import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import { getStorageProviderBlob, isStorageProviderKey, storeProviderFile, type StorageProvider } from "@/services/storage-provider";


export async function readGenerationArtifactBlob(url: string, mediaType: "image" | "video" | "audio", mimeType: string, storageKey?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let blob: Blob | null = null;
    if (storageKey) {
        if (isStorageProviderKey(storageKey)) blob = await getStorageProviderBlob(storageKey, signal);
        else if (resourceIdFromStorageKey(storageKey)) blob = await getResourceBlob(storageKey, { signal });
        else blob = await (mediaType === "image" ? getImageBlob(storageKey) : getMediaBlob(storageKey));
    }
    if (!blob) {
        if (!url) throw new Error("生成结果没有可读取的文件");
        let response: Response;
        try {
            response = await fetch(url, { signal, credentials: "omit" });
        } catch (error) {
            signal?.throwIfAborted();
            throw new Error("无法读取生成文件，请检查源地址是否允许浏览器跨域读取，再继续取回原任务", { cause: error });
        }
        if (!response.ok) throw new Error(`读取生成文件失败（HTTP ${response.status}），请继续取回原任务`);
        blob = await response.blob();
    }
    signal?.throwIfAborted();
    const actualMimeType = blob.type.toLowerCase().split(";", 1)[0];
    if (!blob.size || (actualMimeType && !actualMimeType.startsWith(`${mediaType}/`) && !["application/octet-stream", "binary/octet-stream"].includes(actualMimeType))) {
        throw new Error("生成结果未返回有效的媒体文件");
    }
    return actualMimeType.startsWith(`${mediaType}/`) ? blob : blob.slice(0, blob.size, mimeType);
}

/** 沿用任务输出的幂等键，重复取回写入同一个对象。 */
export async function storeGenerationArtifactWithProvider(options: {
    source: { url: string; storageKey?: string; mimeType: string };
    mediaType: "image" | "video" | "audio";
    effectKey: string;
    scope: string;
    provider: StorageProvider;
    signal?: AbortSignal;
}) {
    const { source, mediaType, effectKey, scope, provider, signal } = options;
    const blob = await readGenerationArtifactBlob(source.url, mediaType, source.mimeType, source.storageKey, signal);
    return {
        ...await storeProviderFile(blob, { kind: mediaType, key: generationArtifactStorageKey(effectKey, mediaType, scope), provider, signal }),
        bytes: blob.size,
        mimeType: blob.type || source.mimeType,
    };
}
