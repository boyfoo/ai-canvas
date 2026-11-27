import type { GenerationOperationDefinition, ProviderParameterContext } from "@/lib/generation-parameter-types";
import { arkVideoModelConfigFor } from "./ark-video-capabilities";

/** API 中编辑和延长是全模态参考的子任务，不是额外的 /edit 或 /extend 接口。
 * inpaint 是画布既有的编辑操作标识；在方舟中映射通用视频编辑，并不要求遮罩。
 */
export function arkVideoOperations(context: ProviderParameterContext): GenerationOperationDefinition[] {
    const config = arkVideoModelConfigFor(context.profile.model, context.profile.provider_model_family);
    if (!config) return [];
    const { video, reference_mode, frame_count } = config;
    const textOnly = reference_mode === "none";
    const useTaskType = video.taskTypeConstraints;
    const refs = context.references;
    const images = refs?.imageCount || 0;
    const videos = refs?.videoCount || 0;
    const audios = refs?.audioCount || 0;
    const total = images + videos + audios;
    const modes: Record<string, Omit<GenerationOperationDefinition, "value" | "label" | "help">> = {
        reference_to_video: {
            referenceMode: reference_mode,
            inputIssue: refs && textOnly && total ? "当前模型的参考生成仅支持文字，使用图片请选择首帧或首尾帧模式" : refs && !textOnly && !video.audioOnlyInput && audios && !images && !videos ? "参考音频需搭配图片或视频" : undefined,
            // 文生只传 text 内容；有全模态素材时才引导参考子任务，不改变用户选择的模式。
            ...(useTaskType && total > 0 ? { requestOptions: { omni_reference_task_type: "reference" } } : {}),
        },
        image_to_video: {
            referenceMode: "frames",
            frameCount: frame_count,
            inputIssue: refs && (!images || images > frame_count || videos || audios) ? `需要 1${frame_count > 1 ? "–2" : ""} 张图片，且不能混用视频或音频` : undefined,
            ...(useTaskType ? { forces: { size: "adaptive" } } : {}),
        },
        inpaint: {
            referenceMode: "all",
            promptPrefix: "请编辑参考视频，按照以下要求修改画面或声音：",
            inputIssue: refs && !videos ? "请添加要修改的视频" : undefined,
            ...(useTaskType ? { requestOptions: { omni_reference_task_type: "edit" }, forces: { size: "adaptive", videoSeconds: "-1" } } : {}),
        },
        extend: {
            referenceMode: "all",
            promptPrefix: "请延长参考视频，按照以下要求生成延长部分：",
            inputIssue: refs && !videos ? "请添加要延长的视频" : undefined,
            ...(useTaskType ? { requestOptions: { omni_reference_task_type: "extend" }, forces: { size: "adaptive" } } : {}),
        },
        omni_auto: {
            referenceMode: "all",
            requestOptions: { omni_reference_task_type: "auto" },
            // 子任务由服务端判断，不在前端猜测。有视频时覆盖编辑的最严格参数要求，避免判为编辑后因比例或时长异步失败。
            ...(videos > 0 ? { forces: { size: "adaptive", videoSeconds: "-1" } } : {}),
        },
    };
    return config.operations.map(({ value, label, help }) => {
        if (!Object.hasOwn(modes, value)) throw new Error(`模型 ${config.id} 声明了未知的方舟视频模式：${value}`);
        return { value, label, help, ...modes[value] };
    });
}
