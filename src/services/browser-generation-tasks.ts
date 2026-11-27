import dayjs from "dayjs";
import { createClientId } from "@/lib/client-id";
import { APP_STATE_STORE_NAME, localForageInstance } from "@/lib/localforage-storage";
import { getActiveUserScope, scopedStorageKey } from "@/lib/user-scope";
import { browserVideoProvider } from "@/services/providers/ark-video-provider";
import { storageProviderForUpload } from "@/services/storage-provider";
import { channelConnectionSignature, resolveModelChannel, useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import type { BackendGenerationResult, BackendGenerationTaskOptions } from "@/services/api/generation-task";
import type { GenerationTask, TaskLog } from "@/services/api/task-center";

type BrowserTaskRecord = {
    task: GenerationTask;
    channel_id: string;
    provider_id: string;
    base_url: string;
    request?: Record<string, unknown>;
};

export type BrowserGenerationSubmission = {
    local_task_id: string;
    provider_task_id?: string;
    prompt: string;
    parameters: Record<string, string | number | boolean>;
};

const store = localForageInstance(APP_STATE_STORE_NAME);
const queries = new Map<string, Promise<GenerationTask>>();
const unsavedConnections = new Map<string, ModelChannel>();
const now = () => dayjs().format("YYYY-MM-DD HH:mm:ss");
const prefix = (scope?: string) => `${scopedStorageKey("infinite-canvas:provider-tasks", scope)}:`;
const key = (id: string, scope?: string) => `${prefix(scope)}${id}`;
const operationLock = (operationId: string, scope = getActiveUserScope()) => `${prefix(scope)}operation:${operationId}`;
export const isBrowserGenerationTask = (id: string) => id.startsWith("browser-task-");

const SUBMISSION_PARAMETER_KEYS = [
    "model", "resolution", "ratio", "duration", "frames", "framespersecond", "seed",
    "generate_audio", "watermark", "draft", "draft_task_id", "return_last_frame", "camera_fixed",
    "service_tier", "priority", "execution_expires_after", "output_format",
] as const;

function assertSubmissionScope(scope: string, signal?: AbortSignal) {
    if (signal?.aborted || getActiveUserScope() !== scope) throw new DOMException("已取消读取本地任务记录", "AbortError");
}

function submissionSummary(record: BrowserTaskRecord | null): BrowserGenerationSubmission | undefined {
    const task = record?.task;
    if (!task || typeof task.id !== "string" || !isBrowserGenerationTask(task.id) || typeof task.prompt !== "string") return undefined;
    const parameters: BrowserGenerationSubmission["parameters"] = {};
    try {
        const input: unknown = JSON.parse(task.inputJson || "null");
        const values = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>).parameters : undefined;
        if (values && typeof values === "object" && !Array.isArray(values)) {
            for (const name of SUBMISSION_PARAMETER_KEYS) {
                const value = (values as Record<string, unknown>)[name];
                if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) parameters[name] = value;
            }
        }
    } catch { /* 旧记录或无效 JSON 没有可展示的参数。 */ }
    return {
        local_task_id: task.id,
        provider_task_id: typeof task.providerRequestId === "string" ? task.providerRequestId : undefined,
        prompt: task.prompt,
        parameters,
    };
}

/** 只读取当前账号的本应用提示词记录，不查询上游或刷新任务状态。 */
export async function getBrowserGenerationSubmission(task_id: string, signal?: AbortSignal): Promise<BrowserGenerationSubmission | undefined> {
    const scope = getActiveUserScope();
    const capturedPrefix = prefix(scope);
    assertSubmissionScope(scope, signal);
    if (!isBrowserGenerationTask(task_id)) return undefined;
    const record = await store.getItem<BrowserTaskRecord>(`${capturedPrefix}${task_id}`);
    assertSubmissionScope(scope, signal);
    return record?.task?.id === task_id ? submissionSummary(record) : undefined;
}

/** 云端任务只关联同账号、同连接及服务地址下精确匹配的本地提交记录。 */
export async function listBrowserGenerationSubmissions(channel: ModelChannel, provider_task_ids: readonly string[], signal?: AbortSignal): Promise<Record<string, BrowserGenerationSubmission>> {
    const scope = getActiveUserScope();
    const capturedPrefix = prefix(scope);
    const channelId = channel.id;
    const providerId = channel.provider_id;
    const baseUrl = channel.baseUrl.replace(/\/+$/, "");
    const wanted = new Set(provider_task_ids.filter(Boolean));
    const submissions: Record<string, BrowserGenerationSubmission> = Object.create(null);
    assertSubmissionScope(scope, signal);
    if (!providerId || !wanted.size) return submissions;
    const keys = await store.keys();
    assertSubmissionScope(scope, signal);
    const records = await Promise.all(keys.filter(item => item.startsWith(capturedPrefix)).map(item => store.getItem<BrowserTaskRecord>(item)));
    assertSubmissionScope(scope, signal);
    const ambiguous = new Set<string>();
    for (const record of records) {
        const providerTaskId = record?.task?.providerRequestId;
        if (!record || record.channel_id !== channelId || record.provider_id !== providerId || record.base_url !== baseUrl || !providerTaskId || !wanted.has(providerTaskId) || ambiguous.has(providerTaskId)) continue;
        const summary = submissionSummary(record);
        if (!summary) continue;
        if (submissions[providerTaskId] && submissions[providerTaskId].local_task_id !== summary.local_task_id) {
            delete submissions[providerTaskId];
            ambiguous.add(providerTaskId);
        } else submissions[providerTaskId] = summary;
    }
    return submissions;
}

