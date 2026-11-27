import { ApiError } from "@/services/api/request";
import { readAllCanvasSyncDrafts } from "@/services/canvas-sync-drafts";
import { deleteCloudProviderFile, storageProviderURL } from "@/services/storage-provider";
import { getActiveUserScope } from "@/lib/user-scope";
import { normalizeAssetCategory } from "@/lib/asset-category";
import { workspaceAssetHasCanonicalMediaPersist, workspaceAssetMediaStorageKey } from "@/services/workspace-resource-storage";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import {
    ackAssetStoreDraft,
    flushAssetStorePersistence,
    hydrateAssetStoreDrafts,
    peekAssetStoreDraft,
    readAssetStoreDrafts,
    useAssetStore,
    type Asset,
    type AssetCategory,
    type AssetStatus,
} from "@/stores/use-asset-store";

export type WorkspaceAssetLinkOptions = {
    asset: Asset;
    domainProjectId?: string;
    category?: AssetCategory;
    folderId?: string;
    signal?: AbortSignal;
};

export class WorkspaceAssetMediaPendingError extends Error {
    constructor() {
        super("请先将素材上传到工作区的存储提供者");
        this.name = "WorkspaceAssetMediaPendingError";
    }
}

/** Keep later local edits. Only copy receipt fields the user has not changed since submit. */
type AssetWriteReceipt = {
    id?: string;
    title?: string;
    category?: string;
    status?: string;
    folderId?: string;
    primaryVersionId?: string;
    createdAt?: string;
    updatedAt?: string;
};

export function mergeWorkspaceAssetReceipt(submitted: Asset, live: Asset, receipt: AssetWriteReceipt) {
    const patch: Partial<Asset> = {};
    if (live.title === submitted.title && receipt.title && receipt.title !== live.title) patch.title = receipt.title;
    if ((live.category || "other") === (submitted.category || "other") && receipt.category) {
        const category = normalizeAssetCategory(receipt.category);
        if (category !== live.category) patch.category = category;
    }
    if ((live.status || "confirmed") === (submitted.status || "confirmed") && receipt.status && receipt.status !== live.status) {
        patch.status = receipt.status as AssetStatus;
    }
    if ((live.folderId || "") === (submitted.folderId || "") && receipt.folderId !== undefined && (receipt.folderId || "") !== (live.folderId || "")) {
        patch.folderId = receipt.folderId || undefined;
    }
    if ((live.primaryVersionId || "") === (submitted.primaryVersionId || "") && receipt.primaryVersionId && receipt.primaryVersionId !== live.primaryVersionId) {
        patch.primaryVersionId = receipt.primaryVersionId;
    }
    return patch;
}

function assertAssetScope(scope: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
}

export async function persistWorkspaceAssetLink({ asset, domainProjectId, category, folderId, signal }: WorkspaceAssetLinkOptions) {
    const scope = getActiveUserScope();
    signal?.throwIfAborted();
    await hydrateAssetStoreDrafts(scope);
    assertAssetScope(scope, signal);

    const store = useAssetStore.getState();
    const live = store.assets.find((item) => item.id === asset.id);
    if (!live) return;
    if (!workspaceAssetHasCanonicalMediaPersist(live)) throw new WorkspaceAssetMediaPendingError();
    if (domainProjectId || category !== undefined || folderId !== undefined) {
        const projectIds = Array.isArray(live.metadata?.projectIds) ? live.metadata.projectIds.filter((id): id is string => typeof id === "string") : [];
        store.updateAsset(live.id, {
            ...(category !== undefined ? { category } : {}),
            ...(folderId !== undefined ? { folderId: folderId || undefined } : {}),
            ...(domainProjectId ? { metadata: { ...live.metadata, projectIds: [...new Set([...projectIds, domainProjectId])] } } : {}),
        });
    }
    const submittedVersion = peekAssetStoreDraft(scope, asset.id)?.version;
    await flushAssetStorePersistence();
    assertAssetScope(scope);
    if (submittedVersion) ackAssetStoreDraft(asset.id, submittedVersion);
}

export type DeleteWorkspaceAssetOptions = {
    expectedStatus?: "archived";
    removeProviderFile?: boolean;
};

function referencesFile(value: unknown, storageKey: string, publicUrl: string): boolean {
    const pending = [value];
    const original = new URL(publicUrl);
    while (pending.length) {
        const item = pending.pop();
        if (typeof item === "string") {
            if (item === storageKey || item === publicUrl) return true;
            const target = /^https:/i.test(item) ? URL.parse(item) : null;
            if (target?.origin === original.origin && target.pathname === original.pathname) return true;
        } else if (item && typeof item === "object") {
            for (const child of Object.values(item)) pending.push(child);
        }
    }
    return false;
}

export async function deleteWorkspaceAsset(id: string, options?: DeleteWorkspaceAssetOptions) {
    const assetId = id.trim();
    if (!assetId) throw new Error("素材 ID 不能为空");
    const scope = getActiveUserScope();
    await hydrateAssetStoreDrafts(scope);
    assertAssetScope(scope);

    const { assets } = useAssetStore.getState();
    const live = assets.find((item) => item.id === assetId);
    if (options?.expectedStatus && live && live.status !== options.expectedStatus) {
        throw new ApiError("素材已不在回收站，未删除", { status: 409, code: 409 });
    }
    if (options?.removeProviderFile && live) {
        const storageKey = workspaceAssetMediaStorageKey(live);
        const url = storageProviderURL(storageKey);
        if (storageKey && url && !referencesFile(assets.filter((asset) => asset.id !== assetId), storageKey, url)) {
            const drafts = await readAllCanvasSyncDrafts(scope);
            assertAssetScope(scope);
            if (referencesFile([useCanvasStore.getState().projects, drafts], storageKey, url)) {
                throw new ApiError("此文件仍被本机画布或草稿引用", { status: 409, code: 409 });
            }
            await deleteCloudProviderFile(storageKey);
            assertAssetScope(scope);
        }
    }
    useAssetStore.getState().removeAsset(assetId);
    await flushAssetStorePersistence();
    assertAssetScope(scope);
    const draft = peekAssetStoreDraft(scope, assetId);
    if (draft) ackAssetStoreDraft(assetId, draft.version);
}

export async function persistWorkspaceAssetChanges() {
    const scope = getActiveUserScope();
    await hydrateAssetStoreDrafts(scope);
    assertAssetScope(scope);
    const snapshot = readAssetStoreDrafts();
    await flushAssetStorePersistence();
    assertAssetScope(scope);
    for (const draft of [...snapshot.upserts, ...snapshot.deletes]) ackAssetStoreDraft(draft.id, draft.version);
}
