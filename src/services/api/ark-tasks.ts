import { publicArkMediaUrl } from "@/lib/ark-media-url";
import type { BackendGenerationResult } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import type { GenerationTask, GenerationTaskPreview } from "@/services/api/task-center";
import { cloudRequest, cloudUtcTimestamp } from "@/services/canvas-cloud-client";

export type ArkTaskReference = {
    id?: string;
    url: string;
    name?: string;
    mime_type?: string;
    width?: number;
    height?: number;
    duration_ms?: number;
    bytes?: number;
};

type ArkTaskContext = {
    source?: string;
    node_id?: string;
    scene_id?: string;
    conversation_id?: string;
    message_id?: string;
    batch_index?: number;
    batch_count?: number;
    domain_project_id?: string;
    chapter_id?: string;
    chapter_operation?: "characters" | "storyboard";
    shot_id?: string;
    workflow_step_id?: string;
    artifact_type?: string;
};

export type ArkGenerationRequest = {
    channel_id: string;
    model: string;
    mode: "text" | "image" | "video";
    prompt: string;
    canvas_id?: number;
    client_operation_id: string;
    client_context?: ArkTaskContext;
    parameters: Record<string, unknown>;
    reference_images?: ArkTaskReference[];
    reference_videos?: ArkTaskReference[];
    reference_audios?: ArkTaskReference[];
    text_history?: Array<{ role: "user" | "assistant" | "system"; content: string }>;
    text_messages?: Record<string, unknown>[];
    text_tools?: readonly unknown[];
    text_tool_choice?: string | Record<string, unknown>;
    retry_of?: string;
    attempt_group_id?: string;
};

type ArkResultMedia = {
    url: string;
    storage_key?: string;
    mime_type?: string;
    width?: number;
    height?: number;
    bytes?: number;
    duration_ms?: number;
};

type ArkTaskResponse = {
    id: string;
    type: string;
    status: GenerationTask["status"];
    stage?: string;
    progress?: number;
    prompt: string;
    operation?: string;
    model: string;
    provider_request_id?: string;
    error?: string;
    error_code?: string;
    attempts: number;
    canvas_id?: number;
    client_operation_id: string;
    client_context?: ArkTaskContext;
    retry_of?: string;
    attempt_group_id?: string;
    result_state?: GenerationTask["resultState"];
    input_json?: string;
    result_json?: string;
    preview?: {
        images?: { output_index: number; url: string; width?: number; height?: number }[];
        video?: { url: string; duration_ms?: number };
    };
    provider_cancel_status?: GenerationTask["providerCancelStatus"];
    provider_cancel_requested_at?: string;
    receipt_recorded?: boolean;
    text_draft?: string;
    created_at: string;
    updated_at: string;
    started_at?: string;
    completed_at?: string;
    outputs?: Array<{ output_index: number; media_type: "image" | "video" | "audio"; materialized_asset_id?: string; provider_artifact_ref?: string }>;
};

const taskPath = "/generation-tasks";
export const isArkGenerationTask = (id: string) => id.startsWith("ark-task-");

function resultMedia(media: ArkResultMedia) {
    return {
        dataUrl: "",
        url: media.url,
        storageKey: media.storage_key,
        mimeType: media.mime_type,
        width: media.width,
        height: media.height,
        bytes: media.bytes,
        durationMs: media.duration_ms,
    };
}

function taskResult(result: string | undefined) {
    if (!result) return undefined;
    const value = JSON.parse(result) as {
        mode?: BackendGenerationResult["mode"];
        text?: string;
        reasoning?: string;
        tool_calls?: BackendGenerationResult["toolCalls"];
        images?: ArkResultMedia[];
        video?: ArkResultMedia & { last_frame?: ArkResultMedia };
    };
    const normal: BackendGenerationResult = {
        mode: value.mode,
        text: value.text,
        reasoning: value.reasoning,
        toolCalls: value.tool_calls,
        images: value.images?.map(resultMedia),
        video: value.video && { ...resultMedia(value.video), lastFrame: value.video.last_frame && resultMedia(value.video.last_frame) },
    };
    return JSON.stringify(normal);
}

function previewUrl(input: unknown) {
    const url = publicArkMediaUrl(input);
    return url?.startsWith("https://") ? url : undefined;
}

