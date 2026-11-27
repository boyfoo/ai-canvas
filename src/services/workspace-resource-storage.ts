import { getActiveUserScope } from "@/lib/user-scope";
import { importResourceFromUrl, type ResourceUploadMeta } from "@/services/api/resources";
import { storageProviderURL, storeProviderFile } from "@/services/storage-provider";

/** 仅供需要宿主资源 ID 的工具使用。文件先写工作区存储，工具按 URL 读取。 */
export async function storeWorkspaceToolMedia(input: Blob | string, kind: "image" | "video" | "audio" | "file", meta: ResourceUploadMeta = {}) {
    const scope = getActiveUserScope();
    const stored = typeof input === "string"
        ? { storageKey: input, url: storageProviderURL(input) }
        : await storeProviderFile(input, { kind, key: meta.idempotencyKey, filename: meta.fileName });
    if (!stored.url) throw new Error("无法读取存储提供者的素材地址");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stored.url));
    const idempotencyKey = `provider-resource:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    const resource = await importResourceFromUrl(stored.url, kind, { ...meta, idempotencyKey });
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    if (!resource.id || resource.status === "failed" || resource.status === "deleted") throw new Error(resource.error || "工具服务无法读取已上传的文件");
    return { resource, storageKey: stored.storageKey, url: stored.url };
}

const WORKSPACE_MEDIA_KINDS = new Set(["image", "video", "audio", "model"]);

export function isWorkspaceMediaAssetKind(kind: string) {
    return WORKSPACE_MEDIA_KINDS.has(kind);
}

export function isCanonicalWorkspaceMediaPersistSource(input: { kind?: string; storageKey?: string }) {
    if (input.kind && !isWorkspaceMediaAssetKind(input.kind)) return true;
    return Boolean(storageProviderURL(input.storageKey));
}

export function workspaceAssetMediaStorageKey(asset: { kind: string; data: object }) {
    const storageKey = "storageKey" in asset.data ? asset.data.storageKey : undefined;
    return typeof storageKey === "string" ? storageKey : undefined;
}

export function workspaceAssetHasCanonicalMediaPersist(asset: { kind: string; data: object }) {
    return isCanonicalWorkspaceMediaPersistSource({ kind: asset.kind, storageKey: workspaceAssetMediaStorageKey(asset) });
}
