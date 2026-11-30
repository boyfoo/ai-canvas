import type { ProviderParameterContext } from "@/lib/generation-parameter-types";
import { ARK_PLAN_BASE_URL, officialArkEndpoint } from "@/lib/ark-endpoint";
import { arkPlanVideoFamily, arkVideoModelConfigFor } from "@/lib/providers/ark-video-capabilities";
import { arkTaskRequest, readArkFunctionCalls, record, type ArkFunctionCall, type ArkTaskInput } from "./ark-generation-request.ts";
import { ArkTextStreamError, readArkTextStream } from "./ark-text-stream.ts";
import { HttpError } from "./http-error.ts";

export type { ArkReference, ArkTaskInput } from "./ark-generation-request.ts";
export { persistArkOutput, requireArkStorage, type ArkTaskResult } from "./ark-storage.ts";

const VIDEO_TASKS = "/contents/generations/tasks";
const PAGINATION_LIMIT = 500;
const TASK_ID = /^[A-Za-z0-9_-]{1,191}$/u;

export type ArkSettings = {
    readPrivateConfig(userId: number, setting: "models" | "storage"): Promise<Record<string, unknown> | null>;
};

type ArkConnection = { base_url: string; key: string; settings: Record<string, unknown> };
type ArkImageOutput = { url?: string; data_url?: string; width?: number; height?: number };

export type ArkGeneratedOutput = {
    text?: string;
    reasoning?: string;
    tool_calls?: ArkFunctionCall[];
    images?: ArkImageOutput[];
    video?: { url: string; last_frame_url?: string; mime_type: string; duration_ms?: number };
};

export type ArkTaskObservation = {
    id: string;
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    model?: string;
    draft?: boolean;
    error?: string;
    error_code?: string;
    result?: ArkGeneratedOutput;
};

export class ArkRejection extends HttpError {
    constructor(status: number, message: string, readonly error_code?: string) {
        super(status, message);
    }
}

function normalizeEndpoint(value: unknown) {
    const endpoint = officialArkEndpoint(value);
    if (!endpoint) throw new HttpError(400, "方舟连接仅支持北京区域官方原生或 Agent Plan API 地址");
    return endpoint;
}

async function readConnection(userId: number, channelId: string, settings: ArkSettings, expectedBaseUrl?: string): Promise<ArkConnection> {
    if (!TASK_ID.test(channelId)) throw new HttpError(400, "方舟连接 ID 无效");
    const config = await settings.readPrivateConfig(userId, "models");
    const channels: unknown[] = Array.isArray(config?.channels) ? config.channels : [];
    const matching = channels.map(record).find(item => item.id === channelId && item.provider_id === "ark");
    if (!matching || matching.enabled === false) throw new HttpError(404, "未找到已启用的火山方舟连接");
    const base_url = normalizeEndpoint(matching.baseUrl);
    if (expectedBaseUrl && base_url !== expectedBaseUrl) throw new HttpError(409, "此任务的方舟接口地址已变更，请恢复原连接地址");
    const key = typeof matching.apiKey === "string" ? matching.apiKey.trim() : "";
    if (!key || !/^[\x21-\x7e]{1,512}$/u.test(key)) throw new HttpError(422, "请在连接设置中保存有效的方舟 API Key");
    return { base_url, key, settings: matching };
}

export async function verifyArkChannel(userId: number, channelId: string, settings: ArkSettings) {
    return (await readConnection(userId, channelId, settings)).base_url;
}

export function matchingArkModel(requested: string, observed: string | undefined, expectedFamily?: string) {
    if (requested === observed) return true;
    const canonicalRequested = arkPlanVideoFamily(requested) ?? arkVideoModelConfigFor(requested)?.family ?? expectedFamily;
    const canonicalObserved = observed && (arkPlanVideoFamily(observed) ?? arkVideoModelConfigFor(observed)?.family);
    return Boolean(canonicalRequested && canonicalRequested === canonicalObserved);
}