function positiveInteger(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function taskPreview(task: ArkTaskResponse): GenerationTaskPreview | undefined {
    const materializing = task.status === "running" && task.result_state === "MATERIALIZING";
    const retryable = task.status === "failed" && (task.result_state === "FAILED_RETRYABLE" || task.stage === "materialization_failed");
    if ((!materializing && !retryable) || !task.preview) return undefined;

    const images = Array.isArray(task.preview.images) ? task.preview.images.flatMap(image => {
        const url = previewUrl(image?.url);
        const outputIndex = image?.output_index;
        if (!url || !Number.isSafeInteger(outputIndex) || outputIndex < 0) return [];
        return [{ outputIndex, url, width: positiveInteger(image.width), height: positiveInteger(image.height) }];
    }) : [];
    const videoUrl = previewUrl(task.preview.video?.url);
    const video = videoUrl ? { url: videoUrl, durationMs: positiveInteger(task.preview.video?.duration_ms) } : undefined;
    if (images.length || video) return { images: images.length ? images : undefined, video };
}

function readTask(task: ArkTaskResponse): GenerationTask {
    const context = task.client_context;
    const outcome: GenerationTask["outcome"] = task.stage === "submission_unknown"
        ? { phase: "retrievable", regenerate: "blocked", reason: "submission_unknown" }
        : task.result_state === "FAILED_RETRYABLE" || task.stage === "query_failed"
            ? { phase: "retrievable", regenerate: "blocked", reason: "delivery_pending" }
            : task.stage === "failed" && task.provider_request_id
                ? { phase: "failed", regenerate: "confirm", reason: "task_failed" }
                : undefined;
    return {
        id: task.id,
        type: task.type,
        provider: "ark",
        status: task.status,
        stage: task.stage,
        progress: task.progress,
        prompt: task.prompt,
        operation: task.operation,
        model: task.model,
        providerRequestId: task.provider_request_id,
        error: task.error,
        errorCode: task.error_code,
        attempts: task.attempts,
        projectId: task.canvas_id ? String(task.canvas_id) : undefined,
        outcome,
        clientOperationId: task.client_operation_id,
        retryOf: task.retry_of,
        attemptGroupId: task.attempt_group_id,
        clientContext: context && {
            source: context.source,
            nodeId: context.node_id,
            sceneId: context.scene_id,
            conversationId: context.conversation_id,
            messageId: context.message_id,
            batchIndex: context.batch_index,
            batchCount: context.batch_count,
            domainProjectId: context.domain_project_id,
            chapterId: context.chapter_id,
            chapterOperation: context.chapter_operation,
            shotId: context.shot_id,
            workflowStepId: context.workflow_step_id,
            artifactType: context.artifact_type,
        },
        resultState: task.result_state,
        inputJson: task.input_json,
        resultJson: taskResult(task.result_json),
        preview: taskPreview(task),
        providerCancelStatus: task.provider_cancel_status,
        providerCancelRequestedAt: task.provider_cancel_requested_at ? cloudUtcTimestamp(task.provider_cancel_requested_at) : undefined,
        receiptRecorded: task.receipt_recorded,
        textDraft: task.text_draft,
        createdAt: cloudUtcTimestamp(task.created_at),
        updatedAt: cloudUtcTimestamp(task.updated_at),
        startedAt: task.started_at ? cloudUtcTimestamp(task.started_at) : undefined,
        completedAt: task.completed_at ? cloudUtcTimestamp(task.completed_at) : undefined,
        outputs: task.outputs?.map(output => ({
            outputIndex: output.output_index,
            mediaType: output.media_type,
            materializedAssetId: output.materialized_asset_id,
            providerArtifactRef: output.provider_artifact_ref,
        })),
    };
}

export function createArkGenerationTask(input: ArkGenerationRequest, signal?: AbortSignal) {
    return cloudRequest<ArkTaskResponse>(taskPath, { method: "POST", body: input, signal }).then(readTask);
}

export function queryArkGenerationTask(id: string, signal?: AbortSignal) {
    return cloudRequest<ArkTaskResponse>(`${taskPath}/${encodeURIComponent(id)}`, { signal }).then(readTask);
}

export async function findArkGenerationTask(operationId: string, canvasId?: string, signal?: AbortSignal) {
    const query = canvasId ? `?${new URLSearchParams({ canvas_id: canvasId })}` : "";
    try {
        return readTask(await cloudRequest<ArkTaskResponse>(`${taskPath}/by-operation/${encodeURIComponent(operationId)}${query}`, { signal }));
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
    }
}

export async function listArkGenerationTasks(options: {
    canvas_id?: string;
    channel_id?: string;
    provider_task_ids?: string[];
    active_only?: boolean;
    limit?: number;
    cursor?: string;
} = {}, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (options.canvas_id) query.set("canvas_id", options.canvas_id);
    if (options.channel_id) query.set("channel_id", options.channel_id);
    if (options.provider_task_ids?.length) query.set("provider_task_ids", options.provider_task_ids.join(","));
    if (options.active_only) query.set("active_only", "true");
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    const response = await cloudRequest<{ tasks: ArkTaskResponse[]; next_cursor?: string }>(`${taskPath}?${query}`, { signal });
    return { tasks: response.tasks.map(readTask), nextCursor: response.next_cursor };
}

export function runArkTaskAction(id: string, action: "cancel" | "retry" | "restore" | "promote" | "associate", options: { provider_task_id?: string; client_operation_id?: string; signal?: AbortSignal } = {}) {
    const { signal, ...body } = options;
    return cloudRequest<ArkTaskResponse>(`${taskPath}/${encodeURIComponent(id)}/${action}`, { method: "POST", body, signal }).then(readTask);
}

export function deleteArkGenerationTask(id: string) {
    return cloudRequest<void>(`${taskPath}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export type ArkGenerationSubmission = {
    local_task_id: string;
    provider_task_id?: string;
    prompt: string;
    parameters: Record<string, string | number | boolean>;
};

export function arkGenerationSubmission(task: GenerationTask): ArkGenerationSubmission {
    const input = JSON.parse(task.inputJson || "{}") as { parameters?: Record<string, unknown> };
    const source = input.parameters ?? {};
    const parameters: ArkGenerationSubmission["parameters"] = {};
    for (const [key, value] of Object.entries({ ...source.options as Record<string, unknown> | undefined, ...source })) {
        if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) parameters[key] = value;
    }
    return { local_task_id: task.id, provider_task_id: task.providerRequestId, prompt: task.prompt, parameters };
}
