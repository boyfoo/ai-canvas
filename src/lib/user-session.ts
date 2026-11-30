import { localForageStorage } from "@/lib/localforage-storage";
import { scopedLocalStorage, setActiveUserScope } from "@/lib/user-scope";
import { CANVAS_HISTORY_STORE_KEY, useCanvasHistoryStore } from "@/stores/canvas/use-canvas-history-store";
import { CANVAS_STORE_KEY, flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { ASSET_STORE_KEY, flushAssetStorePersistence, useAssetStore } from "@/stores/use-asset-store";
import { defaultConfig, isSystemProxyBaseUrl, normalizeConfigSnapshot, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { CREATION_PREFERENCES_STORE_KEY, useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { PLUGIN_STORE_KEY, usePluginStore } from "@/stores/use-plugin-store";
import { useUserStore } from "@/stores/use-user-store";
import { withGenerationConsumersPaused } from "@/services/generation-consumer-lifecycle";
import { hydrateModelConfig } from "@/services/model-config-repository";
import { hydrateStorageProviderConfig } from "@/services/storage-provider";

export type CloudAccount = { id: number; username: string };

export async function applyUserSession(account: CloudAccount, signal?: AbortSignal) {
    // Drain old result writers before changing the persistence namespace or stores.
    return withGenerationConsumersPaused(() => hydrateAccountStores(account, signal));
}

async function hydrateAccountStores(account: CloudAccount, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const scope = `cloud:${account.id}`;
    useUserStore.getState().setHydrated(false);

    await Promise.all([flushCanvasStorePersistence(), flushAssetStorePersistence()]);
    signal?.throwIfAborted();
    setActiveUserScope(scope);

    const [persistedCanvas, persistedCanvasHistory, persistedAssets, persistedPlugins] = await Promise.all([
        localForageStorage.getItem(CANVAS_STORE_KEY),
        localForageStorage.getItem(CANVAS_HISTORY_STORE_KEY),
        localForageStorage.getItem(ASSET_STORE_KEY),
        localForageStorage.getItem(PLUGIN_STORE_KEY),
    ]);
    const persistedCreationPreferences = scopedLocalStorage.getItem(CREATION_PREFERENCES_STORE_KEY);

    usePluginStore.setState({ hydrated: false, runtimeStatuses: {}, pluginStates: {} });
    useUserStore.getState().setUser({ id: scope, username: account.username, displayName: "云端工作区", role: "user", status: "active" });

    await Promise.all([
        useCanvasStore.persist.rehydrate(),
        useCanvasHistoryStore.persist.rehydrate(),
        useAssetStore.persist.rehydrate(),
        usePluginStore.persist.rehydrate(),
        useCreationPreferencesStore.persist.rehydrate(),
    ]);

    // Zustand keeps the previous in-memory value when a scoped snapshot is absent.
    if (!persistedCanvas) useCanvasStore.setState({ projects: [] });
    if (!persistedCanvasHistory) useCanvasHistoryStore.setState({ deletedProjects: [] });
    if (!persistedAssets) useAssetStore.setState({ assets: [] });
    if (!persistedPlugins) usePluginStore.setState({ installations: [], runtimeStatuses: {}, pluginStates: {} });
    if (!persistedCreationPreferences) useCreationPreferencesStore.setState({ preferences: {} });

    signal?.throwIfAborted();
    const [model] = await Promise.all([hydrateModelConfig(signal), hydrateStorageProviderConfig(scope, signal)]);
    signal?.throwIfAborted();
    useConfigStore.getState().replaceConfig(localWorkspaceConfig(model.config));
    useUserStore.getState().setHydrated(true);
}

/** Strip legacy hosted channel snapshots before local provider config is used. */
export function localWorkspaceConfig(config: AiConfig): AiConfig {
    return normalizeConfigSnapshot({
        config: {
            ...config,
            channels: config.channels.filter((channel) => channel.scope !== "system" && !isSystemProxyBaseUrl(channel.baseUrl)),
            runningHub: { ...defaultConfig.runningHub },
        },
    }).config;
}