function notify(task: GenerationTask, event = "canvas:task-updated") {
    window.dispatchEvent(new CustomEvent(event, { detail: { task } }));
}
async function read(id: string, scope?: string) {
    const record = await store.getItem<BrowserTaskRecord>(key(id, scope));
    if (!record) throw new Error("浏览器中没有找到该任务记录");
    return record;
}
async function write(record: BrowserTaskRecord, scope = getActiveUserScope()) {
    record.task.updatedAt = now();
    await store.setItem(key(record.task.id, scope), record);
    if (getActiveUserScope() === scope) notify(record.task);
    return record.task;
}
function connection(record: BrowserTaskRecord): ModelChannel {
    const channel = unsavedConnections.get(record.task.id) || useConfigStore.getState().config.channels.find(item => item.id === record.channel_id);
    if (!channel || channel.provider_id !== record.provider_id) throw new Error("此任务的提供商连接已被删除，请恢复连接后查询");
    if (channel.baseUrl.replace(/\/+$/, "") !== record.base_url) throw new Error("此任务的服务地址已变更，请恢复原地址后查询");
    if (!channel.apiKey.trim()) throw new Error("请先填写此任务对应连接的 API Key");
    return channel;
}
export function usesBrowserVideoProvider(options: Pick<BackendGenerationTaskOptions, "config" | "mode">) {
    if ((options.config.taskWorkflowProvider || "model") !== "model") return false;
    return Boolean(browserVideoProvider(resolveModelChannel(options.config, options.config.model).provider_id));
}

export async function createBrowserGenerationTask(options: BackendGenerationTaskOptions): Promise<GenerationTask> {
    const scope = getActiveUserScope();
    const assertScope = () => {
        if (getActiveUserScope() !== scope) throw new DOMException("工作区已切换", "AbortError");
    };
    const channel = resolveModelChannel(options.config, options.config.model);
    const provider = browserVideoProvider(channel.provider_id);
    if (!provider || options.mode !== "video") throw new Error("该提供商仅支持浏览器视频生成");
    const operationId = options.clientOperationId || createClientId();
    // 同一个操作标识只允许提交一次；跨标签页也使用浏览器锁协调。
    return navigator.locks.request(operationLock(operationId, scope), async () => {
        assertScope();
        const existing = (await listBrowserGenerationTasks()).find(task => task.clientOperationId === operationId);
        assertScope();
        if (existing) return existing;
        options.signal?.throwIfAborted();
        storageProviderForUpload();
        const metadata = options.metadata || {};
        const record: BrowserTaskRecord = {
            channel_id: channel.id, provider_id: channel.provider_id!, base_url: channel.baseUrl.replace(/\/+$/, ""),
            task: {
                id: `browser-task-${createClientId()}`, projectId: options.projectId, type: "canvas_video", provider: channel.provider_id,
                status: "queued", stage: "preparing", prompt: options.prompt, model: options.config.model,
                clientOperationId: operationId, retryOf: options.retryOf, attemptGroupId: options.attemptGroupId,
                attempts: 1, createdAt: now(), updatedAt: now(),
                clientContext: { source: typeof metadata.source === "string" ? metadata.source : "canvas", nodeId: typeof metadata.nodeId === "string" ? metadata.nodeId : undefined, batchIndex: typeof metadata.batchIndex === "number" ? metadata.batchIndex : undefined, batchCount: typeof metadata.batchCount === "number" ? metadata.batchCount : undefined },
            },
        };
        const savedConnection = useConfigStore.getState().config.channels.find(item => item.id === channel.id);
        if (!savedConnection || channelConnectionSignature(savedConnection) !== channelConnectionSignature(channel)) unsavedConnections.set(record.task.id, structuredClone(channel));
        const save = async (event?: string) => {
            await write(record, scope);
            if (getActiveUserScope() !== scope) return;
            if (event) notify(record.task, event);
            options.onTaskUpdate?.(record.task);
        };
        await save("canvas:task-created");
        let submitted = false;
        try {
            assertScope();
            record.request = await provider.prepare(options);
            assertScope();
            const { content: _content, ...parameters } = record.request;
            record.task.inputJson = JSON.stringify({ mode: "video", prompt: options.prompt, parameters });
            if (options.signal?.aborted) throw new DOMException("已停止等待", "AbortError");
            record.task = { ...record.task, status: "running", stage: "submitting", startedAt: now() };
            await save();
            assertScope();
            options.signal?.throwIfAborted();
            storageProviderForUpload();
            submitted = true;
            record.task.providerRequestId = await provider.submit(channel, record.request, options.signal);
            record.task.stage = "queued"; record.task.status = "queued";
            // 不长期保存输入中的临时下载链接或 Base64 素材；重试由画布重新构建。
            delete record.request;
            await save();
        } catch (error) {
            const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
            const uncertain = submitted && !(status >= 400 && status < 500 && status !== 408);
            record.task = {
                ...record.task,
                status: uncertain ? "running" : "failed",
                stage: uncertain ? "submission_unknown" : "failed",
                errorCode: uncertain ? "submission_uncertain" : submitted ? "provider_submission_failed" : "provider_preparation_failed",
                error: uncertain ? "方舟提交结果未确认，请先在方舟控制台查询；此任务不会自动重复提交" : error instanceof Error ? error.message : submitted ? "视频提交失败" : "生成素材准备失败，本次尚未提交生成",
            };
            if (uncertain) record.task.outcome = { phase: "retrievable", regenerate: "blocked", reason: "submission_unknown" };
            delete record.request;
            await save();
            throw new Error(record.task.error, { cause: error });
        }
        assertScope();
        return record.task;
    });
}

