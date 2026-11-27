import { nanoid } from "nanoid";

import { getActiveUserScope, onStorageNamespaceChange } from "@/lib/user-scope";
import { mediaMimeTypeFromName } from "@/lib/media-metadata";
import { captureVideoPoster, detectVideoAudioTrackFromBlob } from "@/lib/video-poster";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { uploadImage, type MediaUploadOptions, type UploadedImage } from "@/services/image-storage";
import { createChannelTransport } from "@/services/api/channel-transport";
import { useConfigStore } from "@/stores/use-config-store";
import { cacheResourceObjectUrl, getCachedResourceBlob, getCachedResourceObjectUrl } from "@/services/resource-blob-cache";
import { getStorageProviderBlob, isStorageProviderKey, storageProviderForUpload, storageProviderURL, storeProviderFile } from "@/services/storage-provider";

export type UploadedFile = {
    url: string;
    storageKey: string;
    bytes: number;
    mimeType: string;
    width?: number;
    height?: number;
    durationMs?: number;
    hasAudio?: boolean;
    preview?: UploadedImage;
};

export async function uploadMediaFile(input: Blob, prefix = "file", onProgress?: (uploadedBytes: number, totalBytes: number) => void, options: MediaUploadOptions = {}): Promise<UploadedFile> {
    options.signal?.throwIfAborted();
    const provider = storageProviderForUpload(options.provider);
    const storageKey = `${prefix}:${getActiveUserScope()}:${nanoid()}`;
    const filename = input instanceof File ? input.name : undefined;
    const inferredMime = filename && (!input.type || input.type === "application/octet-stream") ? mediaMimeTypeFromName(filename) : "";
    const blob = inferredMime ? input.slice(0, input.size, inferredMime) : input;
    const isVideo = prefix === "video" || blob.type.startsWith("video/");
    const previewUrl = URL.createObjectURL(blob);

    try {
        let captured: Awaited<ReturnType<typeof captureVideoPoster>> | undefined;
        if (isVideo) {
            try {
                captured = await captureVideoPoster(previewUrl, { signal: options.signal });
            } catch (error) {
                // 封面和轨道信息属于展示增强：失败不阻断原文件上传，但必须留下可诊断信号。
                console.warn("读取视频封面与媒体信息失败，继续上传原文件", { mimeType: blob.type, bytes: blob.size, error });
            }
        }

        // 浏览器轨道探测对部分 MP4/MOV 会误报；只有未确认存在音轨时才做二次解析，
        // 避免正常上传重复读取整个文件。
        let parsedHasAudio: boolean | undefined;
        if (isVideo && captured?.hasAudio !== true) {
            try {
                parsedHasAudio = await detectVideoAudioTrackFromBlob(blob);
            } catch (error) {
                console.warn("解析视频音轨失败，继续上传但不写入音轨结论", { mimeType: blob.type, bytes: blob.size, error });
            }
        }
        const resolvedHasAudio = parsedHasAudio ?? (captured?.hasAudio === false ? undefined : captured?.hasAudio);

        let meta: { width?: number; height?: number; durationMs?: number; hasAudio?: boolean };
        if (captured) {
            meta = { width: captured.poster ? captured.width : undefined, height: captured.poster ? captured.height : undefined, durationMs: captured.durationMs, hasAudio: resolvedHasAudio };
        } else if (blob.type.startsWith("audio/")) {
            try {
                meta = await readAudioMeta(previewUrl);
            } catch (error) {
                console.warn("读取音频时长失败，继续上传原文件", { mimeType: blob.type, bytes: blob.size, error });
                meta = {};
            }
        } else {
            meta = { hasAudio: resolvedHasAudio };
        }

        let poster: UploadedImage | undefined;
        if (captured?.poster) {
            try {
                poster = await uploadImage(captured.poster, undefined, { provider, signal: options.signal });
            } catch (error) {
                // 预览图失败不应把已经可用的视频降级成本地文件；视频本体仍按强校验上传。
                console.warn("上传视频预览图失败，继续保存视频本体", { mimeType: blob.type, bytes: blob.size, error });
            }
        }

        options.signal?.throwIfAborted();
        const kind = prefix === "video" || prefix === "audio" ? prefix : undefined;
        const stored = await storeProviderFile(blob, { kind, key: storageKey, filename, onProgress, provider, signal: options.signal });
        return { ...stored, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta, preview: poster };
    } finally {
        URL.revokeObjectURL(previewUrl);
    }
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    const providerUrl = storageProviderURL(storageKey);
    if (providerUrl) return providerUrl;
    if (!storageKey) return materializeExternalMedia(fallback);
    const resourceId = resourceIdFromStorageKey(storageKey);
    if (resourceId) {
        const cached = await getCachedResourceObjectUrl(storageKey).catch(() => "");
        // A native <video> cannot attach the desktop launch token. If the
        // resource is not already cached, eagerly fetch it through the
        // authenticated client and hand the player a Blob URL.
        if (cached) return cached;
        const hydrated = await cacheResourceObjectUrl(storageKey).catch(() => "");
        return hydrated || resourceFileUrl(resourceId);
    }
    return fallback;
}

// MCP-created generation nodes may contain a provider URL instead of a local
// resource key. Native media elements cannot attach the provider Bearer token,
// so materialize that URL once through the configured channel and play the
// resulting in-memory preview Blob.
const externalMediaInflight = new Map<string, Promise<string>>();
const externalPreviewUrls = new Map<string, string>();
onStorageNamespaceChange(() => {
    for (const preview of externalPreviewUrls.values()) URL.revokeObjectURL(preview);
    externalPreviewUrls.clear();
});

async function materializeExternalMedia(url: string) {
    if (!/^https?:\/\//i.test(url) || !/enterprise\.beefapi\.com/i.test(url)) return url;
    const scope = getActiveUserScope();
    const identity = JSON.stringify([scope, url]);
    const preview = externalPreviewUrls.get(identity);
    if (preview) return preview;
    const existing = externalMediaInflight.get(identity);
    if (existing) return existing;
    const pending = (async () => {
        const config = useConfigStore.getState().config;
        const channel =
            config.channels.find((item) => {
                try {
                    return new URL(item.baseUrl).hostname === new URL(url).hostname;
                } catch {
                    return false;
                }
            }) || config.channels.find((item) => /beefapi/i.test(`${item.id} ${item.name} ${item.baseUrl}`));
        if (!channel) return url;
        const blob = await createChannelTransport(
            {
                baseUrl: channel.baseUrl,
                apiKey: channel.credentialRef ? "" : channel.apiKey,
                apiFormat: channel.apiFormat,
                headers: channel.headers,
                credentialRef: channel.credentialRef || (channel.id === "beefapi" ? "beefapi-enterprise" : undefined),
            },
            "video",
        ).getBlob(url);
        if (scope !== getActiveUserScope()) throw new DOMException("账号已切换", "AbortError");
        const objectUrl = URL.createObjectURL(blob);
        externalPreviewUrls.set(identity, objectUrl);
        return objectUrl;
    })();
    externalMediaInflight.set(identity, pending);
    try {
        return await pending;
    } finally {
        if (externalMediaInflight.get(identity) === pending) externalMediaInflight.delete(identity);
    }
}

export async function getMediaBlob(storageKey: string) {
    if (isStorageProviderKey(storageKey)) return getStorageProviderBlob(storageKey);
    return resourceIdFromStorageKey(storageKey) ? getCachedResourceBlob(storageKey) : null;
}

function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        const done = () => resolve({ durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined });
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}
