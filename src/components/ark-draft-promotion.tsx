import { useEffect, useState } from "react";
import { Alert, Button, Popconfirm } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArkTaskAssociation } from "@/components/ark-task-association";
import { arkGenerationSubmission, findArkGenerationTask, isArkGenerationTask, runArkTaskAction } from "@/services/api/ark-tasks";
import { notifyCanvasTaskCreated, type GenerationTask } from "@/services/api/task-center";
import { materializeGenerationTaskAssets } from "@/services/project-asset-sync";

export function ArkDraftPromotion({ task }: { task: GenerationTask }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [saveAttempt, setSaveAttempt] = useState(0);
    const [saveError, setSaveError] = useState("");
    const queryClient = useQueryClient();
    let draft = false;
    try {
        draft = isArkGenerationTask(task.id) && arkGenerationSubmission(task).parameters.draft === true;
    } catch {
        /* 没有结构化参数的任务不提供此操作。 */
    }
    const eligible = draft && task.status === "succeeded" && Boolean(task.providerRequestId);
    const queryKey = ["ark-draft-promotion", task.id];
    const promotion = useQuery({
        queryKey,
        queryFn: async ({ signal }) => await findArkGenerationTask(`promote:${task.id}`, task.projectId, signal) ?? null,
        enabled: eligible,
        refetchInterval: ({ state }) => state.data?.status === "queued" || state.data?.status === "running" ? 3000 : false,
    });
    const result = promotion.data;
    useEffect(() => {
        if (!eligible || result?.status !== "succeeded") return;
        const controller = new AbortController();
        setSaveError("");
        void materializeGenerationTaskAssets(result, controller.signal).catch((failure: unknown) => {
            if (!controller.signal.aborted) setSaveError(failure instanceof Error ? failure.message : "暂时无法登记生成结果");
        });
        return () => controller.abort();
    }, [eligible, result, saveAttempt]);
    if (!eligible) return null;
    const update = (nextTask: GenerationTask) => queryClient.setQueryData(queryKey, nextTask);
    const perform = async (action: "promote" | "restore") => {
        setBusy(true);
        setError("");
        try {
            const updated = await runArkTaskAction(action === "promote" ? task.id : result!.id, action);
            update(updated);
            if (action === "promote") notifyCanvasTaskCreated(updated);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "方舟任务操作失败");
            void promotion.refetch();
        } finally {
            setBusy(false);
        }
    };
    return (
        <section className="space-y-2 rounded-lg border border-[var(--workspace-border)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <p className="text-sm font-medium">样片转正式</p>
                    <p className="mt-1 text-xs text-foreground/50">沿用原样片的提示词与素材，创建 1080p 正式视频任务。</p>
                </div>
                <Popconfirm
                    title="生成正式视频？"
                    description="将创建收费生成任务，费用由方舟收取。"
                    okText="生成正式视频"
                    cancelText="取消"
                    onConfirm={() => void perform("promote")}
                >
                    <Button disabled={promotion.isPending || Boolean(result)} loading={busy}>
                        转为正式视频
                    </Button>
                </Popconfirm>
            </div>
            {result && (
                <p role="status" className="break-all text-xs">
                    正式视频任务：{result.id} ·{" "}
                    {result.status === "succeeded"
                        ? "生成完成，可在生成历史中查看"
                        : result.status === "failed"
                          ? result.error || "任务处理失败"
                          : "处理中，可在任务中心查看"}
                </p>
            )}
            {result?.stage === "submission_unknown" && <ArkTaskAssociation taskId={result.id} onAssociated={update} />}
            {result && (result.resultState === "FAILED_RETRYABLE" || result.stage === "query_failed") &&
                <Button loading={busy} onClick={() => void perform("restore")}>取回正式视频</Button>}
            {saveError && <Alert type="error" showIcon title={saveError} action={<Button size="small" onClick={() => setSaveAttempt(value => value + 1)}>重新登记</Button>} />}
            {promotion.isError && <Alert type="error" showIcon title="暂时无法查询正式视频任务" action={<Button size="small" onClick={() => void promotion.refetch()}>刷新</Button>} />}
            {error && <Alert type="error" showIcon title={error} />}
        </section>
    );
}
