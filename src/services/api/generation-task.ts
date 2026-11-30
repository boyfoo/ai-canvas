import { providerVideoOperations, resolveVideoOperation } from "@/lib/generation-operations";
import { createClientId } from "@/lib/client-id";
import { registeredArkModel, type ReasoningEffort } from "@/lib/ark-model-config";
import { generationParameterInput, providerRequestParameters } from "@/lib/generation-parameters";
import type { GenerationParameterInput } from "@/lib/generation-parameter-types";
import { providerGenerationDefinition } from "@/lib/providers/generation-providers";
import { arkVideoModelConfigFor, type ArkVideoReferenceFormats } from "@/lib/providers/ark-video-capabilities";
import { modelProviderDefinition } from "@/lib/model-service-presets";
import { createArkGenerationTask, findArkGenerationTask, type ArkGenerationRequest, type ArkTaskReference } from "@/services/api/ark-tasks";
import { resolveReferenceMediaDuration } from "@/lib/reference-media-metadata";
import { readGenerationReferenceBlob } from "@/services/generation-reference-source";
import { storageProviderForUpload, storageProviderURL, storeProviderFile } from "@/services/storage-provider";
import { ownedResourceIdFromMediaRef, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import { createGenerationTask, findGenerationTaskByOperation, notifyCanvasTaskCreated, waitForGenerationTask, type GenerationTask, type CreateTaskInput } from "@/services/api/task-center";
import { submitGenerationCommand } from "./generation-submission";
import { configuredImageQualityWhenOmitted, modelCapabilityConfigFor, VIDEO_CAPABILITIES_UNAVAILABLE } from "@/lib/model-capabilities";
import { seedreamModelConfig } from "@/lib/seedream-image";
import { grokImagePromptLimitError } from "@/lib/grok-image-prompt-limit";
import { resolveGenerationWorkflowExecution, type GenerationWorkflowExecution } from "@/lib/generation-workflow-execution";
import { isArkPlanBaseUrl } from "@/lib/seedance-video";
import { portraitGenerationError } from "@/lib/model-selection";
import { logicalModelIDForConfig, modelOptionName, resolveModelChannel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { buildBackendToolRequests, toChatCompletionMessages, toChatCompletionToolChoice } from "@/services/api/image-protocols";
import type { ResponseFunctionTool, ResponseInputMessage, ToolChoice, ToolResponseResult } from "@/services/api/image-contracts";
import { assertAgentExchangeBudget } from "@/lib/canvas/agent-context-budget";
import { assertVideoCapability } from "@/services/api/video-validation";
import { normalizeQuality, resolveSize } from "@/services/api/image-validation";
import { publicArkMediaUrl } from "@/lib/ark-media-url";
import { assertArkVideoReferenceFormat } from "@/lib/ark-video-reference-format";
import { ApiError } from "@/services/api/request";
import { resolveVideoFrameIds } from "@/lib/video-frame-selection";

export { logicalModelIDForConfig };

export type BackendGenerationMode = "text" | "image" | "video" | "audio";

export type BackendGeneratedImage = { dataUrl: string; url?: string; storageKey?: string; width?: number; height?: number; bytes?: number; mimeType?: string };

export type BackendGenerationResult = {
    mode?: BackendGenerationMode;
    images?: BackendGeneratedImage[];
    video?: {
        dataUrl: string; url?: string; storageKey?: string; previewUrl?: string; width?: number; height?: number; durationMs?: number; bytes?: number; mimeType?: string;
        /** 尾帧是视频的附属图片素材，独立持久化，不占用主视频输出索引。 */
        lastFrame?: BackendGeneratedImage & { assetId?: string };
    };
    audio?: { dataUrl: string; url?: string; storageKey?: string; durationMs?: number; bytes?: number; mimeType?: string; format?: string };
    text?: string;
    toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string }; thoughtSignature?: string }>;
    reasoning?: string;
};

export type BackendGenerationTaskOptions = {
    projectId?: string;
    mode: BackendGenerationMode;
    prompt: string;
    config: AiConfig;
    referenceImages?: ReferenceImage[];
    referenceVideos?: ReferenceVideo[];
    referenceAudios?: ReferenceAudio[];
    textHistory?: Array<{ role: "user" | "assistant" | "system"; content: string }>;
    mask?: ReferenceImage;
    signal?: AbortSignal;
    metadata?: Record<string, unknown>;
    onTaskUpdate?: (task: GenerationTask) => void;
    onTextDelta?: (text: string) => void;
    streamText?: boolean;
    enableThinking?: boolean;
    reasoningEffort?: ReasoningEffort;
    clientOperationId?: string;
    retryOf?: string;
    retryContextsByBatchIndex?: Array<{ retryOf: string; attemptGroupId: string; clientOperationId: string }>;
    attemptGroupId?: string;
};

export type GenerationTaskDependencies = {
    createTask: typeof createGenerationTask;
    waitTask: typeof waitForGenerationTask;
    createId: () => string;
    findTask?: typeof findGenerationTaskByOperation;
};

