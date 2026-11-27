import { http, apiBaseURL, ApiError, type HttpRequestConfig } from "@/services/api/request";

export type RemoteResource = {
    id: string;
    userId: string;
    kind: "image" | "video" | "audio" | "file" | string;
    status: "pending" | "ready" | "failed" | "deleted" | string;
    provider: string;
    endpoint: string;
    bucket: string;
    objectKey: string;
    publicUrl: string;
    mimeType: string;
    size: number;
    width?: number;
    height?: number;
    durationMs?: number;
    etag?: string;
	playbackStatus?: string;
	playbackObjectKey?: string;
	playbackError?: string;
	error?: string;
    createdAt: string;
    updatedAt: string;
};

export async function prepareResourcePlayback(id: string, config?: HttpRequestConfig) {
    const data = await http.post<{ resource: RemoteResource }>(`/resources/${encodeURIComponent(id)}/playback`, {}, config);
    return data.resource;
}

export async function clearVideoPreviewCache(config?: HttpRequestConfig) {
    const result = await http.delete<{ cleared: number }>("/resources/playback-cache", { ...config });
    return result;
}

export type ArkPrivateAssetSync = {
    resourceId: string;
    status: "active" | string;
};

export type ResourceUploadMeta = {
    width?: number;
    height?: number;
    durationMs?: number;
    fileName?: string;
    idempotencyKey?: string;
};

const resourceCache = new Map<string, RemoteResource>();
const resourceRequests = new Map<string, Promise<RemoteResource>>();
const missingResourceIds = new Set<string>();

export function resourceStorageKey(id: string) {
    return `resource:${id}`;
}

export async function syncResourceToArkPrivateAsset(id: string) {
    const data = await http.post<{ sync: ArkPrivateAssetSync }>(`/resources/${encodeURIComponent(id)}/ark-private-asset`);
    return data.sync;
}

export function resourceIdFromStorageKey(storageKey?: string) {
    return storageKey?.startsWith("resource:") ? storageKey.slice("resource:".length) : "";
}

