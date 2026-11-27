import type { Dispatch, SetStateAction } from "react";
import { applyMaterializedGenerationTaskResultToNodes, buildGenerationTaskNodeResult } from "@/lib/canvas/canvas-generation-task-sync";
import { mergeCanvasRefreshPatch } from "@/lib/canvas/canvas-patch-merge";
import { getActiveUserScope } from "@/lib/user-scope";
import { isBrowserGenerationTask } from "@/services/browser-generation-tasks";
import { bindBrowserGenerationResult } from "@/services/browser-generation-result";
import { CanvasGenerationDurableAckError, CanvasGenerationMaterializationError, CanvasGenerationOutputMissingError } from "./canvas-generation-errors";
export { CanvasGenerationDurableAckError, CanvasGenerationMaterializationError, CanvasGenerationOutputMissingError, CanvasGenerationTargetSaveError } from "./canvas-generation-errors";

import { queryGenerationTask, type GenerationTask, type GenerationTaskDeliveryProgress, type GenerationTaskOutput } from "@/services/api/task-center";
import { CanvasBackendSubmitPausedError, isCanvasRevisionConflict } from "@/services/canvas-revision-conflict";
import { generationEffectApplied } from "@/services/generation-consumer-dedupe";
import { attachNodeEffectKey } from "@/services/generation-task-materializer";
import { persistCanvasDocument } from "@/services/local-workspace-repository";
import { materializeStorageProviderGenerationOutput } from "@/services/project-asset-sync";
import { getActiveStorageProvider, storageProviderForUpload } from "@/services/storage-provider";
import { publishGenerationDeliveryProgress } from "@/stores/use-generation-delivery-progress";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { CanvasNodeData } from "@/types/canvas";

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
}

export { persistCanvasGenerationTarget } from "./canvas-generation-target";

export function isCanvasGenerationDurableAckError(error: unknown): error is CanvasGenerationDurableAckError {
    return error instanceof CanvasGenerationDurableAckError;
}

export async function applyCanvasGenerationTaskNodeEffect(input: {
    projectId: string;
    nodeId: string;
    task: GenerationTask;
    output: GenerationTaskOutput;
    effectKey: string;
    signal?: AbortSignal;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
}) {
    await bindBackendCanvasGenerationResult({
        canvasId: input.projectId,
        nodeId: input.nodeId,
        task: input.task,
        outputIndex: input.output.outputIndex,
        signal: input.signal,
        isCurrent: () => !input.signal?.aborted,
        nodesRef: input.nodesRef,
        setNodes: input.setNodes,
    });
}

type RefreshGenerationTask = (taskId: string, options: { signal?: AbortSignal }) => Promise<GenerationTask>;
type SleepWithSignal = (ms: number, signal?: AbortSignal) => Promise<void>;

// 宿主任务报告成功后，等待交付文件可读再写入工作区。
const GENERATION_MATERIALIZATION_BUDGET_MS = 15 * 60 * 1000;

const PERMANENT_MATERIALIZATION_ERROR_CODES = new Set(["resource_foreign", "asset_foreign", "unsupported_result_shape"]);

function materializationPollDelay(attempt: number) {
    const schedule = [1000, 2000, 3000, 5000];
    return schedule[Math.min(attempt, schedule.length - 1)];
}

function sleepWithSignal(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("The operation was aborted", "AbortError"));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("The operation was aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function isMediaGenerationTask(task: GenerationTask) {
    return task.type !== "canvas_text" && task.type !== "text_replay";
}

function generationTaskOutput(task: GenerationTask, outputIndex: number): GenerationTaskOutput | undefined {
    return task.outputs?.find((output) => output.outputIndex === outputIndex);
}

function generationTaskOutputMaterialized(task: GenerationTask, outputIndex: number) {
    return Boolean(generationTaskOutput(task, outputIndex)?.materializedAssetId);
}