const defaultDependencies: GenerationTaskDependencies = {
    createTask: createGenerationTask,
    waitTask: waitForGenerationTask,
    createId: () => createClientId(),
    findTask: findGenerationTaskByOperation,
};

type PreparedGenerationReferences = {
    referenceImages: Awaited<ReturnType<typeof prepareBackendImageReference>>[];
    referenceVideos: Awaited<ReturnType<typeof prepareBackendMediaReference>>[];
    referenceAudios: Awaited<ReturnType<typeof prepareBackendMediaReference>>[];
    mask?: Awaited<ReturnType<typeof prepareBackendImageReference>>;
    arkVideoReferenceFormats?: ArkVideoReferenceFormats;
};

// 画布共用任务生命周期，按提供者选择生成任务服务。
export async function runBackendGenerationTask(
    {
        projectId,
        mode,
        prompt,
        config,
        referenceImages = [],
        referenceVideos = [],
        referenceAudios = [],
        textHistory = [],
        mask,
        signal,
        metadata,
        onTaskUpdate,
        onTextDelta,
        streamText,
        enableThinking,
        reasoningEffort,
        clientOperationId,
        retryOf,
        attemptGroupId,
    }: BackendGenerationTaskOptions,
    dependencies: GenerationTaskDependencies = defaultDependencies,
) {
    throwIfAborted(signal);
    assertClientPromptLimit(mode, prompt, config, metadata);
    assertBackendRuntimeConfigured(config, mode);
    const prepared = await prepareGenerationReferences({ config, mode, referenceImages, referenceVideos, referenceAudios, mask, metadata, signal });
    throwIfAborted(signal);
    assertPreparedVideoCapability(mode, config, prepared, metadata);
    return createAndWaitGenerationTask(
        { projectId, mode, prompt, config, textHistory, signal, metadata, onTaskUpdate, onTextDelta, streamText, enableThinking, reasoningEffort, clientOperationId, retryOf, attemptGroupId },
        prepared,
        dependencies,
    );
}

// 分镜等后台生产流程只需要可靠提交任务；任务状态与产物由项目工作区轮询和
// 后端自动回填负责，不能让页面 mutation 一直等待供应商完成。
export async function submitBackendGenerationTask(options: BackendGenerationTaskOptions, dependencies: GenerationTaskDependencies = defaultDependencies): Promise<GenerationTask> {
    throwIfAborted(options.signal);
    assertClientPromptLimit(options.mode, options.prompt, options.config, options.metadata);
    assertBackendRuntimeConfigured(options.config, options.mode);
    const prepared = await prepareGenerationReferences(options);
    throwIfAborted(options.signal);
    assertPreparedVideoCapability(options.mode, options.config, prepared, options.metadata);
    return createBackendGenerationTask(options, prepared, dependencies);
}

type BackendToolGenerationOptions = {
    prompt: string;
    config: AiConfig;
    messages: ResponseInputMessage[];
    tools: ResponseFunctionTool[];
    toolChoice: ToolChoice;
    signal?: AbortSignal;
    onDelta?: (text: string) => void;
    onTaskCreated?: (task: GenerationTask) => void;
    metadata?: { source: string; nodeId?: string; runId?: string; stage?: string };
};

// 准备和执行复用完全相同的任务协议，准备阶段不提交模型任务。
export function prepareBackendToolGenerationTask(options: BackendToolGenerationOptions): CreateTaskInput {
    throwIfAborted(options.signal);
    if (usesArkTasks(options.config, "text")) throw new Error("此宿主工作流需要使用宿主执行服务配置的模型");
    assertAgentExchangeBudget(options.messages, options.tools, options.config.systemPrompt || "");
    const imageKeys = new Set<string>();
    for (const message of options.messages) {
        if ("type" in message || message.role === "tool" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type !== "image_url") continue;
            const key = part.image_url.url;
            if (!resourceIdFromStorageKey(key)) throw new Error("看图素材尚未保存为资源，请让助手重新读取图片后继续。");
            imageKeys.add(key);
        }
    }
    const logicalModelId = logicalModelIDForConfig(options.config);
    const requestConfig = resolveModelRequestConfig(options.config, options.config.model);
    if (!logicalModelId && !requestConfig.channelId && !requestConfig.interfaceType) throw new Error("当前模型未选择可用请求协议");
    const task: CreateTaskInput = {
        type: "canvas_text",
        operation: "text",
        prompt: options.prompt,
        model: options.config.model,
        ...(logicalModelId ? { logicalModelId } : {}),
        input: {
            mode: "text",
            prompt: options.prompt,
            config: backendProviderConfig(options.config, "text"),
            agentRequests: buildBackendToolRequests(options.messages, options.tools, options.toolChoice, options.config),
            textOptions: { stream: modelCapabilityConfigFor(options.config, requestConfig.model).text?.streaming !== false },
            referenceImages: [...imageKeys].map((storageKey) => ({ storageKey })),
            metadata: options.metadata || { source: "canvas-online-agent" },
        },
    };
    if (new Blob([JSON.stringify(task)]).size > 15 * 1024 * 1024) {
        throw new Error("本次图片或对话内容过多，请减少参考图片，或新建会话后继续。已有作品会保留。");
    }
    return task;
}

