import { getActiveUserScope } from "@/lib/user-scope";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { uploadImage, type UploadedImage } from "@/services/image-storage";
import { persistWorkspaceAssetLink, WorkspaceAssetMediaPendingError } from "@/services/workspace-asset-repository";
import { isCanonicalWorkspaceMediaPersistSource } from "@/services/workspace-resource-storage";
import { peekAssetStoreDraft, useAssetStore, type NewAsset } from "@/stores/use-asset-store";

export type DirectorCanvasImageHandoff = {
    assetId?: string;
    persisted?: boolean;
};

export type DirectorLibraryPersistResult = {
    assetId: string;
    created: boolean;
    confirmed: boolean;
};

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("导演台会话已结束", "AbortError");
}

function storageKeyOf(asset: NewAsset) {
    return "storageKey" in asset.data ? asset.data.storageKey : undefined;
}

export function isDirectorCanonicalPersistSource(input: { storageKey?: string }) {
    return isCanonicalWorkspaceMediaPersistSource(input);
}

export function findWorkspaceAssetIdByStorageKey(storageKey?: string) {
    const key = storageKey?.trim();
    if (!key) return undefined;
    return useAssetStore.getState().assets.find((asset) => "storageKey" in asset.data && asset.data.storageKey === key)?.id;
}

export async function persistDirectorLibraryAsset(input: {
    asset: NewAsset;
    signal?: AbortSignal;
    existingAssetId?: string;
    existingPersisted?: boolean;
}): Promise<DirectorLibraryPersistResult> {
    const { signal } = input;
    throwIfAborted(signal);

    const canonical = isDirectorCanonicalPersistSource({
        storageKey: storageKeyOf(input.asset),
    });

    const existingId = input.existingAssetId?.trim();
    if (existingId) {
        const live = useAssetStore.getState().assets.find((item) => item.id === existingId);
        if (live) {
            if (canonical && input.existingPersisted && !peekAssetStoreDraft(getActiveUserScope(), live.id)) {
                return { assetId: live.id, created: false, confirmed: true };
            }
            let confirmed = canonical;
            try {
                await persistWorkspaceAssetLink({ asset: live, signal });
            } catch (error) {
                if (!(error instanceof WorkspaceAssetMediaPendingError)) throw error;
                confirmed = false;
            }
            throwIfAborted(signal);
            return { assetId: live.id, created: false, confirmed };
        }
    }

    const assetId = useAssetStore.getState().addAsset(input.asset);
    const asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
    if (!asset) throw new Error("素材写入本地失败");
    let confirmed = canonical;
    try {
        await persistWorkspaceAssetLink({ asset, signal });
    } catch (error) {
        if (!(error instanceof WorkspaceAssetMediaPendingError)) throw error;
        confirmed = false;
    }
    throwIfAborted(signal);
    return { assetId, created: true, confirmed };
}

/** Upload, then persist. */
export async function persistDirectorImageUpload(input: {
    source: string | Blob;
    signal?: AbortSignal;
    toAsset: (uploaded: UploadedImage) => NewAsset;
    existingAssetId?: string;
    existingPersisted?: boolean;
    onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{ uploaded: UploadedImage; persist: DirectorLibraryPersistResult }> {
    throwIfAborted(input.signal);
    const uploaded = await uploadImage(input.source, input.onProgress, { signal: input.signal });
    throwIfAborted(input.signal);
    const persist = await persistDirectorLibraryAsset({
        asset: input.toAsset(uploaded),
        signal: input.signal,
        existingAssetId: input.existingAssetId,
        existingPersisted: input.existingPersisted,
    });
    return { uploaded, persist };
}

export async function persistDirectorMediaUpload(input: {
    source: Blob;
    prefix: string;
    signal?: AbortSignal;
    toAsset: (uploaded: UploadedFile) => NewAsset;
    existingAssetId?: string;
    existingPersisted?: boolean;
    onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{ uploaded: UploadedFile; persist: DirectorLibraryPersistResult }> {
    throwIfAborted(input.signal);
    const uploaded = await uploadMediaFile(input.source, input.prefix, input.onProgress, { signal: input.signal });
    throwIfAborted(input.signal);
    const persist = await persistDirectorLibraryAsset({
        asset: input.toAsset(uploaded),
        signal: input.signal,
        existingAssetId: input.existingAssetId,
        existingPersisted: input.existingPersisted,
    });
    return { uploaded, persist };
}
