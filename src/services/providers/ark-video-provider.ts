import { arkVideoModelDefinition, ARK_VIDEO_PROTOCOL } from "@/lib/ark-video-models";
import { generationParameterInput, providerRequestParameters, videoGenerationSettings } from "@/lib/generation-parameters";
import { resolveVideoRatioValue, videoResolutionRequest } from "@/lib/model-capabilities";
import { resolveVideoOperation, providerVideoOperations } from "@/lib/generation-operations";
import { resolveReferenceMediaDuration } from "@/lib/reference-media-metadata";
import { normalizeSeedanceRatio, normalizeSeedanceResolution } from "@/lib/seedance-video";
import { createChannelTransport } from "@/services/api/channel-transport";
import { ownedResourceIdFromMediaRef, resourceStorageKey } from "@/services/api/resources";
import { assertVideoCapability } from "@/services/api/video-validation";
import { readGenerationReferenceBlob } from "@/services/generation-reference-source";
import { getActiveStorageProvider, storageProviderURL, storeProviderFile, type StorageProvider } from "@/services/storage-provider";
import { buildApiUrl, modelOptionName, resolveModelChannel, type ModelChannel } from "@/stores/use-config-store";
import type { BackendGenerationTaskOptions } from "@/services/api/generation-task";
import type { ReferenceImage } from "@/types/image";
import type { GenerationOperationDefinition } from "@/lib/generation-parameter-types";
import { resolveVideoFrameIds } from "@/lib/video-frame-selection";

export type VideoProviderObservation = {
    id: string;
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    error?: string;
    error_code?: string;
    video_url?: string;
    last_frame_url?: string;
    mime_type: string;
    duration_ms?: number;
};

function sourceUrl(value: string) {
    if (/^asset:\/\/[A-Za-z0-9_-]+$/.test(value)) return value;
    try {
        const url = new URL(value);
        if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(url.hostname)) return url.href;
    } catch { /* 浏览器本地素材走 Blob 读取。 */ }
    return "";
}

async function dataUrl(blob: Blob, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new DOMException("已停止等待", "AbortError");
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        const abort = () => reader.abort();
        const clean = () => signal?.removeEventListener("abort", abort);
        reader.onload = () => { clean(); resolve(String(reader.result)); };
        reader.onerror = () => { clean(); reject(new Error("读取参考素材失败")); };
        reader.onabort = () => { clean(); reject(new DOMException("已停止等待", "AbortError")); };
        signal?.addEventListener("abort", abort, { once: true });
        reader.readAsDataURL(blob);
    });
}

async function referenceSource(media: { name: string; url?: string; dataUrl?: string; storageKey?: string; arkAssetId?: string }, kind: "image" | "video" | "audio", maxBytes: number, provider: StorageProvider | null, signal?: AbortSignal) {
    if (kind === "image" && media.arkAssetId) {
        if (!/^[A-Za-z0-9_-]+$/.test(media.arkAssetId)) throw new Error(`方舟素材 ID 无效：${media.name}`);
        return `asset://${media.arkAssetId}`;
    }
    const storedURL = storageProviderURL(media.storageKey);
    if (storedURL) return storedURL;
    const source = media.url || media.dataUrl || "";
    const resourceId = ownedResourceIdFromMediaRef(media.storageKey, source);
    const remote = resourceId ? "" : sourceUrl(source);
    if (remote) return remote;
    if (!provider && kind === "video") throw new Error(`参考视频「${media.name}」需要公网地址。请在「存储设置」启用存储提供者，或导入公网视频链接。`);
    const blob = await readGenerationReferenceBlob(media, kind, signal);
    if (maxBytes > 0 && blob.size > maxBytes) throw new Error(`参考素材「${media.name}」超过当前模型的文件大小限制`);
    if (provider) {
        const key = media.storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined);
        return (await storeProviderFile(blob, { kind, provider, key, filename: media.name, signal })).url;
    }
    return dataUrl(blob, signal);
}

