import { beefAPIVideoContract } from "./beefapi-video-contracts";

export type H3VideoOptions = {
    seed?: number;
    prompt_expansion_mode?: "disabled" | "fast" | "balanced" | "quality";
    enable_safety_checker?: boolean;
    sync_mode?: boolean;
    damage_level?: "light" | "medium" | "heavy";
};

type H3Selection<T> = { default: T; options: Array<{ value: T; label: string }> };

export type H3ModelConfig = {
    duration: { min: number; max: number; step: number; default: number };
    style?: string;
    prompt_expansion_mode?: H3Selection<NonNullable<H3VideoOptions["prompt_expansion_mode"]>>;
    damage_level?: H3Selection<NonNullable<H3VideoOptions["damage_level"]>>;
    prefer_reference_images?: boolean;
    reference_order?: boolean;
    reference_frames?: boolean;
    middle_frame_resolutions?: string[];
    prompt_max_chars?: number;
};

export function h3ModelConfig(model: string): H3ModelConfig | undefined {
    const name = model.split("::").at(-1) || "";
    const contract = beefAPIVideoContract(name);
    return contract?.model === name ? contract.h3 : undefined;
}

export function isH3Style(model: string): boolean {
    return Boolean(h3ModelConfig(model)?.style);
}

export function h3VideoOperation(model: string, input: { imageCount: number; characterCount?: number; videoCount: number; audioCount: number }, stored?: string) {
    const images = input.imageCount + (input.characterCount || 0);
    if (isH3Style(model)) return images ? "image_to_video" : "text_to_video";
    if ((stored === "reference_to_video" && images + input.videoCount + input.audioCount > 0) || input.videoCount > 0 || input.audioCount > 1 || images > 2) return "reference_to_video";
    if (images) return "image_to_video";
    if (input.audioCount) return "audio_to_video";
    return "text_to_video";
}

export function isH3Model(model: string): boolean {
    return Boolean(h3ModelConfig(model));
}

export function h3GenerationControls(model: string, options?: H3VideoOptions): H3VideoOptions {
    const config = h3ModelConfig(model);
    if (!config) throw new Error("未找到当前 H3 模型的参数配置");
    if (config.style) {
        if (options?.seed !== undefined && !Number.isSafeInteger(options.seed)) throw new Error("随机种子须为整数");
        const damage = config.damage_level;
        if (options?.damage_level && !damage?.options.some((option) => option.value === options.damage_level)) throw new Error("所选风格不支持该磁带磨损设置");
        return { ...(options?.seed !== undefined ? { seed: options.seed } : {}), ...(damage ? { damage_level: options?.damage_level || damage.default } : {}) };
    }
    const expansion = config.prompt_expansion_mode;
    const value = { prompt_expansion_mode: expansion?.default, ...options, enable_safety_checker: true, sync_mode: false };
    if (value.seed !== undefined && !Number.isSafeInteger(value.seed)) throw new Error("随机种子须为整数");
    if (value.prompt_expansion_mode === "fast" && !expansion?.options.some((option) => option.value === "fast")) throw new Error("当前模型不支持快速提示词增强，请选择均衡或高质量");
    if (expansion && !expansion.options.some((option) => option.value === value.prompt_expansion_mode)) throw new Error("提示词增强设置无效");
    for (const key of ["enable_safety_checker", "sync_mode"] as const) if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error("H3 开关设置无效");
    delete value.damage_level;
    return value;
}

export function h3Duration(model: string, value: string): string {
    const duration = h3ModelConfig(model)?.duration;
    if (!duration) throw new Error("未找到当前 H3 模型的时长配置");
    const seconds = value.trim() === "" ? duration.default : Number(value);
    const integer = duration.step === 1;
    if (!Number.isFinite(seconds) || seconds < duration.min || seconds > duration.max || (integer && !Number.isInteger(seconds))) {
        throw new Error(integer ? `H3 时长须为 ${duration.min}–${duration.max} 秒整数` : `H3 Max / Turbo 时长须在 ${duration.min}–${duration.max} 秒之间`);
    }
    return String(seconds);
}

export type H3Media = { id: string; type: "image" | "video" | "audio"; url: string };
// Resolve card groups only after character images/voices have been hydrated.
// Explicit prompt mentions may select a subset of the connected nodes.
export function h3ResolvedReferenceOrder(order: string[] | undefined, media: Array<{ id: string; sourceNodeId?: string }>): string[] | undefined {
    if (!order) return undefined;
    const resolved: string[] = [];
    const append = (id: string) => { if (!resolved.includes(id)) resolved.push(id); };
    for (const nodeId of order) {
        for (const item of media) if (item.id === nodeId || item.sourceNodeId === nodeId) append(item.id);
    }
    for (const item of media) append(item.id);
    return resolved;
}
type H3FrameOptions = { videoEditOperation?: string; videoStartFrameNodeId?: string; videoEndFrameNodeId?: string; videoMiddleFrameNodeId?: string; videoMiddleFrameTime?: number; videoReferenceOrder?: string[] };

