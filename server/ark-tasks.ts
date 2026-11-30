import { createHash, randomUUID } from "node:crypto";
import { canonicalize } from "json-canonicalize";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { publicArkMediaUrl } from "@/lib/ark-media-url";
import { readArkTextInput } from "./ark-generation-request.ts";
import { ArkRejection, cancelArkTask, matchingArkModel, persistArkOutput, prepareArkTask, queryArkTask, requireArkStorage, submitArkTask, verifyArkChannel, type ArkGeneratedOutput, type ArkTaskInput } from "./ark-provider.ts";
import { resourceId } from "./database.ts";
import { FILE_STATUS, type createFileRepository } from "./file-repository.ts";
import { HttpError } from "./http-error.ts";
import type { createUserSettingsRepository } from "./user-settings-repository.ts";

const MODE = { text: 1, image: 2, video: 3 } as const;
const MODE_NAME = { 1: "text", 2: "image", 3: "video" } as const;
const STAGE = {
    queued: 1,
    submitting: 2,
    submission_unknown: 3,
    provider_queued: 4,
    provider_running: 5,
    materializing: 6,
    succeeded: 7,
    failed: 8,
    cancelled: 9,
    materialization_failed: 10,
    query_failed: 11,
} as const;
type Stage = (typeof STAGE)[keyof typeof STAGE];
const STAGE_NAME = {
    [STAGE.queued]: "queued",
    [STAGE.submitting]: "submitting",
    [STAGE.submission_unknown]: "submission_unknown",
    [STAGE.provider_queued]: "queued",
    [STAGE.provider_running]: "running",
    [STAGE.materializing]: "正在取回生成结果",
    [STAGE.succeeded]: "succeeded",
    [STAGE.failed]: "failed",
    [STAGE.cancelled]: "cancelled",
    [STAGE.materialization_failed]: "materialization_failed",
    [STAGE.query_failed]: "query_failed",
} as const;
const STATUS = {
    [STAGE.queued]: "queued",
    [STAGE.submitting]: "running",
    [STAGE.submission_unknown]: "failed",
    [STAGE.provider_queued]: "queued",
    [STAGE.provider_running]: "running",
    [STAGE.materializing]: "running",
    [STAGE.succeeded]: "succeeded",
    [STAGE.failed]: "failed",
    [STAGE.cancelled]: "cancelled",
    [STAGE.materialization_failed]: "failed",
    [STAGE.query_failed]: "failed",
} as const;
const ACTIVE_STAGES: readonly Stage[] = [STAGE.queued, STAGE.submitting, STAGE.provider_queued, STAGE.provider_running, STAGE.materializing];
const CANCEL_STATE = { none: 0, requested: 1, confirmed: 2, uncertain: 3 } as const;
const CANCEL_NAME = { 0: undefined, 1: "requested", 2: "confirmed", 3: "uncertain" } as const;
const POLL_SECONDS = 4;
const LEASE_SECONDS = 120;
const TEXT_DRAFT_WRITE_INTERVAL_MS = 1_000;
const TASK_ID = /^ark-task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const PROVIDER_TASK_ID = /^[a-zA-Z0-9_-]{1,191}$/u;
const IDENTIFIER = /^[a-zA-Z0-9_:.~-]{1,191}$/u;
const SUBMITTED_FIELDS = new Set([
    "model", "resolution", "ratio", "duration", "frames", "framespersecond", "seed",
    "generate_audio", "watermark", "draft", "return_last_frame", "camera_fixed",
    "service_tier", "priority", "execution_expires_after", "output_format", "omni_reference_task_type",
    "size", "n", "response_format", "sequential_image_generation", "max_tokens", "temperature", "stream", "reasoning_effort",
]);

type Settings = ReturnType<typeof createUserSettingsRepository>;
type Files = ReturnType<typeof createFileRepository>;
type Result = Awaited<ReturnType<typeof persistArkOutput>>;
type Reference = NonNullable<ArkTaskInput["reference_images"]>[number];
type TaskRequest = Omit<ArkTaskInput, "channel_id" | "mode" | "model" | "prompt">;
type Context = Record<string, string | number>;
type TaskPreview = {
    images?: Array<{ output_index: number; url: string; width?: number; height?: number }>;
    video?: { url: string; duration_ms?: number };
};
type NewTask = {
    input: ArkTaskInput;
    canvasId: number;
    operationId: string;
    context?: Context;
    retryOf: string;
    attemptGroupId: string;
};

interface TaskRow extends RowDataPacket {
    id: string;
    user_id: number;
    canvas_id: number;
    channel_id: string;
    model: string;
    mode: keyof typeof MODE_NAME;
    stage: Stage;
    operation: string;
    client_operation_id: string;
    client_context: Context | null;
    retry_of: string;
    attempt_group_id: string;
    attempts: number;
    provider_base_url: string;
    provider_model_family: string;
    provider_request_id: string;
    prompt: string | null;
    request_hash: string;
    request_json: TaskRequest | null;
    submitted_parameters: Record<string, string | number | boolean> | null;
    generated_output: ArkGeneratedOutput | null;
    text_draft: string | null;
    result_json: Result | null;
    error_code: string;
    error_message: string | null;
    cancel_requested_at: string | null;
    cancel_state: keyof typeof CANCEL_NAME;
    next_run_at: string | null;
    lease_token: string;
    lease_until: string | null;
    started_at: string | null;
    completed_at: string | null;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
}