/** 首尾帧按节点显式选择排序；参考模式保留素材顺序，不能把参考图误发成首帧。 */
function arkImageInputs(images: ReferenceImage[], mode: GenerationOperationDefinition | undefined, metadata: BackendGenerationTaskOptions["metadata"]) {
    if (mode?.referenceMode !== "frames") return images.map(image => ({ image, role: "reference_image" }));
    const selected = (value: unknown, label: string) => {
        if (!value) return undefined;
        const image = images.find(item => item.id === value);
        if (!image) throw new Error(`所选${label}图片不可用，请重新选择`);
        return image;
    };
    const frames = resolveVideoFrameIds(images.map(image => image.id), metadata, mode.frameCount === 2);
    const first = selected(frames.first, "首帧");
    if (!first) throw new Error("首帧模式需要首帧图片；只指定尾帧时，请补充首帧或取消尾帧指定");
    const tail = selected(frames.last, "尾帧");
    return [{ image: first, role: "first_frame" }, ...(tail ? [{ image: tail, role: "last_frame" }] : [])];
}

export async function prepareArkVideo(options: BackendGenerationTaskOptions): Promise<Record<string, unknown>> {
    if (options.mode !== "video") throw new Error("火山方舟(视频版)仅支持视频生成");
    const { config, signal } = options;
    const provider = getActiveStorageProvider();
    const channel = resolveModelChannel(config, config.model);
    if (!channel.apiKey.trim()) throw new Error("请填写方舟 API Key");
    const model = modelOptionName(config.model);
    const profile = channel.modelProfiles?.find(item => item.model === model);
    if (profile?.protocol !== ARK_VIDEO_PROTOCOL) throw new Error("请为视频模型配置对应的模型系列及方舟视频协议");
    const definition = arkVideoModelDefinition(model, profile.provider_model_family);
    const images = options.referenceImages || [];
    const videos = await Promise.all((options.referenceVideos || []).map(resolveReferenceMediaDuration));
    const audios = await Promise.all((options.referenceAudios || []).map(resolveReferenceMediaDuration));
    const operation = resolveVideoOperation({ textCount: 0, imageCount: images.length, videoCount: videos.length, audioCount: audios.length, characterCount: 0 }, options.metadata?.videoEditOperation as string | undefined, config);
    const defaults = config.providerOptions?.[ARK_VIDEO_PROTOCOL] ?? profile.defaultOptions ?? {};
    const supplied = (options.metadata?.providerOptions as Record<string, Record<string, unknown>> | undefined)?.[ARK_VIDEO_PROTOCOL] || {};
    const requested = { ...defaults, ...supplied };
    const draftTaskId = supplied.draft_task_id;
    delete requested.draft_task_id;
    const parameterInput = generationParameterInput(config, profile, { operation: draftTaskId ? "draft_promotion" : operation, references: { imageCount: images.length, videoCount: videos.length, audioCount: audios.length, videoDurationsMs: videos.map(video => video.durationMs || 0) } });
    const extra = providerRequestParameters(channel, profile, requested, parameterInput);
    const { config: effectiveConfig, profile: capabilities, parameters } = videoGenerationSettings({ ...config, providerOptions: { [ARK_VIDEO_PROTOCOL]: extra } }, parameterInput);
    if (draftTaskId) {
        const resolution = definition.draft_promotion_resolution;
        if (!resolution || !/^cgt-[A-Za-z0-9_-]+$/.test(String(draftTaskId))) throw new Error("请使用支持样片转正式的模型和有效的样片任务 ID");
        const original = await createChannelTransport(channel, "video").get<{ model?: string; draft?: boolean; status?: string }>(buildApiUrl(channel.baseUrl, `/contents/generations/tasks/${encodeURIComponent(String(draftTaskId))}`), { signal, timeout_ms: 20_000, validate_payload: false });
        if (!original.draft || original.status !== "succeeded" || original.model !== model) throw new Error("请使用同一个模型下已成功完成的样片任务");
        return { model, content: [{ type: "draft_task", draft_task: { id: String(draftTaskId) } }], resolution, watermark: config.videoWatermark === "true", ...extra };
    }
    if (!capabilities.operations.includes(operation)) throw new Error("当前模型不支持所选视频生成方式");
    const mode = providerVideoOperations(config)?.find(item => item.value === operation);
    const imageInputs = arkImageInputs(images, mode, options.metadata);
    assertVideoCapability(capabilities, images, videos, audios, effectiveConfig.videoSeconds, { operation });
    const { maxImageBytes, maxVideoBytes, maxAudioBytes } = capabilities.references;
    const resolution = videoResolutionRequest(capabilities, normalizeSeedanceResolution(effectiveConfig.vquality));
    if (!resolution) throw new Error("当前模型不支持所选视频分辨率");
    const content: Record<string, unknown>[] = [];
    const prompt = [mode?.promptPrefix, options.prompt.trim()].filter(Boolean).join("\n");
    if (prompt) content.push({ type: "text", text: prompt });
    const imageSources = new Map<ReferenceImage, string>();
    for (const { image, role } of imageInputs) {
        const url = imageSources.get(image) ?? await referenceSource(image, "image", maxImageBytes, provider, signal);
        imageSources.set(image, url);
        content.push({ type: "image_url", image_url: { url }, role });
    }
    for (const video of videos) content.push({ type: "video_url", video_url: { url: await referenceSource(video, "video", maxVideoBytes, provider, signal) }, role: "reference_video" });
    for (const audio of audios) content.push({ type: "audio_url", audio_url: { url: await referenceSource(audio, "audio", maxAudioBytes, provider, signal) }, role: "reference_audio" });
    if (!content.length) throw new Error("请填写提示词或添加参考素材");
    const ratio = resolveVideoRatioValue(capabilities, normalizeSeedanceRatio(effectiveConfig.size, capabilities.ratios));
    const body: Record<string, unknown> = { model, content, resolution, ratio, ...extra };
    if (parameters?.common.some(field => field.key === "videoSeconds" && !field.hidden)) body.duration = Number(effectiveConfig.videoSeconds);
    if (capabilities.watermark.supported) body.watermark = effectiveConfig.videoWatermark === "true";
    if (capabilities.generateAudio.supported) body.generate_audio = effectiveConfig.videoGenerateAudio === "true";
    if (new Blob([JSON.stringify(body)]).size > 64 * 1024 * 1024) throw new Error("视频请求超过 64 MiB，请减少参考素材");
    return body;
}