export function isResourceUrl(url?: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    const path = url?.split(/[?#]/, 1)[0] || "";
    return path.startsWith(`${base}/resources/`) && path.endsWith("/file");
}

const RESOURCE_FILE_PATH = /\/(?:api\/)?resources\/([^/]+)\/file$/;

export function ownedResourceIdFromMediaRef(storageKey?: string, url?: string) {
    const fromKey = resourceIdFromStorageKey(storageKey);
    if (fromKey) return fromKey;
    if (!url?.trim()) return "";
    if (isResourceUrl(url)) return resourceIdFromResourceFilePath(url.split(/[?#]/, 1)[0] || "");
    return resourceIdFromTrustedLocalFileUrl(url);
}

function resourceIdFromResourceFilePath(path: string) {
    const match = path.match(RESOURCE_FILE_PATH);
    if (!match) return "";
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return "";
    }
}

function resourceIdFromTrustedLocalFileUrl(url: string) {
    try {
        const parsed = new URL(url, "http://127.0.0.1");
        if (parsed.protocol === "wails:") return resourceIdFromResourceFilePath(parsed.pathname);
        if ((parsed.protocol === "http:" || parsed.protocol === "https:") && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
            return resourceIdFromResourceFilePath(parsed.pathname);
        }
        if (url.startsWith("/")) return resourceIdFromResourceFilePath(parsed.pathname);
        return "";
    } catch {
        return "";
    }
}

function rememberResource(resource: RemoteResource) {
    resourceCache.set(resource.id, resource);
}

export async function importResourceFromUrl(url: string, kind: "image" | "video" | "audio" | "file", meta?: Omit<ResourceUploadMeta, "fileName">) {
    const data = await http.post<{ resource: RemoteResource }>("/resources/import", { url, kind, width: meta?.width, height: meta?.height, durationMs: meta?.durationMs }, uploadConfig(meta?.idempotencyKey));
    rememberResource(data.resource);
    return data.resource;
}

function uploadConfig(idempotencyKey?: string): HttpRequestConfig {
    const value = idempotencyKey?.trim();
    return value ? { headers: { "X-Idempotency-Key": value } } : {};
}

function lookupAbortError(signal?: { aborted?: boolean }) {
    return signal?.aborted ? new DOMException("Aborted", "AbortError") : undefined;
}

function rememberLookupResult(cacheKey: string, resource: RemoteResource, signal?: { aborted?: boolean }) {
    const blocked = lookupAbortError(signal);
    if (blocked) throw blocked;
    resourceCache.set(cacheKey, resource);
    missingResourceIds.delete(cacheKey);
    return resource;
}

export function getResource(id: string, config?: HttpRequestConfig): Promise<RemoteResource> {
    const blocked = lookupAbortError(config?.signal);
    if (blocked) return Promise.reject(blocked);
    const cacheKey = id;
    const cached = resourceCache.get(cacheKey);
    const ensureMetadata = config?.params?.metadata === "ensure";
    if (cached && !ensureMetadata) return Promise.resolve(cached);
    if (missingResourceIds.has(cacheKey)) return Promise.reject(new Error("资源不存在或已被删除"));
    const sharePending = !config?.signal && !ensureMetadata;
    if (sharePending) {
        const pending = resourceRequests.get(cacheKey);
        if (pending) return pending;
    }
    const task = http.get<{ resource: RemoteResource }>(`/resources/${encodeURIComponent(id)}`, {
        ...config,
        signal: config?.signal,
    })
        .then((data) => rememberLookupResult(cacheKey, data.resource, config?.signal))
        .catch((error) => {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            const abandoned = lookupAbortError(config?.signal);
            if (abandoned) throw abandoned;
            if (error instanceof ApiError && error.status === 404) missingResourceIds.add(cacheKey);
            throw error;
        })
        .finally(() => {
            if (sharePending && resourceRequests.get(cacheKey) === task) resourceRequests.delete(cacheKey);
        });
    if (sharePending) resourceRequests.set(cacheKey, task);
    return task;
}

// refreshResource 绕过缓存强制拉取资源最新状态（转码副本就绪轮询用），并回写缓存。
export function refreshResource(id: string, config?: HttpRequestConfig): Promise<RemoteResource> {
    const blocked = lookupAbortError(config?.signal);
    if (blocked) return Promise.reject(blocked);
    const cacheKey = id;
    return http.get<{ resource: RemoteResource }>(`/resources/${encodeURIComponent(id)}`, {
        ...config,
        signal: config?.signal,
    }).then((data) => rememberLookupResult(cacheKey, data.resource, config?.signal));
}

export function resourceFileUrl(id: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    return `${base}/resources/${encodeURIComponent(id)}/file`;
}

function resourceProxyFileUrl(id: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    return `${base}/resources/${encodeURIComponent(id)}/file?proxy=1`;
}

export function resolveResourceUrl(storageKey?: string, fallback = "") {
    const id = resourceIdFromStorageKey(storageKey);
    // 资源引用本身已经包含稳定 ID；恢复/展示阶段不需要再查一遍元数据。
    // 需要 publicUrl、mime 或尺寸时必须显式调用 getResource，避免隐式 N+1。
    return id ? resourceFileUrl(id) : fallback;
}

// playbackVariantUrl 返回浏览器兼容播放副本 URL（H.265→H.264 转码结果）。
// 副本就绪前由后端回退原件，调用方再按需降级。
export function playbackVariantUrl(id: string) {
    const base = String(apiBaseURL).replace(/\/+$/, "");
    return `${base}/resources/${encodeURIComponent(id)}/file?variant=playback`;
}

/**
 * Load a browser-compatible video through the authenticated API client. Native
 * media elements cannot attach the desktop launch token, and large videos must
 * not inherit the API client's short JSON-request timeout.
 */
export type ResourcePlayback = { blob: Blob; compatible: boolean };

export async function getResourcePlayback(storageKey: string, config?: HttpRequestConfig): Promise<ResourcePlayback | null> {
    const id = resourceIdFromStorageKey(storageKey);
    if (!id) return null;
    const response = await http.raw<Blob>({
        ...config,
        method: "get",
        url: `/resources/${encodeURIComponent(id)}/file?variant=playback&proxy=1`,
        responseType: "blob",
        timeout: 0,
    });
    return {
        blob: response.data instanceof Blob ? response.data : new Blob([response.data]),
        // A ready database row may outlive its copy. The file endpoint then
        // serves the original with its original ETag; it must remain eligible
        // for decoder-error recovery.
        compatible: String(response.headers.etag || "").endsWith(':pb"'),
    };
}

export async function getResourcePlaybackBlob(storageKey: string, config?: HttpRequestConfig) {
    return (await getResourcePlayback(storageKey, config))?.blob ?? null;
}

export async function getResourceBlob(storageKey: string, config?: HttpRequestConfig) {
    const id = resourceIdFromStorageKey(storageKey);
    if (!id) return null;
    // Do not use a bare fetch here. Desktop mode protects resource routes with
    // X-Desktop-Token, which is attached by the shared axios client. A native
    // <video> element cannot add that header itself, so materialized media must
    // first be downloaded through this authenticated path and exposed as a
    // local object URL by resource-blob-cache.
    try {
        const response = await http.raw<Blob>({
            ...config,
            method: "get",
            url: `/resources/${encodeURIComponent(id)}/file?proxy=1`,
            responseType: "blob",
            // Images may be much larger than JSON responses; keep the shared
            // authenticated media path independent of the 4 s JSON timeout.
            timeout: 0,
        });
        return response.data instanceof Blob ? response.data : new Blob([response.data]);
    } catch (error) {
        if ((error instanceof DOMException && error.name === "AbortError")) throw error;
        return null;
    }
}
