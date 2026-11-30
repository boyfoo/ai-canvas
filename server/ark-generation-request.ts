import { projectGenerationParameters } from "@/lib/generation-parameter-validation";
import { publicArkMediaUrl } from "@/lib/ark-media-url";
import type { ReasoningEffortConfig } from "@/lib/ark-model-config";
import { assertArkVideoReferenceFormat, type ArkReferenceMediaKind } from "@/lib/ark-video-reference-format";
import type { ProviderParameterContext } from "@/lib/generation-parameter-types";
import { arkVideoCapability, arkVideoModelDefinition } from "@/lib/providers/ark-video-capabilities";
import { arkVideoGenerationParameters } from "@/lib/providers/ark-video-parameters";
import { seedreamModelConfig } from "@/lib/seedream-image";
import { assertVideoCapability } from "@/lib/video-capability-validation";
import { resolveVideoFrameIds } from "@/lib/video-frame-selection";
import { HttpError } from "./http-error.ts";

type ArkMode = "text" | "image" | "video";

export type ArkFunctionCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ArkTextInput = {
    text_messages?: Record<string, unknown>[];
    text_tools?: Record<string, unknown>[];
    text_tool_choice?: string | Record<string, unknown>;
};

export type ArkReference = {
    id?: string;
    url: string;
    name?: string;
    mime_type?: string;
    width?: number;
    height?: number;
    duration_ms?: number;
    bytes?: number;
};

export type ArkTaskInput = ArkTextInput & {
    channel_id: string;
    model: string;
    mode: ArkMode;
    prompt: string;
    parameters?: Record<string, unknown>;
    reference_images?: ArkReference[];
    reference_videos?: ArkReference[];
    reference_audios?: ArkReference[];
    text_history?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
};

export type ArkRequestProfile = ProviderParameterContext["profile"] & {
    reasoningEffort?: ReasoningEffortConfig;
};

export function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function optionalText(value: unknown, key: string, maxLength: number) {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string" || value.length > maxLength) throw new HttpError(400, `${key} 格式无效`);
    return value.trim() || undefined;
}

function optionalNumber(value: unknown, key: string, min: number, max: number, integer = false) {
    if (value === undefined || value === "") return undefined;
    const number = (typeof value === "number" || typeof value === "string" && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value.trim()))
        ? Number(value) : Number.NaN;
    if (!Number.isFinite(number) || number < min || number > max || integer && !Number.isSafeInteger(number)) {
        throw new HttpError(400, `${key} 超出允许范围`);
    }
    return number;
}

function optionalBoolean(value: unknown, key: string) {
    if (value === undefined || value === "") return undefined;
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "false") return value === "true";
    throw new HttpError(400, `${key} 需为开关值`);
}

function validMediaUrl(value: unknown, allowArkAsset: boolean) {
    const url = publicArkMediaUrl(value, allowArkAsset);
    if (!url) throw new HttpError(400, "参考素材需使用可公开读取的 HTTP(S) 地址");
    return url;
}

function readMedia(value: unknown, allowArkAsset: boolean, max: number, format?: { kind: ArkReferenceMediaKind; allowed?: readonly string[] }) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > max) throw new HttpError(400, "参考素材数量超出当前模型限制");
    return value.map((item, index) => {
        const media = record(item);
        const url = validMediaUrl(media.url, allowArkAsset);
        if (format) assertArkVideoReferenceFormat(format.kind, format.allowed, { url, mimeType: optionalText(media.mime_type, "参考素材格式", 256) });
        return {
            id: optionalText(media.id, "素材 ID", 256) || `reference-${index}`,
            name: optionalText(media.name, "素材名称", 256) || "",
            url,
            width: optionalNumber(media.width, "素材宽度", 0, 100_000, true),
            height: optionalNumber(media.height, "素材高度", 0, 100_000, true),
            durationMs: optionalNumber(media.duration_ms, "素材时长", 0, 10_000_000),
            bytes: optionalNumber(media.bytes, "素材大小", 0, Number.MAX_SAFE_INTEGER, true),
        };
    });
}