export async function runBackendToolGenerationTask(options: BackendToolGenerationOptions): Promise<ToolResponseResult> {
    const task = usesArkTasks(options.config, "text")
        ? await submitArkToolGeneration(options)
        : await createGenerationTask(prepareBackendToolGenerationTask(options));
    options.onTaskCreated?.(task);
    const completed = await waitForGenerationTask(task.id, { signal: options.signal, initialTask: task, onTextDelta: options.onDelta });
    const result = parseBackendGenerationResult(completed);
    return {
        content: result.text || "",
        toolCalls: result.toolCalls || [],
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
    };
}

async function submitArkToolGeneration(options: BackendToolGenerationOptions) {
    assertAgentExchangeBudget(options.messages, options.tools, options.config.systemPrompt || "");
    const channel = resolveModelChannel(options.config, options.config.model);
    const messages: ResponseInputMessage[] = [];
    for (const message of options.messages) {
        if ("type" in message || message.role === "tool" || !Array.isArray(message.content)) {
            messages.push(message);
            continue;
        }
        const content: typeof message.content = [];
        for (const part of message.content) {
            if (part.type === "text") {
                content.push(part);
                continue;
            }
            const file = part.type === "file_url" ? part.file_url : undefined;
            if (file && !file.mimeType.startsWith("image/")) throw new Error("当前方舟文本模型的附件仅支持图片");
            const source = part.type === "image_url" ? part.image_url.url : part.file_url.url;
            const stored = await prepareBackendImageReference({
                id: createClientId(), name: file?.name || "参考图片", type: file?.mimeType || "image/png", dataUrl: source,
                storageKey: resourceIdFromStorageKey(source) ? source : undefined,
            }, false, options.signal, true);
            content.push({ type: "image_url", image_url: { url: arkReference(stored).url } });
        }
        messages.push({ ...message, content });
    }
    const operationId = createClientId();
    const task = await submitGenerationCommand<ArkGenerationRequest>({
        channel_id: channel.id,
        model: modelOptionName(options.config.model),
        mode: "text",
        prompt: options.prompt,
        client_operation_id: operationId,
        client_context: { source: options.metadata?.source, node_id: options.metadata?.nodeId },
        parameters: { system_prompt: options.config.systemPrompt, stream: Boolean(options.onDelta) },
        text_messages: toChatCompletionMessages(messages),
        text_tools: options.tools,
        text_tool_choice: options.tools.length ? toChatCompletionToolChoice(options.toolChoice) : undefined,
    }, operationId, input => createArkGenerationTask(input, options.signal), () => findArkGenerationTask(operationId), () => !options.signal?.aborted);
    notifyCanvasTaskCreated(task);
    return task;
}

export async function runBackendGenerationTaskBatch(options: BackendGenerationTaskOptions & { count: number }, dependencies: GenerationTaskDependencies = defaultDependencies) {
    const count = Math.max(1, Math.min(15, Math.floor(Number(options.count)) || 1));
    throwIfAborted(options.signal);
    assertClientPromptLimit(options.mode, options.prompt, options.config, options.metadata);
    if (options.retryContextsByBatchIndex && options.retryContextsByBatchIndex.length !== count) throw new Error("生成重试批次任务数量不匹配");
    const prepared = await prepareGenerationReferences(options);
    throwIfAborted(options.signal);
    return Promise.allSettled(
        Array.from({ length: count }, (_, batchIndex) =>
            createAndWaitGenerationTask(
                {
                    ...options,
                    ...(usesArkTasks(options.config, options.mode) ? options.retryContextsByBatchIndex?.[batchIndex] : undefined),
                    metadata: { ...options.metadata, batchIndex, batchCount: count },
                },
                prepared,
                dependencies,
            ),
        ),
    );
}

function generationOperation(options: BackendGenerationTaskOptions) {
    if (options.mode !== "video") return options.mode;
    return resolveVideoOperation(
        {
            textCount: 0,
            imageCount: options.referenceImages?.length ?? 0,
            videoCount: options.referenceVideos?.length ?? 0,
            audioCount: options.referenceAudios?.length ?? 0,
            characterCount: 0,
        },
        options.metadata?.videoEditOperation as string | undefined,
        options.config,
    );
}