function record(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, `${label}必须是对象`);
    return value as Record<string, unknown>;
}

function identifier(value: unknown, label: string, pattern = IDENTIFIER) {
    if (typeof value !== "string" || !pattern.test(value)) throw new HttpError(400, `${label}无效`);
    return value;
}

function optionalIdentifier(value: unknown, label: string, pattern = IDENTIFIER) {
    return value === undefined ? "" : identifier(value, label, pattern);
}

function canvasId(value: unknown) {
    if (value === undefined || value === null || value === "") return 0;
    return resourceId(typeof value === "string" && /^[1-9]\d*$/u.test(value) ? Number(value) : value, "画布 ID");
}

function boundedText(value: unknown, maxBytes: number, label: string) {
    if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes) throw new HttpError(400, `${label}无效或过长`);
    return value;
}

function optionalNumber(value: unknown, label: string) {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw new HttpError(400, `${label}无效`);
    return value;
}

function referenceItems(value: unknown, label: string): Reference[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 32) throw new HttpError(400, `${label}列表无效`);
    return value.map((item) => {
        const ref = record(item, label);
        const url = boundedText(ref.url, 8192, `${label}地址`);
        const parsed = URL.parse(url);
        const arkAsset = /^asset:\/\/[a-zA-Z0-9_-]{1,255}$/u.test(url);
        if (!arkAsset && (!parsed || !["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash)) {
            throw new HttpError(400, `${label}需要使用公网 HTTP(S) 地址或方舟素材 ID`);
        }
        return {
            url: arkAsset ? url : parsed!.href,
            id: ref.id === undefined ? undefined : boundedText(ref.id, 256, `${label}标识`) || undefined,
            name: ref.name === undefined ? undefined : boundedText(ref.name, 512, `${label}名称`),
            mime_type: ref.mime_type === undefined ? undefined : boundedText(ref.mime_type, 256, `${label}格式`),
            width: optionalNumber(ref.width, `${label}宽度`),
            height: optionalNumber(ref.height, `${label}高度`),
            duration_ms: optionalNumber(ref.duration_ms, `${label}时长`),
            bytes: optionalNumber(ref.bytes, `${label}大小`),
        };
    });
}

function textHistory(value: unknown): ArkTaskInput["text_history"] {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 200) throw new HttpError(400, "文本历史条数无效");
    return value.map((item) => {
        const message = record(item, "文本历史");
        const { role } = message;
        if (role !== "user" && role !== "assistant" && role !== "system") throw new HttpError(400, "文本历史角色无效");
        return { role, content: boundedText(message.content, 128 * 1024, "历史消息") };
    });
}

function taskParameters(value: unknown) {
    const parameters = value === undefined ? {} : record(value, "生成参数");
    if (Buffer.byteLength(JSON.stringify(parameters)) > 64 * 1024) throw new HttpError(400, "生成参数过长");
    const options = parameters.options === undefined ? {} : record(parameters.options, "方舟扩展参数");
    if ("draft_task_id" in parameters || "draft_task_id" in options) throw new HttpError(400, "样片转正式需从已完成的样片任务发起");
    return parameters;
}

function clientContext(value: unknown): Context | undefined {
    if (value === undefined) return undefined;
    const context = record(value, "任务来源");
    const allowed = [
        "source", "node_id", "scene_id", "conversation_id", "message_id",
        "domain_project_id", "chapter_id", "chapter_operation", "shot_id", "workflow_step_id", "artifact_type",
    ];
    const normalized: Context = {};
    for (const key of allowed) {
        const field = context[key];
        if (typeof field === "string" && field.length <= 191) normalized[key] = field;
    }
    for (const key of ["batch_index", "batch_count"]) {
        const field = context[key];
        if (typeof field === "number" && Number.isSafeInteger(field) && field >= 0) normalized[key] = field;
    }
    return normalized;
}

function newTask(value: unknown): NewTask {
    const data = record(value, "生成请求");
    const mode = data.mode;
    if (mode !== "text" && mode !== "image" && mode !== "video") throw new HttpError(400, "方舟仅支持文本、图片和视频生成");
    const model = boundedText(data.model, 191, "模型 ID").trim();
    if (!model) throw new HttpError(400, "请填写模型 ID");
    const input: ArkTaskInput = {
        mode,
        model,
        channel_id: identifier(data.channel_id, "连接标识"),
        prompt: boundedText(data.prompt, 60 * 1024, "生成提示词"),
        parameters: taskParameters(data.parameters),
        reference_images: referenceItems(data.reference_images, "参考图片"),
        reference_videos: referenceItems(data.reference_videos, "参考视频"),
        reference_audios: referenceItems(data.reference_audios, "参考音频"),
        ...(mode === "text" ? { text_history: textHistory(data.text_history), ...readArkTextInput(data) } : {}),
    };
    return {
        input,
        canvasId: canvasId(data.canvas_id),
        operationId: identifier(data.client_operation_id, "提交标识"),
        context: clientContext(data.client_context),
        retryOf: optionalIdentifier(data.retry_of, "原任务 ID", TASK_ID),
        attemptGroupId: optionalIdentifier(data.attempt_group_id, "重试分组"),
    };
}

function taskInput(row: TaskRow): ArkTaskInput {
    if (!row.request_json) throw new Error("任务缺少生成参数");
    return { ...row.request_json, channel_id: row.channel_id, model: row.model, mode: MODE_NAME[row.mode], prompt: row.prompt ?? "" };
}