function selectResolution(resolutions: string[], value: unknown, defaultResolution: string) {
    const requested = (optionalText(value, "视频分辨率", 30) || defaultResolution).toLowerCase();
    const normalized = requested === "low" ? "480p"
        : ["auto", "default", "medium", "high"].includes(requested) ? defaultResolution
        : /^\d+$/u.test(requested) ? `${requested}p` : requested;
    const alternatives = normalized === "2k" ? ["2k", "1440p"]
        : normalized === "4k" ? ["4k", "2160p"]
        : normalized === "1440p" ? ["1440p", "2k"]
        : normalized === "2160p" ? ["2160p", "4k"] : [normalized];
    const selected = resolutions.find(resolution => alternatives.includes(resolution.toLowerCase()));
    if (!selected) throw new HttpError(400, "当前视频型号不支持所选分辨率");
    return selected;
}

/** 首尾帧与全模态参考共用画布中声明的模式以及参数合同。 */
function videoRequest(input: ArkTaskInput, profile: ProviderParameterContext["profile"], draftTaskId?: string) {
    const definition = arkVideoModelDefinition(input.model, profile.provider_model_family);
    const capabilities = arkVideoCapability(input.model, definition.family);
    const settings = record(input.parameters);
    const options = record(settings.options);
    const references = capabilities.references;
    const images = readMedia(input.reference_images, true, references.maxImages, { kind: "image", allowed: references.imageFormats });
    const videos = readMedia(input.reference_videos, true, references.maxVideos, { kind: "video", allowed: references.videoFormats });
    const audios = readMedia(input.reference_audios, true, references.maxAudios, { kind: "audio", allowed: references.audioFormats });
    const operation = draftTaskId ? "draft_promotion" : optionalText(settings.operation, "视频生成模式", 64) || capabilities.defaultOperation;
    const context: ProviderParameterContext = {
        profile: { ...profile, provider_model_family: definition.family },
        operation,
        values: options,
        references: { imageCount: images.length, videoCount: videos.length, audioCount: audios.length, videoDurationsMs: videos.map(video => video.durationMs ?? 0) },
    };
    const extension = projectGenerationParameters(arkVideoGenerationParameters, context);
    const watermark = optionalBoolean(settings.watermark, "视频水印") ?? capabilities.watermark.default;
    if (draftTaskId) {
        if (!definition.draft_promotion_resolution) throw new HttpError(400, "当前型号不支持样片转正式");
        return { model: input.model, content: [{ type: "draft_task", draft_task: { id: draftTaskId } }], resolution: definition.draft_promotion_resolution, watermark, ...extension };
    }
    const mode = arkVideoGenerationParameters.operations?.(context).find(item => item.value === operation);
    if (!mode) throw new HttpError(400, "当前模型不支持所选视频生成模式");
    const forces = Object.assign({}, mode.forces, ...arkVideoGenerationParameters.fields(context)
        .filter(field => !field.hidden && (field.read ? field.read(extension[field.key]) : extension[field.key]) === true)
        .map(field => field.forces));
    const outputDuration = forces.videoSeconds ?? settings.duration;
    const duration = optionalNumber(outputDuration, "视频时长", -1, 300) ?? capabilities.duration.default;
    if ("frames" in extension) capabilities.durationSupported = false;
    assertVideoCapability(capabilities, images, videos, audios, String(duration), { operation });

    const content: Record<string, unknown>[] = [];
    const prompt = [mode.promptPrefix, input.prompt.trim()].filter(Boolean).join("\n");
    if (prompt) content.push({ type: "text", text: prompt });
    if (mode.referenceMode === "frames") {
        const { first, last } = resolveVideoFrameIds(images.map(image => image.id), {
            videoStartFrameNodeId: optionalText(settings.first_frame_id, "首帧 ID", 256),
            videoEndFrameNodeId: optionalText(settings.last_frame_id, "尾帧 ID", 256),
        }, mode.frameCount === 2);
        const firstFrame = images.find(image => image.id === first);
        const lastFrame = images.find(image => image.id === last);
        if (!firstFrame || last && !lastFrame) throw new HttpError(400, "所选首帧或尾帧图片不可用，请重新选择");
        content.push({ type: "image_url", image_url: { url: firstFrame.url }, role: "first_frame" });
        if (lastFrame) content.push({ type: "image_url", image_url: { url: lastFrame.url }, role: "last_frame" });
    } else {
        for (const image of images) content.push({ type: "image_url", image_url: { url: image.url }, role: "reference_image" });
        for (const video of videos) content.push({ type: "video_url", video_url: { url: video.url }, role: "reference_video" });
        for (const audio of audios) content.push({ type: "audio_url", audio_url: { url: audio.url }, role: "reference_audio" });
    }
    if (!content.length) throw new HttpError(400, "请填写提示词或添加参考素材");
    const allowedRatios = definition.reference_mode === "none" && operation === "reference_to_video"
        ? capabilities.ratios.filter(value => value !== "adaptive") : capabilities.ratios;
    const defaultRatio = allowedRatios.includes(capabilities.defaultRatio) ? capabilities.defaultRatio : allowedRatios[0];
    const selectedRatio = forces.size ?? optionalText(settings.ratio, "视频比例", 30);
    const ratio = selectedRatio && selectedRatio !== "auto" && (selectedRatio !== "adaptive" || allowedRatios.includes("adaptive")) ? selectedRatio : defaultRatio;
    if (!allowedRatios.includes(ratio)) throw new HttpError(400, "当前视频型号不支持所选比例");
    const resolution = selectResolution(capabilities.resolutions,
        forces.vquality ?? settings.resolution, capabilities.defaultResolution);
    const body: Record<string, unknown> = { model: input.model, content, resolution, ratio, ...extension };
    if (capabilities.durationSupported !== false) body.duration = duration;
    if (capabilities.watermark.supported) body.watermark = watermark;
    if (capabilities.generateAudio.supported) {
        body.generate_audio = optionalBoolean(settings.generate_audio, "视频声音") ?? capabilities.generateAudio.default;
    }
    return body;
}