function modelProfile(connection: ArkConnection, model: string, mode: ArkTaskInput["mode"]): ProviderParameterContext["profile"] {
    const channel = connection.settings;
    if (!TASK_ID.test(model.replace(/\./gu, "-")) || !Array.isArray(channel.models) || !channel.models.includes(model)) {
        throw new HttpError(422, "请在此方舟连接中启用要使用的模型");
    }
    if (!["text", "image", "video"].includes(mode)) throw new HttpError(400, "方舟仅支持文本、图片和视频生成");
    const profiles: unknown[] = Array.isArray(channel.modelProfiles) ? channel.modelProfiles : [];
    const saved = profiles.map(record).find(item => item.model === model);
    const plan = connection.base_url === ARK_PLAN_BASE_URL;
    if (plan && mode === "text") throw new HttpError(422, "当前 Agent Plan 连接用于图片和视频生成");
    const expectedProtocol = mode === "text" ? "chat-completion"
        : plan ? `volcengine-ark-agent-plan-${mode}` : `volcengine-ark-${mode}`;
    if (saved?.capability && saved.capability !== mode || saved?.protocol && saved.protocol !== expectedProtocol) {
        throw new HttpError(422, "模型的能力或协议与当前方舟连接不匹配");
    }
    const presetFamily = arkPlanVideoFamily(model) ?? arkVideoModelConfigFor(model)?.family;
    const family = presetFamily ?? (typeof saved?.provider_model_family === "string" ? saved.provider_model_family : undefined);
    return {
        model, capability: mode, protocol: expectedProtocol as ProviderParameterContext["profile"]["protocol"],
        provider_model_family: family,
        defaultOptions: record(saved?.defaultOptions),
        generationDefaults: record(saved?.generationDefaults) as ProviderParameterContext["profile"]["generationDefaults"],
    };
}

function safeUpstreamMessage(value: unknown, key: string, status: number) {
    if (typeof value !== "string" || !value.trim()) return `方舟请求失败（HTTP ${status}）`;
    return value.replaceAll(key, "[已隐藏凭证]").replace(/https?:\/\/\S+/gu, "[地址]").trim().slice(0, 512);
}

function errorCode(value: unknown) {
    return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,120}$/u.test(value) ? value : undefined;
}