function submissionParameters(body: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(body).filter(([key, value]) => SUBMITTED_FIELDS.has(key) &&
        (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))));
}

function taskDto(row: TaskRow, preview?: TaskPreview) {
    const mode = MODE_NAME[row.mode];
    const result = row.result_json;
    const outputs = result?.images?.map((image, index) => ({ output_index: index, media_type: "image", provider_artifact_ref: image.storage_key })) ??
        (result?.video ? [{ output_index: 0, media_type: "video", provider_artifact_ref: result.video.storage_key }] : undefined);
    const resultState = row.stage === STAGE.succeeded ? "READY" :
        row.stage === STAGE.materializing ? "MATERIALIZING" :
        row.stage === STAGE.materialization_failed ? "FAILED_RETRYABLE" : "NOT_AVAILABLE";
    return {
        id: row.id,
        canvas_id: row.canvas_id || undefined,
        channel_id: row.channel_id,
        client_operation_id: row.client_operation_id,
        client_context: row.client_context || undefined,
        retry_of: row.retry_of || undefined,
        attempt_group_id: row.attempt_group_id || undefined,
        type: `canvas_${mode}`,
        status: STATUS[row.stage],
        stage: STAGE_NAME[row.stage],
        prompt: row.prompt ?? "",
        operation: row.operation || undefined,
        provider: "ark",
        model: row.model,
        provider_request_id: row.provider_request_id || undefined,
        provider_cancel_status: CANCEL_NAME[row.cancel_state],
        provider_cancel_requested_at: row.cancel_requested_at ?? undefined,
        receipt_recorded: Boolean(row.provider_request_id) || row.stage === STAGE.succeeded,
        error: row.error_message || undefined,
        error_code: row.error_code || undefined,
        attempts: row.attempts,
        started_at: row.started_at ?? undefined,
        completed_at: row.completed_at ?? undefined,
        created_at: row.created_at,
        updated_at: row.updated_at,
        input_json: JSON.stringify({ mode, prompt: row.prompt ?? "", parameters: row.submitted_parameters ?? {} }),
        text_draft: row.text_draft ?? undefined,
        result_json: result ? JSON.stringify({ ...result, mode }) : undefined,
        result_state: resultState,
        preview,
        outputs,
    };
}

function cursorRow(value: string | null) {
    if (value === null) return undefined;
    if (!/^[\w-]{1,128}$/u.test(value)) throw new HttpError(400, "任务列表游标无效");
    const [createdAt, taskId] = Buffer.from(value, "base64url").toString().split("|");
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(createdAt) || !TASK_ID.test(taskId)) throw new HttpError(400, "任务列表游标无效");
    return { createdAt, taskId };
}

function sameOperation(row: TaskRow, hash: string) {
    if (row.deleted_at) throw new HttpError(409, "此操作对应的任务已删除");
    if (row.request_hash !== hash) throw new HttpError(409, "此提交标识已用于另一组生成参数");
    return row;
}

function safeError(error: unknown, fallback: string) {
    return error instanceof HttpError ? error.message.slice(0, 2000) : fallback;
}

function queryError(error: unknown) {
    return error instanceof HttpError && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function reportWorkerError(error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    console.error("方舟任务执行器异常", code || (error instanceof Error ? error.name : "unknown"));
}

type TaskDatabase = Pool | PoolConnection;
const TASK_DTO_COLUMNS = `id, canvas_id, channel_id, model, mode, stage, operation, client_operation_id, client_context, retry_of, attempt_group_id, attempts,
    provider_base_url, provider_model_family, provider_request_id, prompt, request_hash, submitted_parameters, text_draft, result_json, error_code, error_message, cancel_state,
    cancel_requested_at, started_at, completed_at, created_at, updated_at, deleted_at`;

interface TaskPreviewRow extends RowDataPacket {
    task_id: string;
    image_index: number | null;
    image_url: string | null;
    width: number | null;
    height: number | null;
    video_url: string | null;
    duration_ms: string | null;
}

function previewUrl(value: unknown) {
    const url = publicArkMediaUrl(value);
    return url?.startsWith("https://") ? url : undefined;
}

function positiveInteger(value: number | null) {
    return value !== null && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function readTaskPreviews(db: TaskDatabase, userId: number, tasks: TaskRow[]) {
    const previews = new Map<string, TaskPreview>();
    const ids = tasks.filter(row => row.mode !== MODE.text && row.result_json === null &&
        (row.stage === STAGE.materializing || row.stage === STAGE.materialization_failed)).map(row => row.id);
    if (!ids.length) return previews;

    // 仅查询预览字段，避免将待转存的 Base64 产物从数据库读到应用层。
    const [rows] = await db.execute<TaskPreviewRow[]>(
        `SELECT task.id AS task_id, image.image_index, image.image_url, image.width, image.height,
            JSON_UNQUOTE(JSON_EXTRACT(task.generated_output, '$.video.url')) AS video_url,
            JSON_UNQUOTE(JSON_EXTRACT(task.generated_output, '$.video.duration_ms')) AS duration_ms
         FROM generation_tasks AS task
         LEFT JOIN JSON_TABLE(COALESCE(task.generated_output, JSON_OBJECT()), '$.images[*]' COLUMNS (
             image_index FOR ORDINALITY, image_url VARCHAR(8192) PATH '$.url',
             width INT UNSIGNED PATH '$.width', height INT UNSIGNED PATH '$.height'
         )) AS image ON task.mode = ${MODE.image}
         WHERE task.user_id = ? AND task.id IN (${ids.map(() => "?").join(",")})
           AND task.stage IN (${STAGE.materializing},${STAGE.materialization_failed})
           AND task.result_json IS NULL AND task.deleted_at IS NULL
         ORDER BY task.id, image.image_index`,
        [userId, ...ids],
    );
    for (const row of rows) {
        const imageUrl = previewUrl(row.image_url);
        if (imageUrl && row.image_index !== null) {
            const preview = previews.get(row.task_id) ?? {};
            const images = preview.images ??= [];
            images.push({ output_index: row.image_index - 1, url: imageUrl, width: positiveInteger(row.width), height: positiveInteger(row.height) });
            previews.set(row.task_id, preview);
        }
        const videoUrl = previewUrl(row.video_url);
        if (videoUrl) previews.set(row.task_id, { video: { url: videoUrl, duration_ms: positiveInteger(Number(row.duration_ms)) } });
    }
    return previews;
}

type StateChange = Partial<{
    provider_request_id: string;
    error_code: string;
    error_message: string | null;
    generated_output: string | null;
    text_draft: string | null;
    result_json: string;
    cancel_state: number;
}>;

function encodeJson(value: unknown) {
    return value === undefined ? null : JSON.stringify(value);
}

async function taskTransaction<T>(pool: Pool, action: (connection: PoolConnection) => Promise<T>) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const result = await action(connection);
        await connection.commit();
        return result;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function lockAccount(connection: PoolConnection, userId: number) {
    await connection.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [userId]);
}

async function requireCanvas(connection: PoolConnection, userId: number, id: number) {
    if (!id) return;
    const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM canvases WHERE user_id = ? AND id = ? AND deleted_at IS NULL FOR SHARE", [userId, id],
    );
    if (!rows.length) throw new HttpError(404, "画布不存在");
}