function imageRequest(input: ArkTaskInput) {
    const config = seedreamModelConfig(input.model);
    if (!config) throw new HttpError(422, "当前方舟图片模型尚未配置生成能力");
    const settings = record(input.parameters);
    const defaults = config.generation_defaults;
    const images = readMedia(input.reference_images, false, config.references.max_images);
    if (input.reference_videos?.length || input.reference_audios?.length) throw new HttpError(400, "图片生成只支持图片参考素材");
    const prompt = input.prompt.trim();
    const maxPrompt = config.references.prompt_max_chars;
    if (prompt.length > maxPrompt) throw new HttpError(400, `图片提示词最多 ${maxPrompt} 字`);
    if (images.some(image => image.bytes && image.bytes > config.references.max_image_bytes)) {
        throw new HttpError(400, "参考图片大小超出当前型号限制");
    }
    const layers = (settings.seedream_mode ?? defaults.mode) === "layers";
    if (layers && (!config.parameters.supports_layers || images.length !== 1)) throw new HttpError(400, "图层拆分需选择支持拆分的型号并提供一张图片");
    if (!prompt && !layers) throw new HttpError(400, "请填写图片提示词");
    const body: Record<string, unknown> = { model: input.model, prompt, response_format: "url" };
    if (images.length) body.image = images.length === 1 ? images[0].url : images.map(image => image.url);
    const size = (optionalText(settings.size ?? settings.ratio, "图片尺寸", 30) ?? config.size.default).toUpperCase();
    if (size !== "AUTO" || !layers) {
        if (!config.size.values.includes(size)) {
            const dimensions = config.size.allow_custom && /^([1-9]\d{1,4})[X×]([1-9]\d{1,4})$/u.exec(size);
            if (!dimensions) throw new HttpError(400, "当前图片型号不支持所选尺寸");
            const width = Number(dimensions[1]);
            const height = Number(dimensions[2]);
            const { min_pixels = 0, max_pixels = Infinity, min_ratio = 0, max_ratio = Infinity } = config.size;
            if (width * height < min_pixels || width * height > max_pixels || width / height < min_ratio || width / height > max_ratio) {
                throw new HttpError(400, "图片尺寸超出当前型号限制");
            }
        }
        body.size = size.replace(/[X×]/u, "x");
    }
    if (layers) body.layer_decomposition = true;
    if (config.parameters.linked_images_max) {
        const limit = config.parameters.linked_images_max;
        const requested = optionalNumber(settings.seedream_max_images, "关联组图上限", 1, limit, true) ?? Number(defaults.max_images);
        if (requested + images.length > limit) throw new HttpError(400, `参考图和输出图合计最多 ${limit} 张`);
        body.sequential_image_generation = requested > 1 ? "auto" : "disabled";
        if (requested > 1) body.sequential_image_generation_options = { max_images: requested };
    }
    const transparent = optionalBoolean(settings.transparent_background, "图片透明背景");
    const format = transparent ? "png" : optionalText(settings.seedream_output_format, "图片输出格式", 16) ?? defaults.output_format;
    if (config.parameters.output_formats?.some(item => item.value === format)) body.output_format = format;
    if (transparent && !layers && config.transparent_background) {
        if (config.transparent_background_requires_reference && images.length !== 1) throw new HttpError(400, "当前型号需要一张透明 PNG 参考图");
        body.background = "transparent";
    }
    const optimize = optionalText(settings.seedream_optimize, "图片提示词优化", 16) ?? defaults.prompt_optimization;
    if (config.parameters.prompt_optimization_options.some(item => item.value === optimize)) body.optimize_prompt_options = { mode: optimize };
    body.watermark = optionalBoolean(settings.watermark, "图片水印") ?? defaults.watermark === "true";
    return body;
}