export function isGenerationTaskCancelled(error: unknown, signal?: AbortSignal) {
    return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function assertBackendRuntimeConfigured(config: AiConfig, mode: BackendGenerationMode) {
    if (resolveGenerationWorkflowExecution(config, mode)) return;
    if (usesArkTasks(config, mode)) return;
    if (logicalModelIDForConfig(config)) return;
    if (mode === "video" && modelCapabilityConfigFor(config, config.model).videoCapabilitiesUnavailable) throw new Error(VIDEO_CAPABILITIES_UNAVAILABLE);
    const requestConfig = resolveModelRequestConfig(config, config.model);
    if (!requestConfig.channelId && !requestConfig.interfaceType) throw new Error("当前模型未选择可用请求协议，请先在模型设置中选择协议插件");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function assertClientPromptLimit(mode: BackendGenerationMode, prompt: string, config: AiConfig, metadata?: Record<string, unknown>) {
    if (mode !== "image" || metadata?.promptTemplateOperation || (config.taskWorkflowProvider || "model") !== "model") return;
    const requestConfig = resolveModelRequestConfig(config, config.model);
    const promptLimitError = grokImagePromptLimitError(prompt, requestConfig.interfaceType, requestConfig.model);
    if (promptLimitError) throw new Error(promptLimitError);
}

async function prepareGenerationReferences({
    config,
    mode,
    referenceImages = [],
    referenceVideos = [],
    referenceAudios = [],
    mask,
    metadata,
    signal,
}: Pick<BackendGenerationTaskOptions, "config" | "mode" | "referenceImages" | "referenceVideos" | "referenceAudios" | "mask" | "metadata" | "signal">): Promise<PreparedGenerationReferences> {
    const portraitError = mode === "video" ? portraitGenerationError(config, config.model, config.vquality) : "";
    if (portraitError) throw new Error(portraitError);
    const ark = usesArkTasks(config, mode);
    const arkVideoChannel = mode === "video" && ark ? resolveModelChannel(config, config.model) : undefined;
    const arkVideoModel = arkVideoChannel ? registeredArkModel(modelOptionName(config.model), arkVideoChannel.baseUrl) : undefined;
    const formats = arkVideoModel ? arkVideoModelConfigFor(arkVideoModel.model, arkVideoModel.family)?.video.references : undefined;
    // asset:// 仅视频生成可用；Agent Plan Seedream 与 Seedance 共用 /api/plan/v3，不能按 BaseURL 误判。
    const preferArkAssetUrl = mode === "video" && (ark || usesArkVideoAssetReference(config));
    if (mode === "video" && ark) {
        const operation = typeof metadata?.videoEditOperation === "string" ? metadata.videoEditOperation : undefined;
        const definition = providerVideoOperations(config)?.find(item => item.value === operation);
        if (definition?.referenceMode === "frames") {
            const frames = resolveVideoFrameIds(referenceImages.map(item => item.id), {
                videoStartFrameNodeId: typeof metadata?.videoStartFrameNodeId === "string" ? metadata.videoStartFrameNodeId : undefined,
                videoEndFrameNodeId: typeof metadata?.videoEndFrameNodeId === "string" ? metadata.videoEndFrameNodeId : undefined,
            }, definition.frameCount === 2);
            referenceImages = referenceImages.filter(item => item.id === frames.first || item.id === frames.last);
        }
    }
    const preparedImages = await Promise.all(referenceImages.map(image => prepareBackendImageReference(image, preferArkAssetUrl, signal, ark, formats?.imageFormats)));
    const preparedVideos = await Promise.all(referenceVideos.map(video => prepareBackendMediaReference(video, "video", signal, ark, formats?.videoFormats)));
    const preparedAudios = await Promise.all(referenceAudios.map(audio => prepareBackendMediaReference(audio, "audio", signal, ark, formats?.audioFormats)));
    const preparedMask = mask ? await prepareBackendImageReference(mask, false, signal, ark) : undefined;
    return { referenceImages: preparedImages, referenceVideos: preparedVideos, referenceAudios: preparedAudios, mask: preparedMask, arkVideoReferenceFormats: formats };
}

// 与后端 isArkPrivateAssetVideoConfig 对齐：方舟视频渠道允许参考图直接 asset:// 引用，
// 跳过可信素材上传同步（适合已录入方舟素材 ID 的素材，例如被授权的真人像素材）。
function usesArkVideoAssetReference(config: AiConfig) {
    const interfaceType = resolveModelRequestConfig(config, config.model).interfaceType;
    if (interfaceType === "volcengine-ark-video" || interfaceType === "volcengine-ark-agent-plan-video") return true;
    if (interfaceType === "volcengine-ark-image" || interfaceType === "volcengine-ark-agent-plan-image") return false;
    return isArkPlanBaseUrl(config.baseUrl || "");
}

async function createAndWaitGenerationTask(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences, dependencies: GenerationTaskDependencies) {
    const task = await createBackendGenerationTask(options, prepared, dependencies);
    const { signal, onTaskUpdate, onTextDelta } = options;
    const completed = await dependencies.waitTask(task.id, { signal, initialTask: task, onTaskUpdate, onTextDelta });
    return parseBackendGenerationResult(completed);
}

async function createBackendGenerationTask(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences, dependencies: GenerationTaskDependencies) {
    const operationId = options.clientOperationId || dependencies.createId();
    const { signal, projectId } = options;
    throwIfAborted(signal);
    if (options.mode !== "text") storageProviderForUpload();
    let task: GenerationTask;
    try {
        if (usesArkTasks(options.config, options.mode)) {
            task = await submitGenerationCommand(arkGenerationInput(options, prepared, operationId), operationId,
                input => createArkGenerationTask(input, signal),
                () => findArkGenerationTask(operationId, projectId),
                () => !signal?.aborted);
            notifyCanvasTaskCreated(task);
        } else {
            task = await submitGenerationCommand(backendGenerationTaskInput({ ...options, clientOperationId: operationId }, prepared), operationId,
                input => dependencies.createTask(input),
                dependencies.findTask && projectId ? () => dependencies.findTask!(operationId, projectId) : undefined,
                () => !signal?.aborted);
        }
    } catch (error) {
        if (error instanceof ApiError && error.reason === "reference_media_requires_url") {
            throw new Error("当前生成接口需要可访问的公网素材地址，请检查素材和存储设置。", { cause: error });
        }
        throw error;
    }
    options.onTaskUpdate?.(task);
    return task;
}

function usesArkTasks(config: AiConfig, mode: BackendGenerationMode) {
    return config.taskWorkflowProvider !== "runninghub" && !resolveGenerationWorkflowExecution(config, mode) && resolveModelChannel(config, config.model).provider_id === "ark";
}

function arkReference(media: ReferenceImage | ReferenceVideo | ReferenceAudio, formats?: readonly string[]): ArkTaskReference {
    if (!media.url) throw new Error("参考素材缺少可访问的地址");
    return {
        id: media.id,
        name: media.name,
        url: media.url,
        mime_type: formats?.length && media.type ? media.type : undefined,
        width: "width" in media ? media.width : undefined,
        height: "height" in media ? media.height : undefined,
        bytes: "bytes" in media ? media.bytes : undefined,
        duration_ms: "durationMs" in media ? media.durationMs : undefined,
    };
}

function arkGenerationInput(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences, operationId: string): ArkGenerationRequest {
    const { config, mode, prompt, metadata } = options;
    const formats = prepared.arkVideoReferenceFormats;
    if (mode === "audio") throw new Error("火山方舟连接支持文本、图片和视频生成");
    if (prepared.mask) throw new Error("当前方舟图片模型不支持蒙版");
    const channel = resolveModelChannel(config, config.model);
    const model = modelOptionName(config.model);
    const profile = channel.modelProfiles?.find(item => item.model === model);
    const videoOptions = (profile?.protocol ? config.providerOptions?.[profile.protocol] : undefined) ?? profile?.defaultOptions;
    const contextText = (key: string) => typeof metadata?.[key] === "string" ? metadata[key] as string : undefined;
    const contextNumber = (key: string) => typeof metadata?.[key] === "number" ? metadata[key] as number : undefined;
    const parameters = mode === "video"
        ? {
            operation: generationOperation({ ...options, ...prepared }),
            first_frame_id: contextText("videoStartFrameNodeId"),
            last_frame_id: contextText("videoEndFrameNodeId"),
            ratio: config.size,
            resolution: config.vquality,
            duration: Number(config.videoSeconds),
            watermark: config.videoWatermark === "true",
            generate_audio: config.videoGenerateAudio === "true",
            options: videoOptions,
        }
        : mode === "image"
            ? {
                size: config.size.includes(":") ? resolveSize(normalizeQuality(config.quality) ?? "medium", config.size) : config.size,
                quality: config.quality,
                count: Number(config.count),
                transparent_background: config.transparentBackground === "true",
                watermark: config.seedreamWatermark === "true",
                seedream_mode: config.seedreamMode,
                seedream_max_images: config.seedreamMaxImages,
                seedream_optimize: config.seedreamOptimize,
                seedream_output_format: config.seedreamOutputFormat,
            }
            : {
                system_prompt: config.systemPrompt,
                reasoning_effort: options.reasoningEffort,
                stream: options.streamText !== false,
            };
    return {
        channel_id: channel.id,
        model,
        mode,
        prompt,
        canvas_id: options.projectId ? Number(options.projectId) : undefined,
        client_operation_id: operationId,
        client_context: {
            source: contextText("source"),
            node_id: contextText("nodeId"),
            scene_id: contextText("sceneId"),
            conversation_id: contextText("conversationId"),
            message_id: contextText("messageId"),
            batch_index: contextNumber("batchIndex"),
            batch_count: contextNumber("batchCount"),
            domain_project_id: contextText("domainProjectId"),
            chapter_id: contextText("chapterId"),
            shot_id: contextText("shotId"),
            workflow_step_id: contextText("workflowStepId"),
            artifact_type: contextText("artifactType"),
        },
        parameters,
        reference_images: prepared.referenceImages.map(image => arkReference(image, formats?.imageFormats)),
        reference_videos: prepared.referenceVideos.map(video => arkReference(video, formats?.videoFormats)),
        reference_audios: prepared.referenceAudios.map(audio => arkReference(audio, formats?.audioFormats)),
        text_history: options.textHistory,
        retry_of: options.retryOf,
        attempt_group_id: options.attemptGroupId,
    };
}

function assertPreparedVideoCapability(mode: BackendGenerationMode, config: AiConfig, prepared: PreparedGenerationReferences, metadata?: Record<string, unknown>) {
    if (mode !== "video" || usesArkTasks(config, mode)) return;
    const profile = modelCapabilityConfigFor(config, config.model).video;
    if (!profile) return;
    // Owned workflow resources can carry only a key; the backend reads their
    // authoritative metadata and validates it before contacting the provider.
    assertVideoCapability(profile, prepared.referenceImages, prepared.referenceVideos, prepared.referenceAudios, config.videoSeconds, { deferResourceMetadataToBackend: true, operation: typeof metadata?.videoEditOperation === "string" ? metadata.videoEditOperation : undefined });
}

function backendGenerationTaskInput(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences): CreateTaskInput {
    const { projectId, mode, prompt, config, metadata } = options;
    const videoOperation = generationOperation(options);
    const workflow = resolveGenerationWorkflowExecution(config, mode);
    const logicalModelId = workflow ? "" : logicalModelIDForConfig(config);
    return {
        ...(projectId ? { projectId } : {}),
        type: `canvas_${mode}`,
        operation: mode === "video" ? videoOperation : mode,
        prompt,
        ...(workflow ? { provider: workflow.provider } : {}),
        model: workflow?.taskModel || config.model,
        ...(logicalModelId ? { logicalModelId } : {}),
        input: {
            mode,
            prompt,
            ...(workflow ? { execution: workflowPublicExecution(workflow) } : {}),
            config: backendProviderConfig(config, mode),
            capabilityOptions: logicalModelId ? logicalCapabilityOptions(config, mode) : undefined,
            textHistory: options.textHistory,
            ...(mode === "text" ? { textOptions: { stream: options.streamText !== false, thinking: options.enableThinking === true } } : {}),
            referenceImages: prepared.referenceImages,
            referenceVideos: prepared.referenceVideos,
            referenceAudios: prepared.referenceAudios,
            mask: prepared.mask,
            metadata: generationMetadata(config, {
                ...metadata,
                ...(options.clientOperationId ? { clientOperationId: options.clientOperationId } : {}),
                ...(options.retryOf ? { retryOf: options.retryOf } : {}),
                ...(options.attemptGroupId ? { attemptGroupId: options.attemptGroupId } : {}),
            }, { operation: mode === "video" ? videoOperation : undefined, references: { imageCount: prepared.referenceImages.length, videoCount: prepared.referenceVideos.length, audioCount: prepared.referenceAudios.length } }),
        },
    };
}

function generationMetadata(config: AiConfig, metadata?: Record<string, unknown>, input: GenerationParameterInput = {}) {
    const channel = resolveModelChannel(config, config.model);
    const model = modelOptionName(config.model);
    const modelProfile = channel.modelProfiles?.find((item) => item.model === model);
    const protocol = modelProfile?.protocol || channel.interfaceType;
    const defaults = protocol ? config.providerOptions?.[protocol] ?? modelProfile?.defaultOptions : undefined;
    if (!protocol) return metadata;
    const existing = metadata?.providerOptions && typeof metadata.providerOptions === "object" && !Array.isArray(metadata.providerOptions) ? (metadata.providerOptions as Record<string, unknown>) : {};
    const namespace = existing[protocol] && typeof existing[protocol] === "object" && !Array.isArray(existing[protocol]) ? (existing[protocol] as Record<string, unknown>) : {};
    const requested = { ...defaults, ...namespace };
    const values = modelProfile && providerGenerationDefinition(modelProviderDefinition(channel).id, modelProfile)
        ? providerRequestParameters(channel, modelProfile, requested, generationParameterInput(config, modelProfile, input)) : requested;
    if (!Object.keys(values).length && !Object.keys(existing).length) return metadata;
    return { ...metadata, providerOptions: { [protocol]: values } };
}

async function prepareBackendMediaReference(media: ReferenceVideo | ReferenceAudio, kind: "video" | "audio", signal?: AbortSignal, ark = false, formats?: readonly string[]) {
    const storedURL = storageProviderURL(media.storageKey);
    const resourceId = ownedResourceIdFromMediaRef(media.storageKey, media.url);
    const remote = ark ? publicArkMediaUrl(media.url, true) : /^https?:\/\//i.test(media.url) ? media.url : undefined;
    const finalUrl = storedURL || (!resourceId ? remote : undefined);
    assertArkVideoReferenceFormat(kind, formats, { url: finalUrl, mimeType: media.type });
    media = await resolveReferenceMediaDuration(media);
    if (finalUrl) return backendMediaReference(media, { url: finalUrl });
    try {
        const provider = storageProviderForUpload();
        const blob = await readGenerationReferenceBlob(media, kind, signal);
        assertArkVideoReferenceFormat(kind, formats, { mimeType: blob.type, originalFileName: formats?.length && blob instanceof File ? blob.name : undefined });
        const { url } = await storeProviderFile(blob, { kind, provider, key: media.storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined), filename: formats?.length ? undefined : media.name, signal });
        assertArkVideoReferenceFormat(kind, formats, { url });
        return backendMediaReference(media, { url, type: blob.type || media.type });
    } catch (error) {
        signal?.throwIfAborted();
        throw new Error(error instanceof Error ? `参考媒体上传失败：${error.message}` : "参考媒体上传失败");
    }
}

async function prepareBackendImageReference(image: ReferenceImage, preferArkAssetUrl: boolean, signal?: AbortSignal, ark = false, formats?: readonly string[]) {
    if (preferArkAssetUrl && image.arkAssetId) return backendImageReference(image, { url: `asset://${image.arkAssetId}` });
    const storedURL = storageProviderURL(image.storageKey);
    const source = image.url || image.dataUrl;
    const resourceId = ownedResourceIdFromMediaRef(image.storageKey, source);
    const remote = ark ? publicArkMediaUrl(source, preferArkAssetUrl) : /^https?:\/\//i.test(source) ? source : undefined;
    const finalUrl = storedURL || (!resourceId ? remote : undefined);
    assertArkVideoReferenceFormat("image", formats, { url: finalUrl, mimeType: image.type });
    if (finalUrl) return backendImageReference(image, { url: finalUrl });
    try {
        const provider = storageProviderForUpload();
        const blob = await readGenerationReferenceBlob(image, "image", signal);
        assertArkVideoReferenceFormat("image", formats, { mimeType: blob.type, originalFileName: formats?.length && blob instanceof File ? blob.name : undefined });
        const { url } = await storeProviderFile(blob, { kind: "image", provider, key: image.storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined), filename: formats?.length ? undefined : image.name, signal });
        assertArkVideoReferenceFormat("image", formats, { url });
        return backendImageReference(image, { url, type: blob.type || image.type });
    } catch (error) {
        signal?.throwIfAborted();
        throw new Error(error instanceof Error ? `参考图片上传失败：${error.message}` : "参考图片上传失败");
    }
}

