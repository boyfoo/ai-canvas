import { App } from "antd";
import { CanvasDeleteConfirmation } from "./canvas-delete-confirmation";

import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { deleteWorkspaceCanvasProjects } from "@/services/workspace-project-repository";

export function CanvasDeleteProjectsDialog() {
    const { message } = App.useApp();
    const ids = useCanvasUiStore((state) => state.deleteProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const removeSelectedIds = useCanvasUiStore((state) => state.removeSelectedProjectIds);
    const confirm = async () => {
        const selected = [...useCanvasUiStore.getState().deleteProjectIds];
        if (!selected.length) return;
        await deleteWorkspaceCanvasProjects(selected);
        removeSelectedIds(selected);
        message.success(`已将 ${selected.length} 张画布移入回收站`);
    };
    if (!ids.length) return null;
    return <CanvasDeleteConfirmation title="删除画布？"
        description={`将把 ${ids.length} 张画布移入回收站，可在回收站恢复。`}
        onCancel={() => setDeleteIds([])} onConfirm={confirm} />;
}