function functionName(value: unknown) {
    if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/u.test(value)) throw new HttpError(400, "工具名称无效");
    return value;
}

export function readArkFunctionCalls(value: unknown): ArkFunctionCall[] {
    if (!Array.isArray(value) || value.length > 32) throw new HttpError(400, "工具调用列表无效");
    return value.map(item => {
        const call = record(item);
        const definition = record(call.function);
        if (call.type !== "function" || typeof call.id !== "string" || !/^[a-zA-Z0-9_.:-]{1,191}$/u.test(call.id) ||
            typeof definition.arguments !== "string" || definition.arguments.length > 100_000) throw new HttpError(400, "工具调用格式无效");
        return { id: call.id, type: "function", function: { name: functionName(definition.name), arguments: definition.arguments } };
    });
}

export function readArkTextInput(input: Record<string, unknown>): ArkTextInput {
    if (input.text_messages === undefined && input.text_tools === undefined && input.text_tool_choice === undefined) return {};
    if (!Array.isArray(input.text_messages) || !input.text_messages.length || input.text_messages.length > 100) throw new HttpError(400, "文本消息列表无效");
    const text_messages = input.text_messages.map(item => {
        const message = record(item);
        const { role, content } = message;
        if (role === "assistant" && message.tool_calls !== undefined) return { role, content: null, tool_calls: readArkFunctionCalls(message.tool_calls) };
        if (role === "tool" && typeof content === "string") return { role, content, tool_call_id: optionalText(message.tool_call_id, "工具调用 ID", 191) };
        if (role !== "system" && role !== "user" && role !== "assistant") throw new HttpError(400, "文本消息角色无效");
        if (typeof content === "string" && content.length <= 100_000) return { role, content };
        if (!Array.isArray(content) || content.length > 32) throw new HttpError(400, "文本消息内容无效");
        return { role, content: content.map(raw => {
            const part = record(raw);
            if (part.type === "text" && typeof part.text === "string" && part.text.length <= 100_000) return { type: "text", text: part.text };
            if (role === "user" && part.type === "image_url") return { type: "image_url", image_url: { url: validMediaUrl(record(part.image_url).url, false) } };
            throw new HttpError(400, "文本模型仅支持文字和参考图片");
        }) };
    });
    const { text_tools: tools = [], text_tool_choice: choice } = input;
    if (!Array.isArray(tools) || tools.length > 32) throw new HttpError(400, "工具列表无效");
    const text_tools = tools.map(item => {
        const tool = record(item);
        const definition = record(tool.function);
        if (tool.type !== "function") throw new HttpError(400, "工具类型无效");
        return { type: "function", function: {
            name: functionName(definition.name),
            description: optionalText(definition.description, "工具说明", 5000),
            parameters: record(definition.parameters),
        } };
    });
    let text_tool_choice: ArkTextInput["text_tool_choice"];
    if (text_tools.length) {
        text_tool_choice = choice === "auto" || choice === "required" || choice === undefined ? choice : {
            type: "function", function: { name: functionName(record(record(choice).function).name) },
        };
    }
    return { text_messages, text_tools, text_tool_choice };
}