// 任务输入只允许后端协议字段，避免把 previewUrl 等页面态 Data URL 带入强校验写路径。
function backendImageReference(image: ReferenceImage, override: Partial<ReferenceImage>): ReferenceImage {
    return {
        id: image.id,
        name: image.name,
        type: override.type || image.type,
        dataUrl: "",
        url: override.url,
        storageKey: override.storageKey,
        ...(image.bytes ? { bytes: image.bytes } : {}),
        ...(image.width ? { width: image.width } : {}),
        ...(image.height ? { height: image.height } : {}),
    };
}

function backendMediaReference<T extends ReferenceVideo | ReferenceAudio>(media: T, override: Partial<T>): T {
    return {
        id: media.id,
        name: media.name,
        type: override.type || media.type,
        url: override.url || "",
        storageKey: override.storageKey,
        ...("bytes" in media && media.bytes ? { bytes: media.bytes } : {}),
        ...("width" in media && media.width ? { width: media.width } : {}),
        ...("height" in media && media.height ? { height: media.height } : {}),
        ...(media.durationMs ? { durationMs: media.durationMs } : {}),
    } as T;
}

export function backendProviderConfig(config: AiConfig, mode: BackendGenerationMode = "image") {
    const requestConfig = resolveModelRequestConfig(config, config.model);
    const workflow = resolveGenerationWorkflowExecution(config, mode);
    if (workflow) return workflowProviderConfig(config, requestConfig, workflow);
    const seedream = mode === "image" ? seedreamModelConfig(requestConfig.model)?.parameters : undefined;
    const generationOptions = {
        size: config.size,
        quality: omittedImageQuality(config.quality, requestConfig),
        transparentBackground: config.transparentBackground,
        seedreamMode: seedream?.supports_layers === false && config.seedreamMode === "layers" ? undefined : config.seedreamMode,
        seedreamMaxImages: seedream && seedream.linked_images_max === undefined ? undefined : config.seedreamMaxImages,
        seedreamOutputFormat: !seedream || seedream.output_formats?.some(({ value }) => value === config.seedreamOutputFormat) ? config.seedreamOutputFormat : undefined,
        seedreamOptimize: !seedream || seedream.prompt_optimization_options.some(({ value }) => value === config.seedreamOptimize) ? config.seedreamOptimize : undefined,
        seedreamWatermark: config.seedreamWatermark,
        count: config.count,
        videoSeconds: config.videoSeconds,
        vquality: config.vquality,
        videoGenerateAudio: config.videoGenerateAudio == null ? undefined : String(config.videoGenerateAudio),
        videoWatermark: config.videoWatermark == null ? undefined : String(config.videoWatermark),
        videoArkPrivateAssetUpload: config.videoArkPrivateAssetUpload == null ? undefined : String(config.videoArkPrivateAssetUpload),
        audioVoice: config.audioVoice,
        audioFormat: config.audioFormat,
        audioSpeed: config.audioSpeed,
        audioPitch: config.audioPitch,
        audioVolume: config.audioVolume,
        audioInstructions: config.audioInstructions,
        systemPrompt: config.systemPrompt,
    };
    if (logicalModelIDForConfig(config)) return generationOptions;
    return {
        channelId: requestConfig.channelId,
        apiFormat: requestConfig.apiFormat,
        interfaceType: requestConfig.interfaceType,
        baseUrl: requestConfig.baseUrl,
        apiKey: requestConfig.credentialRef ? "" : requestConfig.apiKey,
        secretKey: requestConfig.credentialRef ? "" : requestConfig.secretKey,
        headers: requestConfig.headers,
        credentialRef: requestConfig.credentialRef,
        model: requestConfig.model,
        ...generationOptions,
        capabilityConfig: modelCapabilityConfigFor(config, config.model),
        imageCapabilitiesVersion: resolveModelChannel(config, config.model).modelProfiles?.find((item) => item.model === requestConfig.model)?.imageCapabilitiesVersion,
        videoCapabilitiesVersion: resolveModelChannel(config, config.model).modelProfiles?.find((item) => item.model === requestConfig.model)?.videoCapabilitiesVersion,
        systemPrompt: config.systemPrompt,
    };
}

