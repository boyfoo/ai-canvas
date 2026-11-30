import type { ModelCapabilityConfig, VideoCapabilityConfig } from "@/lib/model-capabilities";
import type { GenerationParameterField } from "@/lib/generation-parameter-types";
import type { VideoModelConfig } from "@/lib/video-model-config";
import seedance10 from "@/contracts/models/ark/doubao-seedance-1-0-pro-250528/config.json";
import seedance10Fast from "@/contracts/models/ark/doubao-seedance-1-0-pro-fast-251015/config.json";
import seedance20 from "@/contracts/models/ark/doubao-seedance-2-0-260128/config.json";
import seedance20Fast from "@/contracts/models/ark/doubao-seedance-2-0-fast-260128/config.json";
import seedance20Mini from "@/contracts/models/ark/doubao-seedance-2-0-mini-260615/config.json";
import seedance25 from "@/contracts/models/ark/doubao-seedance-2-5-260628/config.json";
import seedance25Flash from "@/contracts/models/ark/doubao-seedance-2-5-flash-261115/config.json";

export const ARK_VIDEO_PROTOCOL = "volcengine-ark-video";

export const ARK_PLAN_VIDEO_FAMILIES: Readonly<Record<string, string>> = {
    "doubao-seedance-2.5": "seedance25",
    "doubao-seedance-2.5-flash": "seedance25flash",
    "doubao-seedance-2.0": "seedance20",
    "doubao-seedance-2.0-fast": "seedance20fast",
    "doubao-seedance-2.0-mini": "seedance20mini",
};

export function arkPlanVideoFamily(model: string) {
    const id = model.trim().toLowerCase();
    return Object.hasOwn(ARK_PLAN_VIDEO_FAMILIES, id) ? ARK_PLAN_VIDEO_FAMILIES[id] : undefined;
}

export type ArkVideoParameterConfig = Omit<GenerationParameterField, "read" | "write" | "validate" | "summary"> & {
    operations?: string[];
    adapter?: "web_search" | "http_callback" | "safety_identifier" | "frames";
};

export type ArkVideoReferenceFormats = {
    imageFormats?: string[];
    videoFormats?: string[];
    audioFormats?: string[];
};

export type ArkVideoModelConfig = VideoModelConfig & {
    family: string;
    name: string;
    order: number;
    video: Omit<VideoCapabilityConfig, "operations" | "operationReferences" | "references"> & {
        references: VideoCapabilityConfig["references"] & ArkVideoReferenceFormats;
    };
    reference_mode: "none" | "all";
    frame_count: 1 | 2;
    parameters: ArkVideoParameterConfig[];
    edit_reference_duration?: { min: number; max: number };
    draft_promotion_parameters?: string[];
    draft_promotion_resolution?: string;
};

// Bun 与 Vite 都直接读取相同的型号参数文件。
export const ARK_VIDEO_MODELS = ([seedance25Flash, seedance25, seedance20, seedance20Fast, seedance20Mini, seedance10, seedance10Fast] as ArkVideoModelConfig[])
    .sort((left, right) => left.order - right.order)
    .map((config) => ({ ...config, id: config.model }));

const families = new Set<string>();
for (const config of ARK_VIDEO_MODELS) {
    if (!config.family?.trim() || families.has(config.family)) throw new Error(`方舟视频模型的系列标识为空或重复：${config.id}`);
    if (!Array.isArray(config.operations) || config.operations.some((operation) =>
        typeof operation?.value !== "string" || !operation.value.trim() ||
        typeof operation.label !== "string" || !operation.label.trim() ||
        typeof operation.help !== "string" || !operation.help.trim()
    )) {
        throw new Error(`方舟视频模型的模式配置须填写标识、名称和说明：${config.id}`);
    }
    const operationValues = config.operations.map(({ value }) => value);
    if (!operationValues.includes(config.video?.defaultOperation) || new Set(operationValues).size !== operationValues.length) {
        throw new Error(`方舟视频模型的默认模式无效或模式重复：${config.id}`);
    }
    if (config.draft_promotion_resolution && (!config.parameters.some(({ key }) => key === "draft") || !config.video.resolutions.includes(config.draft_promotion_resolution))) {
        throw new Error(`方舟视频模型的样片配置无效：${config.id}`);
    }
    families.add(config.family);
}

/** 预置 ID 直接匹配型号。自定义接入点使用明确选择的型号配置。 */
export function arkVideoModelConfigFor(model: string, family?: string) {
    return ARK_VIDEO_MODELS.find((item) => item.id === model)
        ?? ARK_VIDEO_MODELS.find((item) => item.family === family);
}

export function arkVideoModelDefinition(model: string, family?: string) {
    const definition = arkVideoModelConfigFor(model, family);
    if (!definition) throw new Error("自定义模型或 Endpoint ID 请选择对应的 Seedance 模型系列");
    if (definition.id === model && family && family !== definition.family) throw new Error(`${definition.name} 是预置型号，模型系列固定，不能改为其他系列`);
    return definition;
}

/** 方舟原生视频能力由型号合同维护。 */
export function arkVideoCapability(model: string, family?: string): VideoCapabilityConfig & { references: ArkVideoReferenceFormats } {
    const definition = arkVideoModelDefinition(model, family);
    return {
        ...structuredClone(definition.video),
        operations: definition.operations.map(({ value }) => value),
        operationReferences: {
            reference_to_video: { minImages: 0, ...(definition.reference_mode === "none" ? { maxImages: 0, maxVideos: 0, maxAudios: 0 } : {}) },
            image_to_video: { minImages: 1, maxImages: definition.frame_count, maxVideos: 0, maxAudios: 0 },
        },
    };
}

export function applyArkVideoCapabilities(capabilities: ModelCapabilityConfig, model: string, family?: string): ModelCapabilityConfig {
    capabilities.video = arkVideoCapability(model, family);
    return capabilities;
}

export function arkVideoReferenceCapabilities(base: VideoCapabilityConfig["references"], is25: boolean): VideoCapabilityConfig["references"] {
    return {
        ...base,
        maxImages: is25 ? 30 : 9,
        maxVideos: is25 ? 10 : 3,
        maxVideoBytes: 200 * 1024 * 1024,
        maxVideoDurationSeconds: is25 ? 30 : 15,
        minVideoDurationSeconds: 2,
        maxVideoTotalDurationSeconds: is25 ? 30 : 15,
        maxAudios: is25 ? 10 : 3,
        maxAudioBytes: 15 * 1024 * 1024,
        maxAudioDurationSeconds: is25 ? 30 : 15,
        minAudioDurationSeconds: 2,
        maxAudioTotalDurationSeconds: is25 ? 30 : 15,
        maxImageBytes: base.maxImageBytes || 30 * 1024 * 1024,
        minImageWidth: 300,
        maxImageWidth: 6000,
        minImageHeight: 300,
        maxImageHeight: 6000,
        minImageAspect: 0.4,
        maxImageAspect: 2.5,
        minVideoWidth: 300,
        maxVideoWidth: 6000,
        minVideoHeight: 300,
        maxVideoHeight: 6000,
        minVideoAspect: 0.4,
        maxVideoAspect: 2.5,
        minVideoPixels: 407696,
        maxVideoPixels: 8295044,
    };
}