export function arkTextReasoningEffort(requested: unknown, config?: ReasoningEffortConfig) {
    if (requested === undefined) return config?.default;
    if (!config) throw new HttpError(400, "当前方舟模型未配置思考等级");
    const effort = config.options.find(({ value }) => value === requested)?.value;
    if (effort === undefined) throw new HttpError(400, "当前方舟模型不支持所选思考等级");
    return effort;
}

function textRequest(input: ArkTaskInput, reasoningEffort?: ReasoningEffortConfig) {
    const settings = record(input.parameters);
    const prompt = input.prompt.trim();
    if (!prompt && !input.text_messages?.length) throw new HttpError(400, "请填写文本提示词");
    if (input.reference_videos?.length || input.reference_audios?.length) throw new HttpError(400, "方舟文本任务当前仅支持文本和图片输入");
    const systemPrompt = optionalText(settings.system_prompt, "系统提示词", 100_000);
    const images = readMedia(input.reference_images, false, 16);
    const history = input.text_history ?? [];
    if (!Array.isArray(history) || history.length > 100 || history.some(entry =>
        !entry || !["user", "assistant", "system"].includes(entry.role) ||
        typeof entry.content !== "string" || entry.content.length > 100_000)) throw new HttpError(400, "历史文本格式无效");
    const messages: Array<Record<string, unknown>> = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    if (input.text_messages) {
        messages.push(...input.text_messages);
    } else {
        messages.push(...history.map(({ role, content }) => ({ role, content })));
        messages.push({ role: "user", content: images.length
            ? [{ type: "text", text: prompt }, ...images.map(image => ({ type: "image_url", image_url: { url: image.url } }))]
            : prompt });
    }
    const stream = optionalBoolean(settings.stream, "文本流式输出") ?? false;
    const body: Record<string, unknown> = { model: input.model, messages, stream };
    if (input.text_tools?.length) {
        body.tools = input.text_tools;
        if (input.text_tool_choice) body.tool_choice = input.text_tool_choice;
        body.parallel_tool_calls = false;
    }
    const temperature = optionalNumber(settings.temperature, "文本温度", 0, 2);
    const maxTokens = optionalNumber(settings.max_tokens, "文本 Token 上限", 1, 131_072, true);
    const effort = arkTextReasoningEffort(settings.reasoning_effort, reasoningEffort);
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (effort !== undefined) body.reasoning_effort = effort;
    return body;
}

export function arkTaskRequest(input: ArkTaskInput, profile: ArkRequestProfile, draftTaskId?: string) {
    if (typeof input.prompt !== "string" || input.prompt.length > 200_000) throw new HttpError(400, "提示词格式无效或超出长度限制");
    try {
        if (input.mode === "video") return videoRequest(input, profile, draftTaskId);
        if (input.mode === "image") return imageRequest(input);
        return textRequest(input, profile.reasoningEffort);
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : "生成参数无效");
    }
}