async function validateReferenceOwnership(pool: Pool, userId: number, input: ArkTaskInput) {
    const refs = [...input.reference_images ?? [], ...input.reference_videos ?? [], ...input.reference_audios ?? []];
    const embedded = input.text_messages?.flatMap(({ content }) => Array.isArray(content) ? content.flatMap((value: unknown) => {
        const part = record(value, "文本消息素材");
        if (part.type !== "image_url") return [];
        const { url } = record(part.image_url, "文本消息图片");
        return typeof url === "string" ? [url] : [];
    }) : []) ?? [];
    const urls = [...new Set([...refs.map((ref) => ref.url), ...embedded].flatMap((value) => {
        const url = URL.parse(value);
        if (url?.protocol !== "https:") return [];
        url.search = "";
        return [url.href];
    }))];
    if (!urls.length) return;
    const [files] = await pool.execute<Array<RowDataPacket & { user_id: number; status: number }>>(
        `SELECT user_id, status FROM files WHERE public_url IN (${urls.map(() => "?").join(", ")})`, urls,
    );
    if (files.some((file) => file.user_id !== userId || file.status !== FILE_STATUS.ready)) {
        throw new HttpError(400, "有参考文件不存在或当前账号无法使用");
    }
}

async function findOperation(db: TaskDatabase, userId: number, operationId: string, columns = TASK_DTO_COLUMNS) {
    const [rows] = await db.execute<TaskRow[]>(`SELECT ${columns} FROM generation_tasks WHERE user_id = ? AND client_operation_id = ?`, [userId, operationId]);
    return rows[0];
}

async function getTask(db: TaskDatabase, userId: number, taskId: string, lock = false) {
    const [rows] = await db.execute<TaskRow[]>(
        `SELECT ${lock ? "*" : TASK_DTO_COLUMNS} FROM generation_tasks WHERE user_id = ? AND id = ? AND deleted_at IS NULL${lock ? " FOR UPDATE" : ""}`,
        [userId, taskId],
    );
    if (!rows[0]) throw new HttpError(404, "生成任务不存在");
    return rows[0];
}

async function validateProviderId(connection: PoolConnection, row: TaskRow, providerId: string) {
    const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM generation_tasks WHERE user_id = ? AND channel_id = ? AND provider_request_id = ? AND id <> ?",
        [row.user_id, row.channel_id, providerId, row.id],
    );
    if (rows.length) throw new HttpError(409, "该方舟任务已关联到其他生成记录");
}

function operationFromInput(input: ArkTaskInput) {
    const operation = input.parameters?.draft_task_id ? "draft_promotion" : input.parameters?.operation ?? input.mode;
    return identifier(operation, "生成方式", /^[a-zA-Z0-9_-]{1,64}$/u);
}

function preflightRetry(row: TaskRow) {
    if (row.stage !== STAGE.failed && row.stage !== STAGE.cancelled) throw new HttpError(409, "仅已明确失败或取消的任务可以重新生成");
}