export const arkVideoProvider = {
    prepare: prepareArkVideo,
    async submit(channel: ModelChannel, body: Record<string, unknown>, signal?: AbortSignal) {
        const task = await createChannelTransport(channel, "video").postJson<{ id?: string }>(buildApiUrl(channel.baseUrl, "/contents/generations/tasks"), body, { signal, timeout_ms: 45_000 });
        if (!task.id) throw new Error("方舟未返回任务 ID，请先在方舟控制台确认提交结果，勿重复生成");
        return task.id;
    },
    async query(channel: ModelChannel, id: string, signal?: AbortSignal): Promise<VideoProviderObservation> {
        const task = await createChannelTransport(channel, "video").get<{ id: string; status: string; error?: { code?: string; message?: string }; content?: { video_url?: string; last_frame_url?: string }; output_format?: "mp4" | "mov"; duration?: number }>(buildApiUrl(channel.baseUrl, `/contents/generations/tasks/${encodeURIComponent(id)}`), { signal, timeout_ms: 20_000, validate_payload: false });
        if (task.id !== id) throw new Error("方舟返回的任务 ID 与查询任务不一致");
        const status = task.status === "expired" ? "failed" : task.status;
        if (!["queued", "running", "succeeded", "failed", "cancelled"].includes(status)) throw new Error(`未知方舟任务状态：${task.status}`);
        // 使用查询结果中的实际容器格式；不支持 output_format 的旧型号固定输出 MP4。
        return { id: task.id, status: status as VideoProviderObservation["status"], video_url: task.content?.video_url, last_frame_url: task.content?.last_frame_url, mime_type: task.output_format === "mov" ? "video/quicktime" : "video/mp4", duration_ms: task.duration ? task.duration * 1000 : undefined, error: task.error?.message || (task.status === "expired" ? "方舟任务已过期" : undefined), error_code: task.error?.code };
    },
    cancel(channel: ModelChannel, id: string) {
        return createChannelTransport(channel, "video").delete(buildApiUrl(channel.baseUrl, `/contents/generations/tasks/${encodeURIComponent(id)}`), { timeout_ms: 20_000 });
    },
};

export function browserVideoProvider(provider_id?: string) {
    return provider_id === "ark-video" ? arkVideoProvider : undefined;
}