function generationTaskOutputPermanentlyFailed(task: GenerationTask, outputIndex: number) {
    if (task.resultState === "FAILED_PERMANENT") return true;
    const code = generationTaskOutput(task, outputIndex)?.materializationErrorCode;
    return Boolean(code && PERMANENT_MATERIALIZATION_ERROR_CODES.has(code));
}

function generationTaskDeliveryProgress(task: GenerationTask, outputIndex: number): GenerationTaskDeliveryProgress | undefined {
    return task.delivery?.outputs.find((output) => output.outputIndex === outputIndex);
}

async function waitForMaterializedGenerationOutput(
    state: {
        task: GenerationTask;
        outputIndex: number;
        signal?: AbortSignal;
        isCurrent: () => boolean;
        refreshTask: RefreshGenerationTask;
        sleep: SleepWithSignal;
        now: () => number;
        startedAt: number;
        publishDeliveryProgress: (taskId: string, progress: GenerationTaskDeliveryProgress | undefined) => void;
    },
): Promise<GenerationTask> {
    let task = state.task;
    try {
        return await pollMaterializedGenerationOutput(state, (next) => {
            task = next;
            state.publishDeliveryProgress(task.id, generationTaskDeliveryProgress(task, state.outputIndex));
        });
    } finally {
        state.publishDeliveryProgress(task.id, undefined);
    }
}