export function createArkTaskService(pool: Pool, settings: Settings, files: Files) {
    async function enqueue(userId: number, task: NewTask, promote = false) {
        const { input, operationId, context, retryOf, attemptGroupId } = task;
        const hash = createHash("sha256").update(canonicalize({ input, canvas_id: task.canvasId, context, retry_of: retryOf, attempt_group_id: attemptGroupId })).digest("hex");
        const existing = await findOperation(pool, userId, operationId);
        if (existing) return taskDto(sameOperation(existing, hash));
        const baseUrl = await verifyArkChannel(userId, input, settings);
        if (input.mode !== "text") await requireArkStorage(userId, settings);
        await validateReferenceOwnership(pool, userId, input);
        return taskTransaction(pool, async (connection) => {
            // 已知任务和客户端提交标识在同一账号内串行核对，双击或多标签页只创建一条任务。
            await lockAccount(connection, userId);
            const concurrent = await findOperation(connection, userId, operationId);
            if (concurrent) return taskDto(sameOperation(concurrent, hash));
            await requireCanvas(connection, userId, task.canvasId);
            let previous: TaskRow | undefined;
            if (retryOf) {
                previous = await getTask(connection, userId, retryOf, true);
                if (previous.canvas_id !== task.canvasId) throw new HttpError(400, "原任务与当前画布不一致");
                if (promote) {
                    if (previous.stage !== STAGE.succeeded || previous.channel_id !== input.channel_id || previous.provider_base_url !== baseUrl ||
                        previous.provider_request_id !== input.parameters?.draft_task_id || previous.submitted_parameters?.draft !== true) {
                        throw new HttpError(409, "请使用同连接、同模型下已完成的样片任务");
                    }
                } else {
                    preflightRetry(previous);
                }
                const [duplicates] = await connection.execute<TaskRow[]>(
                    `SELECT ${TASK_DTO_COLUMNS} FROM generation_tasks WHERE user_id = ? AND retry_of = ? ORDER BY created_at, id LIMIT 1`,
                    [userId, retryOf],
                );
                if (duplicates[0]) return taskDto(sameOperation(duplicates[0], hash));
            }
            const id = `ark-task-${randomUUID()}`;
            const { channel_id, model, mode, prompt, ...request } = input;
            await connection.execute(
                `INSERT INTO generation_tasks
                 (id, user_id, canvas_id, channel_id, model, mode, operation, client_operation_id, client_context, retry_of,
                  attempt_group_id, attempts, provider_base_url, prompt, request_hash, request_json, next_run_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
                [id, userId, task.canvasId, channel_id, model, MODE[mode], operationFromInput(input), operationId, encodeJson(context),
                    retryOf, attemptGroupId || previous?.attempt_group_id || previous?.id || id, previous ? previous.attempts + 1 : 1,
                    baseUrl, prompt, hash, encodeJson(request)],
            );
            return taskDto(await getTask(connection, userId, id));
        });
    }

    async function list(userId: number, query: URLSearchParams) {
        const where = ["user_id = ?", "deleted_at IS NULL"];
        const values: Array<string | number> = [userId];
        const requestedCanvas = canvasId(query.get("canvas_id"));
        if (requestedCanvas) {
            where.push("canvas_id = ?");
            values.push(requestedCanvas);
        }
        if (query.get("active_only") === "true") where.push(`stage IN (${ACTIVE_STAGES.join(",")})`);
        const channel = query.get("channel_id");
        if (channel !== null) {
            where.push("channel_id = ?");
            values.push(identifier(channel, "连接标识"));
        }
        const providerIds = query.get("provider_task_ids");
        if (providerIds !== null) {
            const ids = providerIds.split(",");
            if (!channel || ids.length > 100 || !ids.every((id) => PROVIDER_TASK_ID.test(id))) throw new HttpError(400, "方舟任务查询条件无效");
            where.push(`provider_request_id IN (${ids.map(() => "?").join(", ")})`);
            values.push(...ids);
        }
        const cursor = cursorRow(query.get("cursor"));
        if (cursor) {
            where.push("(created_at < ? OR (created_at = ? AND id < ?))");
            values.push(cursor.createdAt, cursor.createdAt, cursor.taskId);
        }
        const limit = Number(query.get("limit") ?? "100");
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, "任务查询每页需为 1 至 100 条");
        const [rows] = await pool.execute<TaskRow[]>(
            `SELECT ${TASK_DTO_COLUMNS} FROM generation_tasks WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
            [...values, limit + 1],
        );
        const shown = rows.slice(0, limit);
        const previews = await readTaskPreviews(pool, userId, shown);
        const last = shown.at(-1);
        return {
            tasks: shown.map(row => taskDto(row, previews.get(row.id))),
            next_cursor: rows.length > limit && last ? Buffer.from(`${last.created_at}|${last.id}`).toString("base64url") : undefined,
        };
    }

    async function byOperation(userId: number, rawOperationId: string, rawCanvasId: string | null) {
        const operationId = identifier(rawOperationId, "提交标识");
        const canvas = canvasId(rawCanvasId);
        const row = await findOperation(pool, userId, operationId);
        if (!row || row.deleted_at || (canvas && row.canvas_id !== canvas)) throw new HttpError(404, "生成任务不存在");
        const previews = await readTaskPreviews(pool, userId, [row]);
        return taskDto(row, previews.get(row.id));
    }

    async function cancel(userId: number, taskId: string) {
        return taskTransaction(pool, async (connection) => {
            const row = await getTask(connection, userId, taskId, true);
            if (row.stage === STAGE.cancelled) return taskDto(row);
            if (row.stage === STAGE.queued) {
                await connection.execute(
                    `UPDATE generation_tasks SET stage = ?, cancel_state = ?, cancel_requested_at = UTC_TIMESTAMP(),
                     completed_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(), next_run_at = NULL, lease_token = '', lease_until = NULL WHERE id = ?`,
                    [STAGE.cancelled, CANCEL_STATE.confirmed, taskId],
                );
            } else if (row.stage === STAGE.provider_queued || (row.stage === STAGE.submitting && row.mode === MODE.video)) {
                if (row.cancel_state === CANCEL_STATE.requested) return taskDto(row);
                await connection.execute(
                    `UPDATE generation_tasks SET cancel_state = ?, cancel_requested_at = UTC_TIMESTAMP(),
                     next_run_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ?`,
                    [CANCEL_STATE.requested, taskId],
                );
            } else {
                throw new HttpError(409, "方舟只允许取消尚未开始生成的视频任务");
            }
            return taskDto(await getTask(connection, userId, taskId));
        });
    }

    async function restore(userId: number, taskId: string) {
        return taskTransaction(pool, async (connection) => {
            const row = await getTask(connection, userId, taskId, true);
            if (row.stage === STAGE.succeeded || row.stage === STAGE.materializing || row.stage === STAGE.provider_queued || row.stage === STAGE.provider_running) return taskDto(row);
            if (row.stage !== STAGE.materialization_failed && row.stage !== STAGE.query_failed) throw new HttpError(409, "此任务没有可恢复的生成结果");
            const stage = row.mode === MODE.video && row.provider_request_id ? STAGE.provider_running : STAGE.materializing;
            if (stage === STAGE.materializing && !row.generated_output) throw new HttpError(409, "此任务没有可恢复的生成结果");
            await connection.execute(
                `UPDATE generation_tasks SET stage = ?, error_code = '', error_message = NULL, completed_at = NULL,
                 updated_at = UTC_TIMESTAMP(), next_run_at = UTC_TIMESTAMP() WHERE id = ?`, [stage, taskId],
            );
            return taskDto(await getTask(connection, userId, taskId));
        });
    }

    async function retryOrPromote(userId: number, taskId: string, body: unknown, promote: boolean) {
        const operationId = optionalIdentifier(record(body, "操作参数").client_operation_id, "提交标识") || `${promote ? "promote" : "retry"}:${taskId}`;
        const row = await taskTransaction(pool, (connection) => getTask(connection, userId, taskId, true));
        const old = taskInput(row);
        const submitted = row.submitted_parameters;
        const input: ArkTaskInput = promote ? {
            channel_id: row.channel_id,
            model: row.model,
            mode: "video",
            prompt: row.prompt ?? "",
            parameters: {
                draft_task_id: row.provider_request_id,
                watermark: submitted?.watermark,
                options: {
                    output_format: submitted?.output_format,
                    return_last_frame: submitted?.return_last_frame,
                },
            },
        } : old;
        return enqueue(userId, {
            input, canvasId: row.canvas_id, operationId, context: row.client_context ?? undefined,
            retryOf: taskId, attemptGroupId: row.attempt_group_id,
        }, promote);
    }

    async function associate(userId: number, taskId: string, value: unknown) {
        const providerId = identifier(record(value, "关联请求").provider_task_id, "方舟任务 ID", PROVIDER_TASK_ID);
        const task = await getTask(pool, userId, taskId);
        if (task.provider_request_id === providerId) return taskDto(task);
        if (task.stage !== STAGE.submission_unknown || task.mode !== MODE.video) throw new HttpError(409, "仅提交待确认的视频任务可以关联");
        const observed = await queryArkTask(userId, task.channel_id, providerId, settings, task.provider_base_url);
        if (!matchingArkModel(task.model, observed.model, task.provider_model_family || undefined)) {
            throw new HttpError(409, "方舟任务模型与原提交不匹配");
        }
        if (Boolean(task.submitted_parameters?.draft) !== Boolean(observed.draft)) throw new HttpError(409, "方舟任务类型与原提交不匹配");
        return taskTransaction(pool, async (connection) => {
            await lockAccount(connection, userId);
            const locked = await getTask(connection, userId, taskId, true);
            if (locked.provider_request_id === providerId) return taskDto(locked);
            if (locked.stage !== STAGE.submission_unknown) throw new HttpError(409, "此任务的提交状态已经变更");
            await validateProviderId(connection, locked, providerId);
            await connection.execute(
                `UPDATE generation_tasks SET stage = ?, provider_request_id = ?, completed_at = NULL, error_code = '',
                 error_message = NULL, updated_at = UTC_TIMESTAMP(), next_run_at = UTC_TIMESTAMP() WHERE id = ?`,
                [STAGE.provider_running, providerId, taskId],
            );
            return taskDto(await getTask(connection, userId, taskId));
        });
    }

    async function remove(userId: number, taskId: string) {
        return taskTransaction(pool, async (connection) => {
            const row = await getTask(connection, userId, taskId, true);
            if (ACTIVE_STAGES.includes(row.stage) || (row.stage === STAGE.submission_unknown && row.mode === MODE.video)) throw new HttpError(409, "进行中或提交待关联的视频任务无法删除");
            await connection.execute(
                `UPDATE generation_tasks SET deleted_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(),
                 request_json = NULL, generated_output = NULL, result_json = NULL, text_draft = NULL, prompt = NULL, submitted_parameters = NULL WHERE id = ?`,
                [taskId],
            );
        });
    }

    async function claim() {
        return taskTransaction(pool, async (connection) => {
            const [rows] = await connection.execute<TaskRow[]>(
                `SELECT * FROM generation_tasks WHERE next_run_at <= UTC_TIMESTAMP() AND deleted_at IS NULL
                 AND (lease_until IS NULL OR lease_until <= UTC_TIMESTAMP()) ORDER BY next_run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
            );
            const row = rows[0];
            if (!row) return undefined;
            const lease = randomUUID();
            await connection.execute(
                `UPDATE generation_tasks SET lease_token = ?, lease_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND) WHERE id = ?`,
                [lease, LEASE_SECONDS, row.id],
            );
            return { ...row, lease_token: lease };
        });
    }

    async function settle(row: TaskRow, stage: Stage, fields: StateChange = {}, delay?: number, db: TaskDatabase = pool) {
        const keys = Object.keys(fields);
        const values = Object.values(fields);
        const nextRun = delay === undefined ? "NULL" : "DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)";
        const completed = delay === undefined ? "UTC_TIMESTAMP()" : "NULL";
        const updates = keys.map((key) => `${key} = ?`);
        updates.push("stage = ?", `next_run_at = ${nextRun}`, `completed_at = ${completed}`, "updated_at = UTC_TIMESTAMP()", "lease_token = ''", "lease_until = NULL");
        await db.execute(
            `UPDATE generation_tasks SET ${updates.join(", ")} WHERE id = ? AND lease_token = ?`,
            [...values, stage, ...(delay === undefined ? [] : [delay]), row.id, row.lease_token],
        );
    }

    function submissionUnknown(row: TaskRow, draft = row.text_draft ?? "") {
        const message = row.mode === MODE.video
            ? "方舟提交结果待确认。请在方舟控制台查找原任务，确认任务 ID 后关联。"
            : draft ? "方舟文本流中断，已保留收到的草稿。请先在方舟控制台核实本次生成结果。"
                : "方舟提交结果待确认。请先在方舟控制台核实本次生成结果。";
        return settle(row, STAGE.submission_unknown, { error_code: "submission_uncertain", error_message: message, text_draft: draft || null });
    }

    async function submit(row: TaskRow) {
        let prepared;
        const input = taskInput(row);
        try {
            if (input.mode !== "text") await requireArkStorage(row.user_id, settings);
            await validateReferenceOwnership(pool, row.user_id, input);
            prepared = await prepareArkTask(input, row.user_id, settings);
            if (prepared.base_url !== row.provider_base_url) throw new HttpError(409, "任务对应的方舟地址已变更，请恢复连接地址");
        } catch (error) {
            await settle(row, STAGE.failed, { error_code: "provider_request_invalid", error_message: safeError(error, "生成参数校验失败") });
            return;
        }
        // 在方舟调用前持久化防重标记。此后的进程退出、网络失败或回执丢失，只能恢复查询。
        const submitted = submissionParameters(prepared.body);
        const draftTaskId = input.parameters?.draft_task_id;
        if (typeof draftTaskId === "string") submitted.draft_task_id = draftTaskId;
        const [started] = await pool.execute<ResultSetHeader>(
            `UPDATE generation_tasks SET stage = ?, started_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(), submitted_parameters = ?,
             provider_model_family = ?, lease_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
             WHERE id = ? AND lease_token = ? AND stage = ? AND lease_until >= UTC_TIMESTAMP()`,
            [STAGE.submitting, JSON.stringify(submitted), prepared.model_family ?? "", LEASE_SECONDS, row.id, row.lease_token, STAGE.queued],
        );
        if (!started.affectedRows) return;
        let textDraft = "";
        let lastDraftWriteAt = 0;
        const onTextDraft = async (text: string) => {
            textDraft = text;
            const now = Date.now();
            if (now - lastDraftWriteAt < TEXT_DRAFT_WRITE_INTERVAL_MS) return;
            lastDraftWriteAt = now;
            const saved = await pool.execute<ResultSetHeader>(
                `UPDATE generation_tasks SET text_draft = ?, updated_at = UTC_TIMESTAMP()
                 WHERE id = ? AND stage = ? AND lease_token = ? AND lease_until >= UTC_TIMESTAMP()`,
                [text, row.id, STAGE.submitting, row.lease_token],
            ).catch(error => {
                logWorkerFailure(error);
                return undefined;
            });
            if (saved && !saved[0].affectedRows) throw new Error("方舟文本流任务的执行租约已经变更");
        };
        let receipt;
        try {
            receipt = await submitArkTask(prepared, input.mode === "text" ? onTextDraft : undefined);
        } catch (error) {
            if (!(error instanceof ArkRejection) || textDraft) {
                await submissionUnknown(row, textDraft);
                return;
            }
            await settle(row, STAGE.failed, { error_code: error.error_code?.slice(0, 127) || "provider_request_rejected", error_message: safeError(error, "方舟拒绝了生成请求") });
            return;
        }
        if (receipt.result) {
            await settle(row, STAGE.materializing, { generated_output: JSON.stringify(receipt.result), text_draft: textDraft ? receipt.result.text ?? textDraft : null }, 0);
            return;
        }
        const providerId = receipt.provider_request_id;
        if (!providerId || !PROVIDER_TASK_ID.test(providerId)) {
            await submissionUnknown(row);
            return;
        }
        try {
            await taskTransaction(pool, async (connection) => {
                await lockAccount(connection, row.user_id);
                await validateProviderId(connection, row, providerId);
                await settle(row, STAGE.provider_queued, { provider_request_id: providerId }, POLL_SECONDS, connection);
            });
        } catch (error) {
            if (!(error instanceof HttpError)) throw error;
            await submissionUnknown(row);
        }
    }

    async function observe(row: TaskRow) {
        const cleared = { error_code: "", error_message: null };
        let cancelState = row.cancel_state;
        if (cancelState === CANCEL_STATE.requested) {
            try {
                await cancelArkTask(row.user_id, row.channel_id, row.provider_request_id, settings, row.provider_base_url);
                await settle(row, STAGE.cancelled, { ...cleared, cancel_state: CANCEL_STATE.confirmed });
                return;
            } catch {
                cancelState = CANCEL_STATE.uncertain;
            }
        }
        let observed;
        try {
            observed = await queryArkTask(row.user_id, row.channel_id, row.provider_request_id, settings, row.provider_base_url);
        } catch (error) {
            const fields = { cancel_state: cancelState, error_code: "provider_query_failed", error_message: safeError(error, "方舟任务查询暂时失败，后台会继续尝试") };
            if (queryError(error)) await settle(row, STAGE.query_failed, fields);
            else await settle(row, row.stage, fields, 15);
            return;
        }
        if (observed.status === "failed") {
            await settle(row, STAGE.failed, { cancel_state: cancelState,
                error_code: observed.error_code?.slice(0, 127) || "provider_generation_failed",
                error_message: observed.error?.slice(0, 2000) || "方舟任务失败" });
            return;
        }
        if (observed.status === "cancelled") {
            await settle(row, STAGE.cancelled, { ...cleared, cancel_state: CANCEL_STATE.confirmed });
            return;
        }
        if (observed.status === "succeeded") {
            if (!observed.result) {
                await settle(row, STAGE.query_failed, { cancel_state: cancelState, error_code: "provider_result_missing", error_message: "方舟未返回可保存的生成结果" });
                return;
            }
            await settle(row, STAGE.materializing, { ...cleared, cancel_state: cancelState, generated_output: JSON.stringify(observed.result) }, 0);
            return;
        }
        await settle(row, observed.status === "queued" ? STAGE.provider_queued : STAGE.provider_running, { ...cleared, cancel_state: cancelState }, POLL_SECONDS);
    }

    async function materialize(row: TaskRow) {
        if (!row.generated_output) {
            await settle(row, STAGE.materialization_failed, { error_code: "provider_result_missing", error_message: "没有找到可保存的生成结果" });
            return;
        }
        let result;
        try {
            result = await persistArkOutput(row.user_id, row.id, row.generated_output, settings, files);
        } catch (error) {
            await settle(row, STAGE.materialization_failed, {
                error_code: "result_storage_failed",
                error_message: safeError(error, "生成已完成，保存结果失败。检查存储配置后可继续取回。"),
            });
            return;
        }
        await settle(row, STAGE.succeeded, { result_json: JSON.stringify(result), generated_output: null, text_draft: null, error_code: "", error_message: null });
    }

    async function processTask(row: TaskRow) {
        const heartbeat = setInterval(() => {
            void pool.execute(
                `UPDATE generation_tasks SET lease_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
                 WHERE id = ? AND lease_token = ? AND lease_until >= UTC_TIMESTAMP()`,
                [LEASE_SECONDS, row.id, row.lease_token],
            ).catch(reportWorkerError);
        }, 20_000);
        try {
            if (row.stage === STAGE.queued) await submit(row);
            if (row.stage === STAGE.submitting) await submissionUnknown(row);
            if (row.stage === STAGE.provider_queued || row.stage === STAGE.provider_running) await observe(row);
            if (row.stage === STAGE.materializing) await materialize(row);
        } finally {
            clearInterval(heartbeat);
        }
    }

    let running = 0;
    let lastErrorAt = 0;
    let started = false;
    let claiming = false;
    function logWorkerFailure(error: unknown) {
        if (Date.now() - lastErrorAt < 30_000) return;
        lastErrorAt = Date.now();
        reportWorkerError(error);
    }

    async function dispatch() {
        if (claiming) return;
        claiming = true;
        try {
            while (running < 3) {
                const row = await claim();
                if (!row) return;
                running += 1;
                void processTask(row).catch(logWorkerFailure).finally(() => { running -= 1; });
            }
        } catch (error) {
            logWorkerFailure(error);
        } finally {
            claiming = false;
        }
    }

    function start() {
        if (started) return;
        started = true;
        setInterval(() => { void dispatch(); }, 1000);
    }

    return {
        start,
        list,
        byOperation,
        async get(userId: number, taskId: string) {
            const row = await getTask(pool, userId, identifier(taskId, "生成任务 ID", TASK_ID));
            const previews = await readTaskPreviews(pool, userId, [row]);
            return taskDto(row, previews.get(row.id));
        },
        create: (userId: number, body: unknown) => enqueue(userId, newTask(body)),
        async action(userId: number, rawTaskId: string, action: string, body: unknown) {
            const taskId = identifier(rawTaskId, "生成任务 ID", TASK_ID);
            if (action === "cancel") return cancel(userId, taskId);
            if (action === "restore") return restore(userId, taskId);
            if (action === "retry" || action === "promote") return retryOrPromote(userId, taskId, body, action === "promote");
            if (action === "associate") return associate(userId, taskId, body);
            throw new HttpError(404, "任务操作不存在");
        },
        remove: (userId: number, taskId: string) => remove(userId, identifier(taskId, "生成任务 ID", TASK_ID)),
    };
}