export async function listBrowserGenerationTasks(): Promise<GenerationTask[]> {
    const taskPrefix = prefix();
    const keys = (await store.keys()).filter(item => item.startsWith(taskPrefix));
    const records = await Promise.all(keys.map(item => store.getItem<BrowserTaskRecord>(item)));
    return records.flatMap(record => record ? [record.task] : []);
}

export async function promoteBrowserGenerationDraft(task_id: string): Promise<GenerationTask> {
    const record = await read(task_id);
    const parameters = JSON.parse(record.task.inputJson || "{}").parameters || {};
    if (record.provider_id !== "ark-video" || record.task.status !== "succeeded" || !record.task.providerRequestId || parameters.draft !== true) throw new Error("仅已成功完成的方舟样片可以转正式视频");
    const channel = connection(record);
    const config = useConfigStore.getState().config;
    // 固定操作标识防止重复点击或刷新后重复创建收费任务。
    return createBrowserGenerationTask({
        mode: "video", projectId: record.task.projectId, prompt: record.task.prompt,
        clientOperationId: `promote:${task_id}`,
        config: { ...config, channels: [...config.channels.filter(item => item.id !== channel.id), channel], model: record.task.model!, taskWorkflowProvider: "model", videoWatermark: String(parameters.watermark === true), providerOptions: { "volcengine-ark-video": { ...(parameters.output_format ? { output_format: parameters.output_format } : {}), return_last_frame: parameters.return_last_frame === true } } },
        metadata: { source: "task-action", providerOptions: { "volcengine-ark-video": { draft_task_id: record.task.providerRequestId } } },
    });
}