export function h3ReferenceMode(model: string, input: { imageCount: number; videoCount: number; audioCount: number }, options: H3FrameOptions = {}): boolean {
    const config = h3ModelConfig(model);
    const hasFrame = Boolean(options.videoStartFrameNodeId || options.videoEndFrameNodeId || options.videoMiddleFrameNodeId);
    return !config?.style && (options.videoEditOperation === "reference_to_video" || Boolean(options.videoMiddleFrameNodeId) || input.videoCount > 0 || input.audioCount > 1 || Boolean(config?.prefer_reference_images && input.imageCount > 0 && !hasFrame && options.videoEditOperation !== "image_to_video"));
}

export function h3MediaPayload(model: string, media: H3Media[], options: H3FrameOptions = {}, seconds?: number, resolution = "768p") {
    const config = h3ModelConfig(model);
    if (!config) throw new Error("未找到当前 H3 模型的素材配置");
    const duration = seconds ?? config.duration.default;
    const selected = [options.videoStartFrameNodeId, options.videoEndFrameNodeId, options.videoMiddleFrameNodeId].filter(Boolean);
    const images = media.filter((m) => m.type === "image"),
        videos = media.filter((m) => m.type === "video"),
        audios = media.filter((m) => m.type === "audio");
    const referenceMode = h3ReferenceMode(model, { imageCount: images.length, videoCount: videos.length, audioCount: audios.length }, options);
    if (referenceMode && selected.length && !config.reference_frames) throw new Error("当前 H3 参考模式不能同时指定关键帧");
    if (options.videoMiddleFrameNodeId || options.videoMiddleFrameTime !== undefined) {
        const time = options.videoMiddleFrameTime,
            frame = Math.round((time ?? NaN) * 24);
        if (!options.videoStartFrameNodeId || !options.videoEndFrameNodeId || !options.videoMiddleFrameNodeId || !Number.isFinite(time) || frame <= 0 || frame >= Math.round(duration * 24) - 1 || !config.middle_frame_resolutions?.includes(resolution.toLowerCase()))
            throw new Error("中间帧须同时指定首尾帧和片内时间，并使用 H3 Max 的 480P 或 768P");
    }
    const payload: Record<string, unknown> = {};
    const roles = [options.videoStartFrameNodeId, options.videoEndFrameNodeId, options.videoMiddleFrameNodeId] as const;
    const keys = ["first_frame_url", "last_frame_url", "middle_image_url"] as const;
    roles.forEach((id, index) => {
        if (!id) return;
        const image = images.find((m) => m.id === id);
        if (!image) throw new Error("已选择的关键帧未包含在视频请求中");
        payload[keys[index]!] = image.url;
    });
    if (options.videoMiddleFrameNodeId) payload.middle_frame_time = options.videoMiddleFrameTime;
    if (config.style) {
        if (images.length > 1 || videos.length || audios.length || options.videoEndFrameNodeId || options.videoMiddleFrameNodeId) throw new Error("H3 Styles 支持一张首帧图片");
        if (images[0]) payload.image_url = images[0].url;
        return { payload, referenceMode: false, frameMode: images.length > 0 };
    }
    if (referenceMode) {
        const refs = media.filter((m) => !selected.includes(m.id));
        if ((!refs.length && !selected.length) || refs.length > 12 || refs.filter((m) => m.type === "image").length > 9 || videos.length > 3 || audios.length > 3) throw new Error("H3 最多支持 9 张参考图、3 段视频、3 段音频，参考素材合计不超过 12 个");
        payload.operation = "reference_to_video";
        if (config.reference_order && options.videoReferenceOrder) {
            const ids = options.videoReferenceOrder.filter((id) => !selected.includes(id));
            if (ids.length !== refs.length || new Set(ids).size !== ids.length || refs.some((m) => !ids.includes(m.id))) throw new Error("参考素材顺序与当前连接不一致，请重新排序");
            payload.reference_conditions = ids.map((id) => {
                const m = refs.find((m) => m.id === id)!;
                return { type: m.type, url: m.url };
            });
        } else
            for (const type of ["image", "video", "audio"] as const) {
                const urls = refs.filter((m) => m.type === type).map((m) => m.url);
                if (urls.length) payload[`reference_${type}_urls`] = urls;
            }
    } else {
        if (images.length > 2 || videos.length || audios.length > 1) throw new Error("H3 首尾帧模式支持最多 2 张图片、1 段配音");
        if (selected.length && images.some((m) => !selected.includes(m.id))) throw new Error("首尾帧模式中的图片须指定角色");
        if (!selected.length) images.forEach((m, index) => (payload[index ? "last_frame_url" : "first_frame_url"] = m.url));
        if (audios[0]) {
            if (duration < 2) throw new Error("使用配音时视频须至少 2 秒");
            payload.target_audio_url = audios[0].url;
        }
    }
    return { payload, referenceMode, frameMode: !referenceMode && images.length > 0 };
}
