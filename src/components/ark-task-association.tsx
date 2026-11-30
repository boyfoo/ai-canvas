import { useState } from "react";
import { Alert, Button, Input } from "antd";
import { runArkTaskAction } from "@/services/api/ark-tasks";
import type { GenerationTask } from "@/services/api/task-center";

export function ArkTaskAssociation({ taskId, onAssociated }: { taskId: string; onAssociated?: (task: GenerationTask) => void }) {
    const [id, setId] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [linked, setLinked] = useState(false);
    const associate = async () => {
        setBusy(true);
        setError("");
        try {
            const task = await runArkTaskAction(taskId, "associate", { provider_task_id: id.trim() });
            window.dispatchEvent(new CustomEvent("canvas:task-updated", { detail: { task } }));
            onAssociated?.(task);
            setLinked(true);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "关联任务失败");
        } finally {
            setBusy(false);
        }
    };
    return <div className="space-y-2">
        <Alert type={linked ? "success" : "warning"} showIcon title={linked ? "已关联原任务，可查询或取回结果" : "提交结果未确认"} description={linked ? undefined : "在方舟控制台找到这次提交的任务，核对模型和提交时间后填入任务 ID。关联和查询不会重新生成。"} />
        {!linked && <div className="flex gap-2"><Input aria-label="关联方舟任务 ID" placeholder="cgt-..." value={id} onChange={event => setId(event.target.value)} disabled={busy} /><Button loading={busy} disabled={!id.trim()} onClick={() => void associate()}>关联原任务</Button></div>}
        {error && <p role="alert">{error}</p>}
    </div>;
}