function request(connection: ArkConnection, path: string, method = "GET", body?: Record<string, unknown>, signal?: AbortSignal) {
    const stream = body?.stream === true;
    const timeout = AbortSignal.timeout(stream ? 300_000 : body ? 120_000 : 20_000);
    return fetch(connection.base_url + path, {
        method,
        headers: {
            Authorization: `Bearer ${connection.key}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(stream ? { Accept: "text/event-stream" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
}

async function arkJson(connection: ArkConnection, path: string, method = "GET", body?: Record<string, unknown>, signal?: AbortSignal) {
    const response = await request(connection, path, method, body, signal);
    return readArkJson(connection, response, method);
}

async function readArkJson(connection: ArkConnection, response: Response, method: string) {
    let payload: Record<string, unknown> = {};
    if (response.ok && method === "DELETE") {
        await response.body?.cancel();
        return payload;
    }
    try {
        payload = record(await response.json());
    } catch {
        if (response.ok) throw new HttpError(502, "方舟未返回有效的 JSON 响应");
    }
    if (!response.ok || (typeof payload.id !== "string" && Object.keys(record(payload.error)).length)) {
        const error = record(payload.error);
        const message = safeUpstreamMessage(error.message ?? payload.message, connection.key, response.status);
        const code = errorCode(error.code);
        if (response.ok || [400, 401, 403, 404, 405, 413, 422, 429].includes(response.status)) {
            throw new ArkRejection(response.ok ? 422 : response.status, message, code);
        }
        throw new HttpError(502, message);
    }
    return payload;
}

export type PreparedArkTask = {
    base_url: string;
    model_family?: string;
    body: Record<string, unknown>;
    connection: ArkConnection;
    mode: ArkTaskInput["mode"];
};

export async function prepareArkTask(input: ArkTaskInput, userId: number, settings: ArkSettings) {
    const connection = await readConnection(userId, input.channel_id, settings);
    const profile = modelProfile(connection, input.model, input.mode);
    const draft = record(input.parameters).draft_task_id;
    if (draft !== undefined) {
        if (input.mode !== "video" || typeof draft !== "string" || !TASK_ID.test(draft)) throw new HttpError(400, "原样片任务 ID 无效");
        const original = await observeVideo(connection, draft);
        if (!original.draft || original.status !== "succeeded" ||
            !matchingArkModel(input.model, original.model, profile.provider_model_family)) {
            throw new HttpError(422, "请使用同一模型已成功完成的方舟样片");
        }
    }
    const body = arkTaskRequest(input, profile, typeof draft === "string" ? draft : undefined);
    return { base_url: connection.base_url, model_family: profile.provider_model_family, body, connection, mode: input.mode } satisfies PreparedArkTask;
}

export async function submitArkTask(prepared: PreparedArkTask, onTextDraft?: (text: string) => Promise<void>): Promise<{ provider_request_id?: string; result?: ArkGeneratedOutput }> {
    const { connection, mode, body } = prepared;
    if (mode === "video") {
        const task = await arkJson(connection, VIDEO_TASKS, "POST", body);
        if (typeof task.id !== "string" || !TASK_ID.test(task.id)) {
            throw new HttpError(502, "方舟未返回有效任务 ID，请先在方舟控制台确认提交结果");
        }
        return { provider_request_id: task.id };
    }
    if (mode === "image") {
        const response = await arkJson(connection, "/images/generations", "POST", body);
        const data: unknown[] = Array.isArray(response.data) ? response.data : [];
        const images = data.map(record).flatMap(item => {
            const url = typeof item.url === "string" ? outputUrl(item.url) : undefined;
            const data_url = typeof item.b64_json === "string" && /^[a-zA-Z0-9+/]+=*$/u.test(item.b64_json)
                ? `data:image/${item.output_format === "png" ? "png" : "jpeg"};base64,${item.b64_json}` : undefined;
            if (!url && !data_url) return [];
            const dimensions = typeof item.size === "string" ? /^(\d+)x(\d+)$/u.exec(item.size) : null;
            return [{ url, data_url, ...(dimensions ? { width: Number(dimensions[1]), height: Number(dimensions[2]) } : {}) }];
        });
        if (!images.length) {
            const failure = record(record(data[0]).error);
            if (Object.keys(failure).length) throw new ArkRejection(422, safeUpstreamMessage(failure.message, connection.key, 422), errorCode(failure.code));
            throw new HttpError(502, "方舟未返回可保存的图片结果");
        }
        return { result: { images } };
    }
    const response = await request(connection, "/chat/completions", "POST", body);
    if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        try {
            return { result: await readArkTextStream(response.body, onTextDraft) };
        } catch (error) {
            if (!(error instanceof ArkTextStreamError)) throw error;
            throw new HttpError(502, safeUpstreamMessage(record(error.details).message, connection.key, 502));
        }
    }
    const payload = await readArkJson(connection, response, "POST");
    const first = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
    const message = record(record(first).message);
    const text = typeof message.content === "string" ? message.content : "";
    let toolCalls: ArkFunctionCall[] = [];
    try {
        if (message.tool_calls) toolCalls = readArkFunctionCalls(message.tool_calls);
    } catch {
        throw new ArkRejection(422, "方舟返回的工具调用格式无效");
    }
    if (!text.trim() && !toolCalls.length) throw new ArkRejection(422, "方舟未返回有效的文本结果");
    return { result: { text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}), ...(typeof message.reasoning_content === "string" ? { reasoning: message.reasoning_content } : {}) } };
}

function outputUrl(value: unknown) {
    if (typeof value !== "string" || value.length > 8192) return undefined;
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && !url.hash ? url.href : undefined;
}

async function observeVideo(connection: ArkConnection, id: string): Promise<ArkTaskObservation> {
    if (!TASK_ID.test(id)) throw new HttpError(400, "方舟视频任务 ID 无效");
    const task = await arkJson(connection, `${VIDEO_TASKS}/${encodeURIComponent(id)}`);
    if (task.id !== id) throw new HttpError(502, "方舟响应与查询的任务 ID 不一致");
    const status = task.status === "expired" ? "failed" : task.status;
    if (status !== "queued" && status !== "running" && status !== "failed" && status !== "cancelled" && status !== "succeeded") {
        throw new HttpError(502, "方舟返回了未知的视频任务状态");
    }
    const failure = record(task.error);
    const content = record(task.content);
    const video_url = outputUrl(content.video_url);
    const last_frame_url = outputUrl(content.last_frame_url);
    if (status === "succeeded" && !video_url) throw new HttpError(502, "方舟已完成任务，但未返回可保存的成片地址");
    const mime_type = task.output_format === "mov" ? "video/quicktime" : "video/mp4";
    return {
        id, status,
        model: typeof task.model === "string" ? task.model : undefined,
        draft: typeof task.draft === "boolean" ? task.draft : undefined,
        error: task.status === "expired" ? "方舟视频任务已过期" : failure.message ? safeUpstreamMessage(failure.message, connection.key, 422) : undefined,
        error_code: errorCode(failure.code),
        ...(status === "succeeded" && video_url ? { result: { video: {
            url: video_url, last_frame_url, mime_type,
            duration_ms: typeof task.duration === "number" && task.duration > 0 ? Math.round(task.duration * 1000) : undefined,
        } } } : {}),
    };
}

export async function queryArkTask(userId: number, channelId: string, id: string, settings: ArkSettings, expectedBaseUrl?: string) {
    return observeVideo(await readConnection(userId, channelId, settings, expectedBaseUrl), id);
}

export async function cancelArkTask(userId: number, channelId: string, id: string, settings: ArkSettings, expectedBaseUrl?: string) {
    const connection = await readConnection(userId, channelId, settings, expectedBaseUrl);
    if ((await observeVideo(connection, id)).status !== "queued") throw new HttpError(409, "仅能取消尚在排队的方舟视频任务");
    await arkJson(connection, `${VIDEO_TASKS}/${encodeURIComponent(id)}`, "DELETE");
}

function utcTimestamp(value: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 253_402_300_799) return undefined;
    return new Date(value * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function historyItem(item: Record<string, unknown>, key: string) {
    if (typeof item.id !== "string" || !TASK_ID.test(item.id) || typeof item.model !== "string" || typeof item.status !== "string") {
        throw new HttpError(502, "方舟历史记录缺少有效任务 ID、模型或状态");
    }
    const content = record(item.content);
    const failure = record(item.error);
    const usage = record(item.usage);
    const toolUsage = record(usage.tool_usage);
    const scalarFields = ["duration", "resolution", "ratio", "draft", "execution_expires_after", "frames", "generate_audio", "output_format", "priority", "safety_identifier", "seed", "service_tier"];
    const scalars = Object.fromEntries(scalarFields.filter(field => ["number", "string", "boolean"].includes(typeof item[field])).map(field => [field, item[field]]));
    return {
        id: item.id, model: item.model, status: item.status,
        created_at: utcTimestamp(item.created_at), updated_at: utcTimestamp(item.updated_at),
        content: { video_url: outputUrl(content.video_url), last_frame_url: outputUrl(content.last_frame_url) },
        error: Object.keys(failure).length ? { code: errorCode(failure.code), message: safeUpstreamMessage(failure.message, key, 422) } : undefined,
        ...scalars,
        frames_per_second: typeof item.framespersecond === "number" ? item.framespersecond : undefined,
        tools: Array.isArray(item.tools) ? item.tools.map(record).filter(tool => typeof tool.type === "string").map(tool => ({ type: tool.type })) : undefined,
        usage: Object.keys(usage).length ? { completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens, tool_usage: { web_search: toolUsage.web_search } } : undefined,
    };
}

export async function arkConnectionApi(requestInfo: Request, userId: number, action: string, settings: ArkSettings) {
    const incoming = new URL(requestInfo.url).searchParams;
    const connection = await readConnection(userId, incoming.get("channel_id") || "", settings);
    if (action === "catalog") {
        const response = await arkJson(connection, "/models", "GET", undefined, requestInfo.signal);
        if (!Array.isArray(response.data)) throw new HttpError(502, "方舟未返回有效模型目录");
        return { models: response.data.map(record).filter(model => typeof model.id === "string").map(model => ({
            id: model.id,
            display_name: typeof model.display_name === "string" ? model.display_name : undefined,
            model_type: ["text", "image", "video"].includes(String(model.model_type)) ? model.model_type : undefined,
            supported_endpoint_types: Array.isArray(model.supported_endpoint_types) ? model.supported_endpoint_types.filter(value => typeof value === "string") : undefined,
        })) };
    }
    if (action === "check") {
        const response = await request(connection, `${VIDEO_TASKS}?page_num=1&page_size=1`, "GET", undefined, requestInfo.signal);
        await response.body?.cancel();
        return {
            http_status: response.status,
            content_type: response.headers.get("content-type") || "",
            body_excerpt: response.ok ? "方舟已返回任务查询响应" : `方舟拒绝查询（HTTP ${response.status}）`,
            truncated: false,
        };
    }
    if (action !== "history") throw new HttpError(404, "方舟接口不存在");
    const page = Number(incoming.get("page_num") || "1");
    const size = Number(incoming.get("page_size") || "20");
    if (![page, size].every(value => Number.isInteger(value) && value >= 1 && value <= PAGINATION_LIMIT)) throw new HttpError(400, "方舟历史页码和每页数量必须在 1 至 500 之间");
    const query = new URLSearchParams({ page_num: String(page), page_size: String(size) });
    const status = incoming.get("status");
    const taskId = incoming.get("task_id");
    if (status) {
        if (!["queued", "running", "succeeded", "failed", "cancelled", "expired"].includes(status)) throw new HttpError(400, "无效的方舟任务状态");
        query.set("filter.status", status);
    }
    if (taskId) {
        if (!TASK_ID.test(taskId)) throw new HttpError(400, "无效的方舟任务 ID");
        query.append("filter.task_ids", taskId);
    }
    const response = await arkJson(connection, `${VIDEO_TASKS}?${query}`, "GET", undefined, requestInfo.signal);
    if (!Array.isArray(response.items) || typeof response.total !== "number" || !Number.isSafeInteger(response.total) || response.total < 0) {
        throw new HttpError(502, "方舟未返回有效的历史任务列表");
    }
    return { items: response.items.map(item => historyItem(record(item), connection.key)), total: response.total };
}
