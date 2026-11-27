import { isLocalRuntimeMode, isServiceResourceRuntime } from "@/lib/runtime-mode";
import { getActiveUserScope } from "@/lib/user-scope";
import { importResourceFromUrl, resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile, type ResourceUploadMeta } from "@/services/api/resources";
import { getActiveStorageProvider, storageProviderURL, storeProviderFile } from "@/services/storage-provider";

/**
 * Resource storage policy for the two local runtimes:
 * - service storage: the resource API is the durable store;
 * - browser local: IndexedDB is the durable local store.
 * Hosted mode always attempts the remote resource API first.
 */
export function usesBrowserLocalResourceStore() {
    return isLocalRuntimeMode() && !isServiceResourceRuntime();
}

export function usesServiceLocalResourceStore() {
    return isLocalRuntimeMode() && isServiceResourceRuntime();
}

/** 仅供需要宿主资源 ID 的工具使用。文件先写工作区存储，工具按 URL 读取。 */
export async function storeWorkspaceToolMedia(input: Blob | string, kind: "image" | "video" | "audio" | "file", meta: ResourceUploadMeta = {}) {
    const provider = getActiveStorageProvider();
    const scope = getActiveUserScope();
    if (typeof input !== "string" && !provider) {
        const resource = await uploadResourceFile(input, kind, meta);
        return { resource, storageKey: resourceStorageKey(resource.id), url: resource.publicUrl || resourceFileUrl(resource.id) };
    }

    const stored = typeof input === "string"
        ? { storageKey: input, url: storageProviderURL(input) }
        : await storeProviderFile(input, { kind, provider, key: meta.idempotencyKey, filename: meta.fileName });
    if (!stored.url) throw new Error("无法读取存储提供者的素材地址");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stored.url));
    const idempotencyKey = `provider-resource:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    const resource = await importResourceFromUrl(stored.url, kind, { ...meta, idempotencyKey });
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    return { resource, storageKey: stored.storageKey, url: stored.url };
}

const WORKSPACE_MEDIA_KINDS = new Set(["image", "video", "audio", "model"]);

export function isWorkspaceMediaAssetKind(kind: string) {
    return WORKSPACE_MEDIA_KINDS.has(kind);
}

/** Desktop/hosted media confirm only resource-backed rows; browser-local IndexedDB is the product store. */
export function isCanonicalWorkspaceMediaPersistSource(input: { kind?: string; storageKey?: string; pendingRemoteUpload?: boolean }) {
    if (input.kind && !isWorkspaceMediaAssetKind(input.kind)) return true;
    if (input.pendingRemoteUpload) return false;
    if (storageProviderURL(input.storageKey)) return true;
    if (usesBrowserLocalResourceStore()) return Boolean(input.storageKey?.trim());
    return Boolean(resourceIdFromStorageKey(input.storageKey));
}

export function workspaceAssetMediaStorageKey(asset: { kind: string; data: object }) {
    const storageKey = "storageKey" in asset.data ? asset.data.storageKey : undefined;
    return typeof storageKey === "string" ? storageKey : undefined;
}

export function workspaceAssetHasCanonicalMediaPersist(asset: { kind: string; data: object; pendingRemoteUpload?: boolean }) {
    return isCanonicalWorkspaceMediaPersistSource({
        kind: asset.kind,
        storageKey: workspaceAssetMediaStorageKey(asset),
        pendingRemoteUpload: asset.pendingRemoteUpload,
    });
}