async function pollMaterializedGenerationOutput(
    state: Parameters<typeof waitForMaterializedGenerationOutput>[0],
    observe: (task: GenerationTask) => void,
): Promise<GenerationTask> {
    let task = state.task;
    let attempt = 0;
    observe(task);
    for (;;) {
        if (state.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
        if (!state.isCurrent()) throw new DOMException("The canvas operation was abandoned", "AbortError");
        if (state.now() - state.startedAt >= GENERATION_MATERIALIZATION_BUDGET_MS) throw new CanvasGenerationMaterializationError(new Error("生成结果取回或写入画布超时，请继续取回"));
        if (generationTaskOutputMaterialized(task, state.outputIndex)) return task;
        const deliveryCode = generationTaskOutput(task, state.outputIndex)?.materializationErrorCode || task.stage;
        if (deliveryCode === "delivery_paused" || deliveryCode === "delivery_timed_out") {
            throw new CanvasGenerationMaterializationError(new Error(deliveryCode === "delivery_paused" ? "已停止取回，可继续取回原结果" : "结果取回超时，可继续取回原结果"));
        }
        if (generationTaskOutputPermanentlyFailed(task, state.outputIndex)) throw new CanvasGenerationMaterializationError(new Error(task.resultState || task.error || "生成结果下载失败"));
        await state.sleep(materializationPollDelay(attempt), state.signal);
        attempt += 1;
        task = await state.refreshTask(task.id, { signal: state.signal });
        observe(task);
    }
}

export async function bindBackendCanvasGenerationResult(input: {
    canvasId: string;
    nodeId: string;
    task: GenerationTask;
    outputIndex?: number;
    signal?: AbortSignal;
    isCurrent: () => boolean;
    isNodeOwned?: () => boolean;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    onPhaseChange?: (phase: "fetching" | "saving") => void;
}) {
    if (input.task.status !== "succeeded") throw new Error("只有成功的任务才能绑定到画布");
    if (isBrowserGenerationTask(input.task.id)) return bindBrowserGenerationResult(input);
    const scope = getActiveUserScope();
    const outputIndex = input.outputIndex ?? 0;
    const provider = isMediaGenerationTask(input.task) ? storageProviderForUpload() : null;
    const assertCurrent = () => {
        if (input.signal?.aborted || getActiveUserScope() !== scope || !input.isCurrent() || (input.isNodeOwned && !input.isNodeOwned())) {
            throw new DOMException("画布操作已结束", "AbortError");
        }
        if (provider && getActiveStorageProvider() !== provider) throw new Error("存储提供者已更改，请继续取回原任务");
    };

    let task = input.task;
    if (provider && task.outputs?.length) {
        if (!generationTaskOutput(task, outputIndex)) throw new CanvasGenerationOutputMissingError(outputIndex);
        if (!generationTaskOutputMaterialized(task, outputIndex)) {
            input.onPhaseChange?.("fetching");
            task = await waitForMaterializedGenerationOutput({
                task, outputIndex, signal: input.signal, isCurrent: input.isCurrent,
                refreshTask: queryGenerationTask, sleep: sleepWithSignal, now: Date.now, startedAt: Date.now(), publishDeliveryProgress: publishGenerationDeliveryProgress,
            });
        }
    }
    input.onPhaseChange?.("saving");

    const key = `generation-result:${task.id}:${outputIndex}`;
    await navigator.locks.request(key, { signal: input.signal }, async () => {
        assertCurrent();
        const effectKey = attachNodeEffectKey(task.id, input.nodeId, outputIndex);
        const openProject = () => useCanvasStore.getState().openProject(input.canvasId);
        const project = openProject();
        const node = project?.nodes.find((item) => item.id === input.nodeId);
        if (!project || !node) return;
        if (generationEffectApplied(node.metadata || {}, effectKey)) {
            await persistCanvasDocument(input.canvasId, { nodes: project.nodes });
            return;
        }

        let appliedNodes: CanvasNodeData[];
        if (provider) {
            const output = await materializeStorageProviderGenerationOutput(task, outputIndex, provider, input.signal);
            assertCurrent();
            const latest = openProject();
            if (!latest) return;
            const applied = await applyMaterializedGenerationTaskResultToNodes(latest.nodes, task, output, effectKey, input.nodeId);
            if (!applied.updated) return;
            appliedNodes = applied.nodes;
            const current = openProject();
            if (!current) return;
            if (current.nodes !== latest.nodes) appliedNodes = mergeCanvasRefreshPatch(latest, { ...latest, nodes: appliedNodes }, current.nodes, current.connections).nodes;
        } else {
            const result = await buildGenerationTaskNodeResult(node, task, project.nodes);
            const current = openProject();
            if (!current) return;
            appliedNodes = current.nodes.map((item) => item.id === input.nodeId
                ? { ...item, ...result, metadata: {
                    ...item.metadata,
                    ...result.metadata,
                    generationEffectKeys: [...new Set([...(item.metadata?.generationEffectKeys || []), effectKey])],
                } }
                : item);
        }
        assertCurrent();
        await persistCanvasDocument(input.canvasId, { nodes: appliedNodes });
        const committed = openProject();
        if (input.isCurrent() && getActiveUserScope() === scope && committed) {
            input.nodesRef.current = committed.nodes;
            input.setNodes(committed.nodes);
        }
    });
}

export async function persistCanvasOperationContinuationEffect(input: {
    projectId: string;
    nodeId: string;
    continuation: NonNullable<NonNullable<CanvasNodeData["metadata"]>["agentGenerationContinuation"]>;
    effectKey: string;
    signal?: AbortSignal;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
}) {
    throwIfAborted(input.signal);
    const currentNodes = input.nodesRef.current;
    const currentNode = currentNodes.find((node) => node.id === input.nodeId);
    if (!currentNode) throw new Error("画布中找不到 Agent continuation 节点");
    if (generationEffectApplied(currentNode.metadata || {}, input.effectKey) && currentNode.metadata?.agentGenerationContinuation?.status === "completed") return;

    const nodes = currentNodes.map((node) =>
        node.id === input.nodeId
            ? {
                  ...node,
                  metadata: {
                      ...node.metadata,
                      agentGenerationContinuation: input.continuation,
                      generationEffectKeys: Array.from(new Set([...(node.metadata?.generationEffectKeys || []), input.effectKey])),
                  },
              }
            : node,
    );
    try {
        await persistCanvasDocument(input.projectId, { nodes });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        // 陈旧 revision / 已暂停提交不是生成失败：live 节点已在本地更新，普通保存会收敛。
        if (!(isCanvasRevisionConflict(error) || error instanceof CanvasBackendSubmitPausedError)) {
            throw new CanvasGenerationDurableAckError(error);
        }
    }
    input.nodesRef.current = nodes;
    input.setNodes(nodes);
}
