import { App, Button } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, Trash2, X } from "lucide-react";

import { ProjectPreview } from "@/components/canvas/canvas-project-card";
import { cn } from "@/lib/utils";
import { cloudRequest, cloudUtcTimestamp, type CloudCanvasRow } from "@/services/canvas-cloud-client";
import { hydrateLocalCanvasProjects } from "@/services/local-workspace-repository";
import { useCanvasHistoryStore } from "@/stores/canvas/use-canvas-history-store";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

export function RecycleBinDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const localDeletedProjects = useCanvasHistoryStore((state) => state.deletedProjects);
    const [remoteDeleted, setRemoteDeleted] = useState<(CloudCanvasRow & { deleted_at: string })[]>([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const removeDeletedItem = useCanvasHistoryStore((state) => state.removeDeletedHistoryItem);
    const [selectedDeleted, setSelectedDeleted] = useState<string[]>([]);
    const [deleteConfirmationOpen, setDeleteConfirmationOpen] = useState(false);
    const deletedProjects = useMemo(() => {
        const local = new Map<string, CanvasProject | undefined>(localDeletedProjects.map((item) => [item.id, item.project]));
        return remoteDeleted.map((item) => ({
            id: String(item.id),
            title: item.canvas_title ? `${item.project_title} / ${item.canvas_title}` : item.project_title,
            deletedAt: cloudUtcTimestamp(item.deleted_at),
            updatedAt: cloudUtcTimestamp(item.updated_at),
            project: local.get(String(item.id)),
        }));
    }, [localDeletedProjects, remoteDeleted]);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setLoading(true);
        setRemoteDeleted([]);
        void cloudRequest<(CloudCanvasRow & { deleted_at: string })[]>("/deleted-canvases", { signal: controller.signal })
            .then((items) => { if (!controller.signal.aborted) setRemoteDeleted(items); })
            .catch((error: unknown) => { if (!controller.signal.aborted) void message.error(error instanceof Error ? error.message : "读取回收站失败"); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [message, open]);

    const allDeletedProjectIds = useMemo(() => deletedProjects.map((project) => project.id), [deletedProjects]);
    const allDeletedSelected = allDeletedProjectIds.length > 0 && allDeletedProjectIds.every((id) => selectedDeleted.includes(id));

    useEffect(() => {
        if (!open) return;
        setSelectedDeleted([]);
        setDeleteConfirmationOpen(false);
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        closeButtonRef.current?.focus();
        return () => {
            document.body.style.overflow = previousOverflow;
        };
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            if (deleteConfirmationOpen) setDeleteConfirmationOpen(false);
            else onClose();
        };
        window.addEventListener("keydown", closeOnEscape);
        return () => {
            window.removeEventListener("keydown", closeOnEscape);
        };
    }, [deleteConfirmationOpen, onClose, open]);

    if (!open || typeof document === "undefined") return null;

    const restoreSelectedProjects = async () => {
        if (!await changeCloudRecycleBin("undelete", selectedDeleted)) return;
        try { await hydrateLocalCanvasProjects(); }
        catch { await message.error("云端画布已恢复，刷新列表后可查看"); }
    };

    const changeCloudRecycleBin = async (action: "undelete" | "purge", ids: string[]) => {
        setBusy(true);
        let changed = false;
        try {
            for (const id of ids) {
                await cloudRequest(`/canvases/${encodeURIComponent(id)}/${action}`, { method: action === "purge" ? "DELETE" : "POST" });
                changed = true;
                removeDeletedItem(id);
                setRemoteDeleted((current) => current.filter((item) => String(item.id) !== id));
                setSelectedDeleted((current) => current.filter((item) => item !== id));
            }
        } catch (error) {
            await message.error(error instanceof Error ? error.message : "回收站操作失败");
        } finally {
            setBusy(false);
        }
        return changed;
    };

    return createPortal(
        <div
            className="recycle-bin-overlay"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <section className="recycle-bin-dialog" role="dialog" aria-modal="true" aria-labelledby="recycle-bin-title">
                <header className="recycle-bin-header">
                    <h2 id="recycle-bin-title">回收站</h2>
                    <button ref={closeButtonRef} type="button" className="recycle-bin-close" aria-label="关闭回收站" onClick={onClose}>
                        <X />
                    </button>
                </header>

                <div className="recycle-bin-viewport">
                    {loading ? <div className="recycle-bin-empty">正在读取回收站</div> : deletedProjects.length === 0 ? (
                        <div className="recycle-bin-empty">回收站是空的</div>
                    ) : (
                        <div className="recycle-bin-grid">
                            {deletedProjects.map((item) => {
                                const checked = selectedDeleted.includes(item.id);
                                return (
                                    <article key={`${item.id}-${item.deletedAt}`} className={cn("recycle-bin-card", checked && "is-selected")}>
                                        <label className="recycle-bin-checkbox">
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={(event) => setSelectedDeleted((current) => (event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id)))}
                                                aria-label={`选择 ${item.title || "未命名项目"}`}
                                            />
                                        </label>
                                        <div className="recycle-bin-preview">{item.project ? <ProjectPreview project={item.project} emptyVariant="libtv" /> : <div className="canvas-project-empty is-libtv size-full" />}</div>
                                        <div className="recycle-bin-card-body">
                                            <h3>{item.title || "未命名项目"}</h3>
                                            <time>{formatTimelineDate(item.deletedAt || item.updatedAt)}</time>
                                        </div>
                                    </article>
                                );
                            })}
                        </div>
                    )}
                </div>

                <footer className="recycle-bin-footer">
                    <label className="recycle-bin-select-all">
                        <input type="checkbox" aria-label="全选回收站项目" disabled={!allDeletedProjectIds.length} checked={allDeletedSelected} onChange={(event) => setSelectedDeleted(event.target.checked ? allDeletedProjectIds : [])} />
                        <span>全选</span>
                        {selectedDeleted.length ? <span className="recycle-bin-selected-count">已选择 {selectedDeleted.length} 项</span> : null}
                    </label>
                    <div className="recycle-bin-actions">
                        <Button danger disabled={busy || !selectedDeleted.length} icon={<Trash2 className="size-4" />} onClick={() => setDeleteConfirmationOpen(true)}>
                            彻底删除
                        </Button>
                        <Button disabled={busy || !selectedDeleted.length} icon={<RotateCcw className="size-4" />} onClick={() => void restoreSelectedProjects()} aria-label="恢复到项目列表">
                            恢复
                        </Button>
                    </div>
                </footer>

                {deleteConfirmationOpen ? (
                    <div
                        className="recycle-delete-confirm-backdrop"
                        onMouseDown={(event) => {
                            if (event.target === event.currentTarget) setDeleteConfirmationOpen(false);
                        }}
                    >
                        <div className="recycle-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="recycle-delete-title" aria-describedby="recycle-delete-description">
                            <h3 id="recycle-delete-title">确认彻底删除？</h3>
                            <p id="recycle-delete-description">将永久删除已选择的 {selectedDeleted.length} 个项目，删除后无法恢复。</p>
                            <div className="recycle-delete-confirm-actions">
                                <Button onClick={() => setDeleteConfirmationOpen(false)}>取消</Button>
                                <Button
                                    danger
                                    type="primary"
                                    onClick={() => {
                                        void changeCloudRecycleBin("purge", selectedDeleted);
                                        setDeleteConfirmationOpen(false);
                                    }}
                                >
                                    确认删除
                                </Button>
                            </div>
                        </div>
                    </div>
                ) : null}
            </section>
        </div>,
        document.body,
    );
}

function formatTimelineDate(isoString: string) {
    if (!isoString) return "--";
    const date = new Date(isoString);
    if (!Number.isFinite(date.getTime())) return "--";
    return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