function workflowProviderConfig(config: AiConfig, requestConfig: ReturnType<typeof resolveModelRequestConfig>, workflow: GenerationWorkflowExecution) {
    const runningHubActive = workflow.provider === "runninghub";
    return {
        channelId: "",
        apiFormat: requestConfig.apiFormat,
        interfaceType: workflow.interfaceType,
        baseUrl: config.runningHub.baseUrl,
        apiKey: runningHubActive ? config.runningHub.apiKey : "",
        // 工作流是独立 Provider，不能继承普通模型渠道的密钥和自定义头。
        secretKey: "",
        headers: [],
        model: workflow.providerModel,
        size: config.size,
        quality: config.quality,
        transparentBackground: config.transparentBackground,
        count: config.count,
        videoSeconds: config.videoSeconds,
        vquality: config.vquality,
        videoGenerateAudio: config.videoGenerateAudio,
        videoWatermark: config.videoWatermark,
        videoArkPrivateAssetUpload: config.videoArkPrivateAssetUpload,
        audioVoice: config.audioVoice,
        audioFormat: config.audioFormat,
        audioSpeed: config.audioSpeed,
        audioPitch: config.audioPitch,
        audioVolume: config.audioVolume,
        audioInstructions: config.audioInstructions,
        workflowId: workflow.workflowId,
        webappId: workflow.webappId,
        workflowJson: workflow.workflowJson,
        workflowFields: workflow.workflowFields,
        runningHubUseWallet: false,
        runningHubWalletApiKey: "",
        runningHubUploadApiKey: runningHubActive ? config.runningHub.uploadApiKey || "" : "",
        capabilityConfig: modelCapabilityConfigFor(config, requestConfig.model),
        videoCapabilitiesVersion: resolveModelChannel(config, config.model).modelProfiles?.find((item) => item.model === requestConfig.model)?.videoCapabilitiesVersion,
        systemPrompt: config.systemPrompt,
    };
}

