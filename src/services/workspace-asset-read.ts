import { useAssetStore, type Asset } from "@/stores/use-asset-store";

export const WORKSPACE_ASSET_RECENT_MS = 30 * 24 * 60 * 60 * 1000;
export const WORKSPACE_ASSET_LINKED_PROJECT = "已关联项目";
export const WORKSPACE_ASSET_UNLINKED_PROJECT = "未关联项目";

export type WorkspaceAssetLibraryPageOptions = {
    page: number;
    pageSize: number;
    kind?: string;
    category?: string;
    folderId?: string;
    uncategorized?: boolean;
    status?: string;
    query?: string;
    favorite?: boolean;
    recent?: boolean;
    project?: string;
    generated?: boolean;
    signal?: AbortSignal;
};

export type WorkspaceAssetLibraryPage = {
    assets: Asset[];
    kindCounts: Record<string, number>;
    categoryCounts: Record<string, number>;
    folderCounts: Record<string, number>;
    favoriteTotal: number;
    recentTotal: number;
    projectCounts: Record<string, number>;
    generatedTotal: number;
    generatedKindCounts: Record<string, number>;
    page: number;
    pageSize: number;
    total: number;
    canonicalTotal: number;
    hasMore: boolean;
    canonicalHasMore: boolean;
};

export function isUnsavedWorkspaceAsset(asset: Asset) {
    return asset.status === "draft" || asset.metadata?.unsaved === true;
}

export class WorkspaceAssetUnavailableError extends Error {
    constructor(public readonly assetIds: string[]) {
        super("部分素材不存在，请重新选择素材");
        this.name = "WorkspaceAssetUnavailableError";
    }
}

export async function loadWorkspaceAssetsForUse(ids: Iterable<string>) {
    const available = new Set(useAssetStore.getState().assets.map((asset) => asset.id));
    const missing = [...new Set([...ids].map((id) => id.trim()).filter(Boolean))].filter((id) => !available.has(id));
    if (missing.length) throw new WorkspaceAssetUnavailableError(missing);
}

export async function loadWorkspaceAssetLibraryPage(options: WorkspaceAssetLibraryPageOptions): Promise<WorkspaceAssetLibraryPage> {
    options.signal?.throwIfAborted();
    const query = options.query?.trim().toLowerCase() || "";
    const catalog = useAssetStore.getState().assets;
    const filtered = catalog.filter((asset) => matchesLibraryFilters(asset, options, query));
    const start = Math.max(0, options.page - 1) * options.pageSize;
    const scoped = catalog.filter((asset) => isStatusScopedLibraryAsset(asset, options.status));
    const active = catalog.filter(isActiveLibraryAsset);
    const generated = active.filter(isWorkspaceGeneratedHistoryAsset);
    const total = filtered.length;
    const hasMore = start + options.pageSize < filtered.length;
    return {
        assets: filtered.slice(start, start + options.pageSize),
        kindCounts: countMap(scoped, (asset) => asset.kind),
        categoryCounts: countMap(scoped, (asset) => asset.category || "other"),
        folderCounts: countMap(scoped, (asset) => asset.folderId || ""),
        favoriteTotal: active.filter((asset) => asset.metadata?.favorite === true).length,
        recentTotal: active.filter(isRecentAsset).length,
        projectCounts: countMap(active, workspaceAssetProjectLabel),
        generatedTotal: generated.length,
        generatedKindCounts: countMap(generated, (asset) => asset.kind),
        page: options.page,
        pageSize: options.pageSize,
        total,
        canonicalTotal: total,
        hasMore,
        canonicalHasMore: hasMore,
    };
}

function isActiveLibraryAsset(asset: Asset) {
    return asset.kind !== "entity" && asset.status !== "archived";
}

function isStatusScopedLibraryAsset(asset: Asset, status?: string) {
    if (asset.kind === "entity") return false;
    if (status === "archived") return asset.status === "archived";
    if (!status || status === "active") return asset.status !== "archived";
    return asset.status === status;
}

function isRecentAsset(asset: Asset) {
    const updated = new Date(asset.updatedAt).getTime();
    return Number.isFinite(updated) && Date.now() - updated <= WORKSPACE_ASSET_RECENT_MS;
}

function matchesLibraryFilters(asset: Asset, options: WorkspaceAssetLibraryPageOptions, query: string) {
    if (asset.kind === "entity") return false;
    if (options.kind && asset.kind !== options.kind) return false;
    if (options.category && (asset.category || "other") !== options.category) return false;
    if (options.status === "archived" && asset.status !== "archived") return false;
    if (options.status === "active" && asset.status === "archived") return false;
    if (options.status && options.status !== "active" && options.status !== "archived" && asset.status !== options.status) return false;
    if (options.uncategorized && asset.folderId) return false;
    if (options.folderId && asset.folderId !== options.folderId) return false;
    if (!matchesExtraClientFilters(asset, options)) return false;
    if (!query) return true;
    return [asset.title, asset.source, ...(asset.tags || [])].join(" ").toLowerCase().includes(query);
}

function matchesExtraClientFilters(asset: Asset, options: WorkspaceAssetLibraryPageOptions) {
    if (options.favorite && asset.metadata?.favorite !== true) return false;
    if (options.recent && !isRecentAsset(asset)) return false;
    if (options.project && workspaceAssetProjectLabel(asset) !== options.project) return false;
    if (options.generated && !isWorkspaceGeneratedHistoryAsset(asset)) return false;
    return true;
}

export function isWorkspaceGeneratedHistoryAsset(asset: Pick<Asset, "kind" | "source" | "metadata">) {
    if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio") return false;
    return asset.source === "生成任务" || typeof asset.metadata?.generationEffectKey === "string";
}

export function workspaceAssetProjectLabel(asset: Pick<Asset, "metadata">) {
    const projectName = asset.metadata?.projectName;
    if (typeof projectName === "string" && projectName.trim()) return projectName.trim();
    return Array.isArray(asset.metadata?.projectIds) && asset.metadata.projectIds.length ? WORKSPACE_ASSET_LINKED_PROJECT : WORKSPACE_ASSET_UNLINKED_PROJECT;
}

export function workspaceAssetProjectOptions(counts: Record<string, number>) {
    return Object.keys(counts)
        .filter((name) => name !== WORKSPACE_ASSET_UNLINKED_PROJECT && (counts[name] || 0) > 0)
        .sort((left, right) => left.localeCompare(right, "zh-CN"));
}

export function workspaceAssetCountSum(counts: Record<string, number> | undefined) {
    return Object.values(counts || {}).reduce((sum, count) => sum + (Number(count) || 0), 0);
}

export function workspaceAssetAllProjectsCount(counts: Record<string, number>) {
    return workspaceAssetCountSum(counts);
}

export function workspaceAssetTraversalTotal(page: Pick<WorkspaceAssetLibraryPage, "page" | "pageSize" | "canonicalTotal" | "canonicalHasMore">) {
    const total = Math.max(0, page.canonicalTotal);
    if (page.canonicalHasMore || page.page > 1) return total;
    return Math.min(total, Math.max(0, page.pageSize));
}

function countMap(assets: Asset[], keyOf: (asset: Asset) => string | undefined) {
    return assets.reduce<Record<string, number>>((counts, asset) => {
        const key = keyOf(asset) || "";
        counts[key] = (counts[key] || 0) + 1;
        return counts;
    }, {});
}
