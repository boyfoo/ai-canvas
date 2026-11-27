import { Button } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Check, FileText, FolderOpen, Image as ImageIcon, LoaderCircle, Music2, Search, Upload, UserRound, Video } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { AssetMediaPreview } from "@/components/asset-media-preview";
import { AssetLibraryCard } from "@/components/assets/asset-library-card";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { PaginationBar } from "@/components/layout/workspace-page";
import { cn } from "@/lib/utils";
import type { Asset } from "@/stores/use-asset-store";
import { isUnsavedWorkspaceAsset } from "@/services/workspace-asset-read";

export type AssetPickerMediaKind = "image" | "video" | "audio" | "text";

export const ASSET_PICKER_MEDIA_KIND_LABELS: Record<AssetPickerMediaKind, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };

const DEFAULT_MEDIA_KINDS: AssetPickerMediaKind[] = ["image", "video", "audio"];

export type AssetLibraryPickerItem = {
    id: string;
    title: string;
    category: string;
    archived?: boolean;
    kindLabel: string;
    /** 媒体类型筛选依据；缺省时按素材的 kind 推断。 */
    mediaKind?: AssetPickerMediaKind;
    asset?: Asset;
    imageUrl?: string;
    imageStorageKey?: string;
    imageFit?: "cover" | "contain";
    description?: string;
    searchText?: string;
    disabledReason?: string;
    folderId?: string;
};

type Props = {
    /** 左侧「媒体类型」筛选项，仅在提供多个类型时展示。 */
    mediaKinds?: AssetPickerMediaKind[];
    open: boolean;
    items: AssetLibraryPickerItem[];
    categoryLabels: Record<string, string>;
    initialCategory?: string;
    initialFolderId?: string;
    initialSelectedIds?: Iterable<string>;
    multiple?: boolean;
    title?: string;
    eyebrow?: string;
    confirmLabel?: (count: number) => string;
    emptyTitle?: string;
    emptyDescription?: string;
    footerNote?: string;
    loading?: boolean;
    pagination?: { current: number; pageSize: number; total: number; onChange: (page: number, pageSize: number) => void };
    folderActionLabel?: string;
    upload?: {
        accept: string;
        description: string;
        onUpload: (files: FileList) => Promise<string[]>;
    };
    onClose: () => void;
    onConfirm: (ids: string[]) => Promise<void> | void;
    onFolderAction?: (folderId: string) => Promise<void> | void;
};