function workflowPublicExecution(workflow: GenerationWorkflowExecution) {
    return {
        provider: workflow.provider,
        kind: workflow.kind,
        interfaceType: workflow.interfaceType,
        name: workflow.name,
        ...(workflow.workflowId ? { workflowId: workflow.workflowId } : {}),
        ...(workflow.webappId ? { webappId: workflow.webappId } : {}),
    };
}

function logicalCapabilityOptions(config: AiConfig, mode: BackendGenerationMode) {
    const channel = resolveModelChannel(config, config.model);
    const spec = channel.modelProfiles?.find((item) => item.model === modelOptionName(config.model))?.logicalCapabilitySpec;
    const candidates: Record<string, unknown> =
        mode === "image"
            ? { size: config.size, quality: omittedImageQuality(config.quality, resolveModelRequestConfig(config, config.model)), transparentBackground: config.transparentBackground === "true", count: Number(config.count) }
            : mode === "video"
              ? { size: config.size, videoSeconds: Number(config.videoSeconds), vquality: config.vquality, videoGenerateAudio: config.videoGenerateAudio === "true", videoWatermark: config.videoWatermark === "true" }
              : mode === "audio"
                ? { audioVoice: config.audioVoice, audioFormat: config.audioFormat, audioSpeed: Number(config.audioSpeed), audioPitch: Number(config.audioPitch), audioVolume: Number(config.audioVolume) }
                : {};
    const filtered = Object.fromEntries(Object.entries(candidates).filter(([key]) => Boolean(spec?.options?.[key])));
    // 只把前台模型声明过的参数送进能力匹配。未声明的 quality 不能因为画布选了 4K 档位
    // 而被硬塞进去，否则会报“不支持参数 生成质量”；插件仍从 config.quality 读取档位。
    return filtered;
}

function omittedImageQuality(value: string | undefined, request: { model: string; interfaceType?: string }) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    const modelQuality = configuredImageQualityWhenOmitted(request.interfaceType, request.model);
    if (modelQuality && ["", "auto", "any"].includes(normalized)) return modelQuality;
    return normalized === "auto" || normalized === "any" ? undefined : value;
}

export function parseBackendGenerationResult(task: GenerationTask): BackendGenerationResult {
    if (!task.resultJson) throw new Error("后端任务没有返回结果");
    const result = JSON.parse(task.resultJson) as BackendGenerationResult;
    if (!result || typeof result !== "object") throw new Error("后端任务结果格式错误");
    return result;
}