export function queryBrowserGenerationTask(id: string, signal?: AbortSignal): Promise<GenerationTask> {
    const scope = getActiveUserScope();
    const queryKey = key(id, scope);
    // 带取消信号的观察独立执行，避免一个等待者取消其他观察者。
    if (!signal && queries.has(queryKey)) return queries.get(queryKey)!;
    const promise = navigator.locks.request(`browser-task:${id}`, { signal }, async () => {
        const record = await read(id, scope);
        assertSubmissionScope(scope, signal);
        if (["failed", "cancelled"].includes(record.task.status) || (record.task.status === "succeeded" && record.task.resultState === "READY")) return record.task;
        if (!record.task.providerRequestId) {
            const held = (await navigator.locks.query()).held || [];
            const preparing = held.some(lock => lock.name === operationLock(record.task.clientOperationId || ""));
            if (record.task.stage === "preparing" && !preparing) {
                record.task.status = "failed"; record.task.stage = "failed";
                record.task.error = "页面在准备素材时已关闭，本次尚未提交生成任务";
                delete record.request;
                return write(record, scope);
            }
            if (record.task.stage === "submitting" && preparing) return record.task;
            if (record.task.stage === "submission_unknown" || record.task.stage === "submitting") {
                record.task.stage = "submission_unknown";
                record.task.error = "提交结果未确认，请在方舟控制台确认任务 ID 后，通过任务详情关联原任务";
                record.task.outcome = { phase: "retrievable", regenerate: "blocked", reason: "submission_unknown" };
                delete record.request;
                return write(record, scope);
            }
            return record.task;
        }
        const observed = await browserVideoProvider(record.provider_id)!.query(connection(record), record.task.providerRequestId, signal);
        assertSubmissionScope(scope, signal);
        record.task = { ...record.task, status: observed.status, stage: observed.status, error: observed.error, errorCode: observed.error_code };
        if (observed.status === "succeeded") {
            if (!observed.video_url || !/^https?:\/\//.test(observed.video_url)) throw new Error("方舟已完成任务，但没有返回视频地址");
            record.task.previewUrl = observed.video_url; record.task.previewKind = "video";
            const result: BackendGenerationResult = {
                mode: "video",
                video: {
                    dataUrl: observed.video_url, url: observed.video_url, durationMs: observed.duration_ms, mimeType: observed.mime_type,
                    ...(observed.last_frame_url ? { lastFrame: { dataUrl: observed.last_frame_url, mimeType: "image/jpeg" } } : {}),
                },
            };
            record.task.resultJson = JSON.stringify(result);
            record.task.resultState = "PENDING_MATERIALIZATION";
        }
        if (["succeeded", "failed", "cancelled"].includes(observed.status)) record.task.completedAt = now();
        return write(record, scope);
    });
    if (!signal) { queries.set(queryKey, promise); void promise.finally(() => queries.delete(queryKey)).catch(() => undefined); }
    return promise;
}

export async function associateBrowserTask(id: string, upstream_id: string) {
    if (!/^cgt-[A-Za-z0-9_-]+$/.test(upstream_id)) throw new Error("请填写方舟返回的完整 cgt- 任务 ID");
    await navigator.locks.request(`browser-task:${id}`, async () => {
        const record = await read(id);
        if (record.task.providerRequestId) throw new Error("此任务已经关联方舟任务");
        if (!["submitting", "submission_unknown"].includes(record.task.stage || "")) throw new Error("此任务没有待确认的方舟提交");
        const observed = await browserVideoProvider(record.provider_id)!.query(connection(record), upstream_id);
        if (observed.id !== upstream_id) throw new Error("方舟返回的任务 ID 不匹配");
        record.task.providerRequestId = upstream_id; record.task.status = "running"; record.task.stage = "running";
        record.task.error = undefined; record.task.errorCode = undefined;
        record.task.outcome = undefined;
        await write(record);
    });
    return queryBrowserGenerationTask(id);
}

export async function cancelBrowserGenerationTask(id: string) {
    return navigator.locks.request(`browser-task:${id}`, async () => {
        const record = await read(id);
        if (!record.task.providerRequestId) throw new Error("提交结果未确认，无法取消；请先关联方舟任务 ID");
        const provider = browserVideoProvider(record.provider_id)!;
        const channel = connection(record);
        const observed = await provider.query(channel, record.task.providerRequestId);
        if (observed.status !== "queued") throw new Error("方舟仅支持取消排队中的任务，请刷新状态查看生成结果");
        await provider.cancel(channel, record.task.providerRequestId);
        record.task.status = "cancelled"; record.task.stage = "cancelled"; record.task.completedAt = now();
        record.task.providerCancelStatus = "confirmed";
        await write(record); notify(record.task, "canvas:task-cancelled");
        return record.task;
    });
}

export async function deleteBrowserGenerationTask(id: string) {
    const record = await read(id);
    if (["queued", "running"].includes(record.task.status)) throw new Error("请先完成或取消任务，再删除本地记录");
    await store.removeItem(key(id));
    unsavedConnections.delete(id);
}
export async function browserTaskLogs(id: string): Promise<TaskLog[]> {
    const { task } = await read(id);
    return [{ id: `${id}:state`, taskId: id, level: task.error ? "warn" : "info", stage: task.stage || task.status, provenance: task.providerRequestId ? "provider_observation" : "task_state", createdAt: task.updatedAt, summary: task.error || `方舟任务 ${task.providerRequestId || "尚未确认"}：${task.status}` }];
}
export async function updateBrowserTaskResult(id: string, result: BackendGenerationResult, assetId: string, signal?: AbortSignal) {
    const scope = getActiveUserScope();
    return navigator.locks.request(`browser-task:${id}`, { signal }, async () => {
        const record = await read(id, scope);
        assertSubmissionScope(scope, signal);
        record.task.resultJson = JSON.stringify(result); record.task.resultState = "READY";
        record.task.previewUrl = result.video?.url || result.video?.dataUrl;
        record.task.outcome = { phase: "ready", regenerate: "allowed", reason: "result_ready" };
        record.task.outputs = [{ outputIndex: 0, mediaType: "video", materializedAssetId: assetId }];
        return write(record, scope);
    });
}