export function AssetLibraryPickerModal({
    mediaKinds = DEFAULT_MEDIA_KINDS,
    open,
    items,
    categoryLabels,
    initialCategory = "all",
    initialFolderId = "all",
    initialSelectedIds,
    multiple = true,
    title = "素材库",
    eyebrow = "参考内容",
    confirmLabel = (count) => `使用已选素材${count ? `（${count}）` : ""}`,
    emptyTitle = "这个分类还没有素材",
    emptyDescription = "换个分类后再试。",
    footerNote,
    loading = false,
    pagination,
    folderActionLabel = "将文件夹放到画布",
    upload,
    onClose,
    onConfirm,
    onFolderAction,
}: Props) {
    const [category, setCategory] = useState(initialCategory);
    const [mediaKind, setMediaKind] = useState<AssetPickerMediaKind | "all">("all");
    const folderId = initialFolderId;
    const [keyword, setKeyword] = useState("");
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [working, setWorking] = useState(false);
    const [uploadingCount, setUploadingCount] = useState(0);
    const [error, setError] = useState("");
    const uploadInputRef = useRef<HTMLInputElement>(null);
    const initialSelectedIdsRef = useRef(initialSelectedIds);
    const itemsRef = useRef(items);
    initialSelectedIdsRef.current = initialSelectedIds;
    itemsRef.current = items;
    // 先应用媒体类型，再计算分类计数和结果。
    const mediaItems = useMemo(() => mediaKind === "all" ? items : items.filter((item) => pickerItemMediaKind(item) === mediaKind), [items, mediaKind]);
    const activeItems = useMemo(() => mediaItems.filter((item) => !item.archived), [mediaItems]);
    const mediaKindOptions = useMemo(() => Array.from(new Set(mediaKinds)), [mediaKinds]);
    const normalCategories = useMemo(() => ["all", ...Array.from(new Set(activeItems.map((item) => item.category || "other"))).filter((value) => value !== "all")], [activeItems]);

    const visibleItems = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return mediaItems.filter((item) => {
            if (item.archived || (category !== "all" && item.category !== category)) return false;
            if (folderId !== "all" && (item.folderId || "") !== folderId) return false;
            return !query || [item.title, item.searchText || "", item.description || ""].join(" ").toLowerCase().includes(query);
        });
    }, [category, folderId, keyword, mediaItems]);
    const selectedIds = useMemo(
        () =>
            Array.from(selected).filter((id) => {
                const item = items.find((item) => item.id === id);
                return item ? !item.disabledReason : false;
            }),
        [items, selected],
    );

    useEffect(() => {
        if (!open) return;

        setCategory(initialCategory);
        setMediaKind("all");
        setKeyword("");
        const selectableIds = new Set(itemsRef.current.filter((item) => !item.disabledReason).map((item) => item.id));
        setSelected(new Set(Array.from(initialSelectedIdsRef.current || []).filter((id) => selectableIds.has(id))));
        setWorking(false);
        setUploadingCount(0);
        setError("");
    }, [initialCategory, initialFolderId, open]);

    useEffect(() => {
        if (category === "all" || normalCategories.includes(category)) return;
        setCategory("all");
    }, [normalCategories, category]);

    useEffect(() => {
        if (mediaKind === "all" || mediaKindOptions.includes(mediaKind)) return;
        setMediaKind("all");
    }, [mediaKind, mediaKindOptions]);

    const toggle = (item: AssetLibraryPickerItem) => {
        if (item.disabledReason || working) return;
        setError("");
        setSelected((current) => {
            if (!multiple) return current.has(item.id) ? new Set() : new Set([item.id]);
            const next = new Set(current);
            if (next.has(item.id)) next.delete(item.id);
            else next.add(item.id);
            return next;
        });
    };

    const confirm = async () => {
        if (!selectedIds.length || working) return;
        setWorking(true);
        setError("");
        try {
            await onConfirm(selectedIds);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "素材操作失败，请重试");
        } finally {
            setWorking(false);
        }
    };

    const handleUpload = async (files: FileList | null) => {
        if (!files?.length || working || !upload) return;
        setWorking(true);
        setError("");
        setUploadingCount(files.length);
        try {
            const ids = await upload.onUpload(files);
            if (ids.length) setSelected((current) => new Set(multiple ? [...current, ...ids] : ids.slice(-1)));
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "素材上传失败，请重试");
        } finally {
            if (uploadInputRef.current) uploadInputRef.current.value = "";
            setWorking(false);
            setUploadingCount(0);
        }
    };

    const runFolderAction = async () => {
        if (!onFolderAction || folderId === "all" || working) return;
        setWorking(true);
        setError("");
        try {
            await onFolderAction(folderId);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "文件夹操作失败，请重试");
        } finally {
            setWorking(false);
        }
    };

    const countFor = (value: string) => (value === "all" ? activeItems.length : activeItems.filter((item) => item.category === value).length);
    const uploading = uploadingCount > 0;

    return (
        <AppModal
            centered
            open={open}
            footer={null}
            title={null}
            destroyOnHidden
            closable={!working}
            mask={{ closable: !working }}
            keyboard={!working}
            onCancel={() => {
                if (!working) onClose();
            }}
            className="workspace-modal workspace-modal-wide asset-library-picker-modal"
            flush
        >
            <div className="asset-picker-shell">
                <header className="asset-picker-toolbar">
                    <div className="asset-picker-heading">
                        <div className="asset-picker-heading-copy">
                            <span>{eyebrow}</span>
                            <strong>{title}</strong>
                        </div>
                    </div>
                    <label className="asset-picker-search">
                        <Search aria-hidden />
                        <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索素材名称或标签" aria-label="搜索素材" />
                    </label>
                    <span className="asset-picker-count">
                        已选 {selectedIds.length} · {pagination ? pagination.total : visibleItems.length} 个素材
                    </span>
                </header>
                <div className="asset-picker-body">
                    <nav className="asset-picker-categories" aria-label="素材分类">
                        {mediaKindOptions.length > 1 ? (
                            <>
                                <span className="asset-picker-nav-label">媒体类型</span>
                                {(["all", ...mediaKindOptions] as const).map((value) => (
                                    <button key={value} type="button" className={cn("assets-filter-item", mediaKind === value && "is-active")} aria-pressed={mediaKind === value} onClick={() => setMediaKind(value)}>
                                        <span className="assets-filter-item-label">{value === "all" ? "全部类型" : ASSET_PICKER_MEDIA_KIND_LABELS[value]}</span>
                                    </button>
                                ))}
                            </>
                        ) : null}
                        <span className="asset-picker-nav-label">分类</span>
                        {normalCategories.map((value) => (
                            <button key={value} type="button" className={cn("assets-filter-item", category === value && "is-active")} aria-pressed={category === value} onClick={() => setCategory(value)}>
                                <span className="assets-filter-item-label">{categoryLabels[value] || (value === "all" ? "全部素材" : "其他")}</span>
                                <span className="assets-filter-count">{countFor(value)}</span>
                            </button>
                        ))}
                    </nav>
                    <div className="asset-picker-grid-wrap">
                        <div className="asset-picker-grid">
                            {loading ? (
                                <div className="asset-picker-empty">
                                    <LoaderCircle className="animate-spin" />
                                    <strong>正在读取素材</strong>
                                    <span>正在加载已保存的素材。</span>
                                </div>
                            ) : visibleItems.length ? (
                                visibleItems.map((item) => <PickerCard key={item.id} item={item} selected={selected.has(item.id)} onToggle={() => toggle(item)} />)
                            ) : (
                                <div className="asset-picker-empty">
                                    <FolderOpen />
                                    <strong>{emptyTitle}</strong>
                                    <span>{upload ? "换个分类，或从底部上传一份新素材。" : emptyDescription}</span>
                                </div>
                            )}
                        </div>
                        {pagination ? <PaginationBar alwaysShow current={pagination.current} pageSize={pagination.pageSize} total={pagination.total} itemLabel="项" pageSizeOptions={[20, 40, 80]} onChange={pagination.onChange} /> : null}
                    </div>
                </div>
                <footer className={cn("asset-picker-footer", !upload && "is-compact")}>
                    {upload ? (
                        <>
                            <input ref={uploadInputRef} type="file" hidden accept={upload.accept} multiple={multiple} onChange={(event) => void handleUpload(event.target.files)} />
                            <button type="button" className="asset-picker-upload" onClick={() => uploadInputRef.current?.click()} disabled={working} aria-busy={uploading}>
                                {uploading ? <LoaderCircle className="animate-spin" /> : <Upload />}
                                <span>
                                    <strong>{uploading ? `正在上传 ${uploadingCount} 个素材` : "上传新素材"}</strong>
                                    <small>{uploading ? "保存完成后会自动选中" : upload.description}</small>
                                </span>
                            </button>
                        </>
                    ) : footerNote ? (
                        <span className="asset-picker-footer-note">{footerNote}</span>
                    ) : (
                        <span />
                    )}
                    {error ? (
                        <span className="asset-picker-footer-error" role="alert">
                            {error}
                        </span>
                    ) : null}
                    <div className="asset-picker-actions">
                        <>
                            {onFolderAction && folderId !== "all" ? (
                                <Button type="text" icon={<FolderOpen />} disabled={working} onClick={() => void runFolderAction()}>
                                    {folderActionLabel}
                                </Button>
                            ) : null}
                            <Button type="text" onClick={onClose} disabled={working}>
                                取消
                            </Button>
                            <Button type="primary" icon={<Check />} disabled={working || !selectedIds.length} loading={working && !uploading} onClick={() => void confirm()}>
                                {confirmLabel(selectedIds.length)}
                            </Button>
                        </>
                    </div>
                </footer>
            </div>
        </AppModal>
    );
}

