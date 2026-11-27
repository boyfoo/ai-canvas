import type { GenerationParameterField, ProviderGenerationParameters, ProviderParameterContext } from "@/lib/generation-parameter-types";
import { ARK_VIDEO_MODELS, arkVideoModelConfigFor, type ArkVideoParameterConfig } from "./ark-video-capabilities";
import { arkVideoOperations } from "./ark-video-operations";

const parameterAdapters: Record<
    NonNullable<ArkVideoParameterConfig["adapter"]>,
    Pick<GenerationParameterField, "read" | "write" | "validate" | "summary">
> = {
    frames: {
        summary: (value) => `${value} 帧`,
    },
    web_search: {
        read: (value) => Array.isArray(value) && value.length > 0,
        write: (value) => (value === true ? [{ type: "web_search" }] : undefined),
        validate: (value) => (!Array.isArray(value) || !value.length || value.some((tool) => !tool || typeof tool !== "object" || tool.type !== "web_search") ? "视频工具仅支持联网搜索" : undefined),
    },
    http_callback: {
        validate: (value) => {
            try {
                const url = new URL(String(value));
                if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash) return undefined;
            } catch {
                /* 回调需要可访问的绝对地址。 */
            }
            return "回调地址需为不含账号或片段的完整 HTTP(S) 地址";
        },
    },
    safety_identifier: {
        validate: (value) => (!/^[\x21-\x7E]{1,64}$/.test(String(value)) ? "安全标识需为 1–64 位无空格的 ASCII 字符" : undefined),
    },
};

// 这些字段由原生请求组装器或生成模式负责，不能从模型扩展字段覆盖。
const reservedRequestKeys = new Set([
    "model", "content", "resolution", "ratio", "duration", "watermark", "generate_audio", "draft_task_id", "omni_reference_task_type",
]);
const fieldTypes = new Set(["select", "number", "boolean", "text"]);

for (const { id, parameters, operations, draft_promotion_parameters } of ARK_VIDEO_MODELS) {
    const keys = new Set<string>();
    for (const field of parameters) {
        if (!/^[a-z][a-z0-9_]*$/.test(field.key) || reservedRequestKeys.has(field.key) || keys.has(field.key)) {
            throw new Error(`模型 ${id} 的扩展参数键无效、保留或重复：${field.key}`);
        }
        if (!fieldTypes.has(field.type) || !field.label?.trim() || (field.type === "select" && !field.options?.length)) {
            throw new Error(`模型 ${id} 的扩展参数结构无效：${field.key}`);
        }
        if (field.adapter && !Object.hasOwn(parameterAdapters, field.adapter)) {
            throw new Error(`模型 ${id} 的参数 ${field.key} 使用了未知转换规则：${field.adapter}`);
        }
        if (field.operations?.some((operation) => !operations.some(({ value }) => value === operation))) {
            throw new Error(`模型 ${id} 的参数 ${field.key} 声明了不支持的生成模式`);
        }
        keys.add(field.key);
    }
    if (draft_promotion_parameters?.some((key) => !keys.has(key))) throw new Error(`模型 ${id} 的样片转正式参数表包含未声明字段`);
}

function fields(context: ProviderParameterContext): GenerationParameterField[] {
    const { profile, operation } = context;
    const config = arkVideoModelConfigFor(profile.model, profile.provider_model_family);
    if (!config) return [];
    return config.parameters.map(({ adapter, operations, ...field }) => ({
        ...field,
        ...(adapter ? parameterAdapters[adapter] : {}),
        hidden: field.hidden || (operation === "draft_promotion"
            ? !config.draft_promotion_parameters?.includes(field.key)
            : Boolean(operation && operations && !operations.includes(operation))),
    }));
}

export const arkVideoGenerationParameters: ProviderGenerationParameters = {
    operations: arkVideoOperations,
    defaultOperation: ({ profile }) => arkVideoModelConfigFor(profile.model, profile.provider_model_family)?.video.defaultOperation || "",
    fields,
    constrainCommon(common, context) {
        const config = arkVideoModelConfigFor(context.profile.model, context.profile.provider_model_family);
        if (!config) return common;
        const useFrames = context.values.frames !== undefined && fields(context).some((field) => field.key === "frames" && !field.hidden);
        const mode = arkVideoOperations(context).find((item) => item.value === context.operation);
        return common.map((field) => {
            const fixed = mode?.forces?.[field.key];
            if (mode && fixed !== undefined) {
                const automatic = mode.value === "omni_auto";
                let label = fixed;
                if (field.key === "size") label = automatic ? "模型自动适配" : mode.referenceMode === "frames" ? "随首帧图片" : "随原视频";
                if (field.key === "videoSeconds") label = automatic ? "模型自动决定" : "随原视频时长";
                return { ...field, forcedValue: fixed, disabled: `由「${mode.label}」固定`, ...(field.type === "select" ? { options: [{ value: fixed, label }] } : {}), ...(field.key === "videoSeconds" ? { summary: () => label } : {}) };
            }
            if (field.key === "videoSeconds" && useFrames) return { ...field, hidden: true };
            if (field.key === "size" && config.reference_mode === "none" && context.operation === "reference_to_video") {
                return { ...field, options: field.options?.filter((option) => option.value !== "adaptive") };
            }
            return field;
        });
    },
    validate(context) {
        if (context.operation && context.operation !== "draft_promotion" && context.references) {
            const mode = arkVideoOperations(context).find((item) => item.value === context.operation);
            if (!mode) return "当前模型不支持所选视频生成模式，请重新选择";
            if (mode.inputIssue) return mode.inputIssue;
        }
        const { profile, operation, references } = context;
        const limits = arkVideoModelConfigFor(profile.model, profile.provider_model_family)?.edit_reference_duration;
        if (limits && operation === "inpaint" && references?.videoDurationsMs?.some((ms) => ms > 0 && (ms < limits.min * 1000 || ms > limits.max * 1000))) {
            return `视频编辑任务的参考视频时长需为 ${limits.min}–${limits.max} 秒`;
        }
        return undefined;
    },
};
