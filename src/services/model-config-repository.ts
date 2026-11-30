import { cloudRequest } from "@/services/canvas-cloud-client";
import { defaultConfig, normalizeConfigSnapshot, redactSavedArkChannel, type AiConfig } from "@/stores/use-config-store";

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

function omitManagedBeefAPISecrets(config: AiConfig): AiConfig {
    return {
        ...config,
        channels: config.channels.map((channel) => {
            if (channel.id !== "beefapi" || !channel.pinned) return channel;
            return { ...channel, apiKey: "", secretKey: "" };
        }),
    };
}

export async function readModelConfig(signal?: AbortSignal) {
    const { config_json, revision } = await cloudRequest<{ config_json: string | null; revision: number }>("/settings/models", { signal });
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("模型配置版本无效");
    if (config_json === null) return { config: defaultConfig, revision };
    try {
        const config: unknown = JSON.parse(config_json);
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
        return { config: normalizeConfigSnapshot({ config: config as AiConfig }).config, revision };
    } catch {
        throw new Error("读取模型配置失败，服务器返回了无效的配置");
    }
}

const repository = createModelConfigRepository({
    read: readModelConfig,
    write: async (config, expectedRevision) => {
        const { revision } = await cloudRequest<{ revision: number }>("/settings/models", {
            method: "PUT",
            body: { config_json: JSON.stringify(omitManagedBeefAPISecrets(config)), base_revision: expectedRevision },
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