// 角色卡、3D 模型等非媒体条目没有媒体类型，媒体筛选生效时不参与匹配。
export function pickerItemMediaKind(item: AssetLibraryPickerItem): AssetPickerMediaKind | undefined {
    if (item.mediaKind) return item.mediaKind;
    const kind = item.asset?.kind;
    return kind === "image" || kind === "video" || kind === "audio" || kind === "text" ? kind : undefined;
}

function PickerCard({ item, selected, onToggle }: { item: AssetLibraryPickerItem; selected: boolean; onToggle: () => void }) {
    const disabled = Boolean(item.disabledReason);
    return (
        <AssetLibraryCard selected={selected} className={cn("asset-picker-card", disabled && "is-disabled")}>
            <button type="button" className="asset-picker-card-action" onClick={onToggle} disabled={disabled} aria-pressed={selected} title={item.disabledReason || item.title}>
                <div className="assets-cover asset-picker-card-media">
                    {item.imageUrl || item.imageStorageKey ? (
                        <CachedResourceImage
                            storageKey={item.imageStorageKey}
                            src={item.imageUrl}
                            alt={item.title}
                            loading="lazy"
                            decoding="async"
                            className={item.imageFit === "contain" ? "is-contain" : undefined}
                            fallback={<div className="assets-cover-fallback">{kindIcon(item.kindLabel)}</div>}
                        />
                    ) : (
                        <AssetMediaPreview asset={item.asset} alt={item.title} fallback={<div className="assets-cover-fallback">{kindIcon(item.kindLabel)}</div>} />
                    )}
                    <span className="assets-cover-vignette" aria-hidden="true" />
                    <span className="assets-cover-badges" aria-hidden="true">
                        <span className="assets-cover-badge is-kind">{item.kindLabel}</span>
                    </span>
                    <span className="asset-picker-card-check" aria-hidden="true">
                        <Check />
                    </span>
                    {item.disabledReason ? <span className="asset-picker-card-lock">{item.disabledReason}</span> : null}
                </div>
                <div className="asset-picker-card-copy">
                    <strong>{item.title || "未命名素材"}</strong>
                    {item.description ? <span>{item.description}</span> : null}
                    {item.asset && isUnsavedWorkspaceAsset(item.asset) ? <span>未保存</span> : null}
                </div>
            </button>
        </AssetLibraryCard>
    );
}

function kindIcon(label: string): ReactNode {
    if (label.includes("角色")) return <UserRound />;
    if (label.includes("视频")) return <Video />;
    if (label.includes("音频")) return <Music2 />;
    if (label.includes("文本")) return <FileText />;
    return <ImageIcon />;
}
