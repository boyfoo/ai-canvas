import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getActiveUserScope } from "@/lib/user-scope";
import type { AssetFolder } from "@/services/api/workspace-data";
import { flushAssetStorePersistence, runAssetStoreProjection, useAssetStore } from "@/stores/use-asset-store";

export const WORKSPACE_ASSET_FOLDERS_KEY = "infinite-canvas:asset-folders";

function parseLocalFolders(raw: string | null): AssetFolder[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((folder): folder is AssetFolder => Boolean(folder && typeof folder === "object" && typeof (folder as AssetFolder).id === "string" && typeof (folder as AssetFolder).name === "string"));
    } catch {
        return [];
    }
}

async function readLocalFolders(userScope: string) {
    return parseLocalFolders(await localForageStorageForScope(userScope).getItem(WORKSPACE_ASSET_FOLDERS_KEY));
}

async function writeLocalFolders(userScope: string, folders: AssetFolder[]) {
    await localForageStorageForScope(userScope).setItem(WORKSPACE_ASSET_FOLDERS_KEY, JSON.stringify(folders));
    return folders;
}

function newLocalFolderId() {
    return `asset-folder-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

export async function listWorkspaceAssetFolders() {
    return readLocalFolders(getActiveUserScope());
}

export async function createWorkspaceAssetFolder(name: string) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("请输入分类名称");
    const scope = getActiveUserScope();
    const folders = await readLocalFolders(scope);
    const now = new Date().toISOString();
    const folder: AssetFolder = { id: newLocalFolderId(), name: trimmed, position: folders.length, createdAt: now, updatedAt: now };
    await writeLocalFolders(scope, [...folders, folder]);
    return folder;
}

export async function renameWorkspaceAssetFolder(id: string, name: string) {
    const folderId = id.trim();
    const trimmed = name.trim();
    if (!folderId) throw new Error("素材分类 ID 不能为空");
    if (!trimmed) throw new Error("请输入分类名称");
    const scope = getActiveUserScope();
    const folders = await readLocalFolders(scope);
    const now = new Date().toISOString();
    const next = folders.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed, updatedAt: now } : folder));
    await writeLocalFolders(scope, next);
    return next.find((folder) => folder.id === folderId);
}

export async function deleteWorkspaceAssetFolder(id: string) {
    const folderId = id.trim();
    if (!folderId) throw new Error("素材分类 ID 不能为空");
    const scope = getActiveUserScope();
    const folders = await readLocalFolders(scope);
    await writeLocalFolders(scope, folders.filter((folder) => folder.id !== folderId));
    if (scope !== getActiveUserScope()) return;
    runAssetStoreProjection(() => {
        const store = useAssetStore.getState();
        for (const asset of store.assets) {
            if (asset.folderId === folderId) store.updateAsset(asset.id, { folderId: undefined });
        }
    });
    await flushAssetStorePersistence();
}

export async function assignWorkspaceAssetsFolder(assetIds: string[], folderId = "") {
    const ids = assetIds.map((id) => id.trim()).filter(Boolean);
    if (!ids.length) return;
    const nextFolderId = folderId.trim();
    const store = useAssetStore.getState();
    for (const id of ids) store.updateAsset(id, { folderId: nextFolderId || undefined });
    await flushAssetStorePersistence();
}
