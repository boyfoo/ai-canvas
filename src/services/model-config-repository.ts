import { cloudRequest } from "@/services/canvas-cloud-client";
import type { ModelSettings, PublicModelSettings } from "@/contracts/model-settings";
import { developerManagedConnection } from "@/lib/developer-model-config";
import { MODEL_SERVICE_PRESETS, servicePresetFor } from "@/lib/model-service-presets";
import { defaultConfig, isSystemProxyBaseUrl, normalizeConfigSnapshot, redactSavedArkChannel, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

export type ModelConfigPersistenceState = {
    status: "idle" | "hydrating" | "saving" | "saved" | "error" | "conflict";
    revision: number;
    dirty: boolean;
    error: string;
};

type ModelConfigRepositoryDependencies = {
    read: (signal?: AbortSignal) => Promise<{ config: AiConfig; revision: number }>;
    write: (config: AiConfig, expectedRevision: number) => Promise<{ saved: boolean; revision: number }>;
};

export function createModelConfigRepository(dependencies: ModelConfigRepositoryDependencies) {
    let state: ModelConfigPersistenceState = { status: "idle", revision: 0, dirty: false, error: "" };
    let hydrated = false;
    let latestConfig: AiConfig | null = null;
    let generation = 0;
    let drainPromise: Promise<void> | null = null;
    let resolveHydration: (() => void) | null = null;
    const hydrationBarrier = new Promise<void>((resolve) => {
        resolveHydration = resolve;
    });
    const listeners = new Set<(next: ModelConfigPersistenceState) => void>();

    const publish = (patch: Partial<ModelConfigPersistenceState>) => {
        state = { ...state, ...patch };
        listeners.forEach((listener) => listener(state));
    };

    const hydrate = async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        publish({ status: "hydrating", error: "" });
        try {
            const result = await dependencies.read(signal);
            signal?.throwIfAborted();
            hydrated = true;
            publish({ status: "idle", revision: result.revision, dirty: Boolean(latestConfig), error: "" });
            resolveHydration?.();
            resolveHydration = null;
            if (latestConfig) void scheduleDrain();
            return result;
        } catch (error) {
            if (!signal?.aborted) publish({ status: "error", error: error instanceof Error ? error.message : "读取模型配置失败" });
            throw error;
        }
    };

    const runDrain = async () => {
        while (hydrated && latestConfig && state.dirty) {
            const config = latestConfig;
            const savingGeneration = generation;
            const previousRevision = state.revision;
            publish({ status: "saving", error: "" });
            try {
                const result = await dependencies.write(config, previousRevision);
                if (!result.saved || !Number.isSafeInteger(result.revision) || result.revision <= previousRevision) {
                    throw new Error("模型配置保存未得到确认，请重试");
                }
                const dirty = generation !== savingGeneration;
                if (!dirty) latestConfig = null;
                publish({ status: "saved", revision: result.revision, dirty, error: "" });
            } catch (error) {
                if (isRevisionConflict(error)) {
                    publish({ status: "conflict", error: "模型配置已在其他页面或设备更新，请重新加载后再保存。" });
                } else {
                    publish({ status: "error", error: error instanceof Error ? error.message : "保存模型配置失败" });
                }
                return;
            }
        }
    };

    const scheduleDrain = (): Promise<void> => {
        if (!latestConfig || !state.dirty || state.status === "conflict") return Promise.resolve();
        if (!hydrated) return hydrationBarrier.then(scheduleDrain);
        if (!drainPromise) {
            drainPromise = runDrain().finally(() => {
                drainPromise = null;
                if (state.status === "saved" && state.dirty) return scheduleDrain();
            });
        }
        return drainPromise;
    };

    const commit = (config: AiConfig) => {
        latestConfig = config;
        generation += 1;
        publish({ dirty: true });
        return scheduleDrain();
    };

    return {
        hydrate,
        commit,
        flush: scheduleDrain,
        getState: () => state,
        subscribe: (listener: (next: ModelConfigPersistenceState) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}

function isRevisionConflict(error: unknown) {
    return error instanceof Error && "status" in error && error.status === 409;
}

function encodeModelSettings(config: AiConfig): ModelSettings {
    return {
        channels: config.channels
            .filter((channel) => !developerManagedConnection(channel) && !isSystemProxyBaseUrl(channel.baseUrl))
            .map((channel) => {
                const providerId = servicePresetFor(channel);
                return {
                    id: channel.id,
                    name: channel.name,
                    provider_id: providerId,
                    base_url: channel.baseUrl,
                    models: channel.models,
                    enabled: channel.enabled === false ? false : undefined,
                    api_format: providerId === "compatible" ? channel.apiFormat : undefined,
                    api_key: channel.apiKey || undefined,
                    secret_key: providerId !== "ark" ? channel.secretKey || undefined : undefined,
                    headers: providerId !== "ark" && channel.headers?.length
                        ? channel.headers.map(({ name, value }) => ({ name, value }))
                        : undefined,
                };
            }),
        image_model: config.imageModel || undefined,
        video_model: config.videoModel || undefined,
        text_model: config.textModel || undefined,
        audio_model: config.audioModel || undefined,
        assistant_model: config.assistantModel || undefined,
        media_review_model: config.mediaReviewModel || undefined,
    };
}

function decodeModelSettings(settings: PublicModelSettings): AiConfig {
    const channels = settings.channels.map<ModelChannel>((channel) => {
        const preset = MODEL_SERVICE_PRESETS.find((item) => item.id === channel.provider_id);
        if (!preset || typeof channel.id !== "string" || typeof channel.name !== "string" ||
            typeof channel.base_url !== "string" || !Array.isArray(channel.models)) {
            throw new Error("模型连接字段不完整");
        }
        const ark = preset.id === "ark";
        return {
            id: channel.id,
            name: channel.name,
            provider_id: channel.provider_id,
            baseUrl: channel.base_url,
            models: channel.models,
            enabled: channel.enabled,
            apiFormat: preset.id === "compatible" ? channel.api_format ?? preset.apiFormat : preset.apiFormat,
            apiKey: ark ? "" : channel.api_key ?? "",
            secretKey: ark ? undefined : channel.secret_key,
            headers: ark ? undefined : channel.headers,
            hasApiKey: channel.has_api_key,
        };
    });
    const { config } = normalizeConfigSnapshot({
        config: {
            channels,
            imageModel: settings.image_model ?? "",
            videoModel: settings.video_model ?? "",
            textModel: settings.text_model ?? "",
            audioModel: settings.audio_model ?? "",
            assistantModel: settings.assistant_model ?? "",
            mediaReviewModel: settings.media_review_model ?? "",
        },
    });
    const primary = config.channels[0];
    return primary ? { ...config, baseUrl: primary.baseUrl, apiKey: primary.apiKey, apiFormat: primary.apiFormat } : config;
}

export async function readModelConfig(signal?: AbortSignal) {
    const { config_json, revision } = await cloudRequest<{ config_json: string | null; revision: number }>("/settings/models", { signal });
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("模型配置版本无效");
    if (config_json === null) return { config: defaultConfig, revision };
    try {
        const settings: PublicModelSettings = JSON.parse(config_json);
        return { config: decodeModelSettings(settings), revision };
    } catch {
        throw new Error("读取模型配置失败，服务器返回了无效的配置");
    }
}

const repository = createModelConfigRepository({
    read: readModelConfig,
    write: async (config, expectedRevision) => {
        const { revision } = await cloudRequest<{ revision: number }>("/settings/models", {
            method: "PUT",
            body: { config_json: JSON.stringify(encodeModelSettings(config)), base_revision: expectedRevision },
        });
        return { saved: true, revision };
    },
});

export const hydrateModelConfig = repository.hydrate;
let savedArkConfig: AiConfig | undefined;

export function commitModelConfig(config: AiConfig) {
    if (config === savedArkConfig) {
        savedArkConfig = undefined;
        return Promise.resolve();
    }
    return repository.commit(config);
}

/** Key 只随主动保存发送，写入成功后交给全局状态的配置已脱敏。 */
export async function saveArkModelConfig(config: AiConfig): Promise<AiConfig> {
    await repository.commit(config);
    await requireModelConfigSaved();
    const publicConfig = { ...config, channels: config.channels.map(redactSavedArkChannel) };
    savedArkConfig = publicConfig;
    return publicConfig;
}
export const flushModelConfig = repository.flush;
export const getModelConfigPersistenceState = repository.getState;
export const subscribeModelConfigPersistence = repository.subscribe;

export async function requireModelConfigSaved() {
    await flushModelConfig();
    const saved = getModelConfigPersistenceState();
    if (saved.dirty || saved.status === "error" || saved.status === "conflict") {
        throw new Error(saved.error || "模型配置尚未保存，请重试");
    }
}
