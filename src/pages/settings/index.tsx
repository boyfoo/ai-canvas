import { Alert, App, Button, ConfigProvider, type ThemeConfig } from "antd";
import { ArrowLeft } from "lucide-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { ChannelSettingsPane, channelValidationError, focusInvalidChannelField, isChannelReady } from "./channel-settings-pane";
import { ModelDefaultGrid } from "./model-default-grid";
import DiagnosticsPanel from "./diagnostics-panel";
import { DepthComponentsPanel } from "@/components/depth-components-panel";
import { StorageProviderPane } from "./storage-provider-pane";
import { PageHeader } from "@/components/layout/workspace-page";
import { flushModelConfig, getModelConfigPersistenceState, requireModelConfigSaved, subscribeModelConfigPersistence } from "@/services/model-config-repository";

type ConfigSectionKey = "channels" | "models" | "storage" | "diagnostics";

// 只收敛设置表单的常态边框；焦点与校验状态继续交给现有 AntD 主题。
const settingsTheme: ThemeConfig = {
    token: { boxShadowSecondary: "var(--elevation-overlay)" },
    components: {
        Input: { colorBorder: "var(--workspace-border)", hoverBorderColor: "var(--workspace-border-strong)", activeBorderColor: "var(--control-focus-ring)" },
        InputNumber: { colorBorder: "var(--workspace-border)", hoverBorderColor: "var(--workspace-border-strong)", activeBorderColor: "var(--control-focus-ring)" },
        Select: { colorBorder: "var(--workspace-border)", hoverBorderColor: "var(--workspace-border-strong)", activeBorderColor: "var(--control-focus-ring)" },
    },
};

export function isConfigSection(value: string | null): value is ConfigSectionKey {
    return value === "channels" || value === "models" || value === "storage" || value === "diagnostics";
}

export default function SettingsPage() {
    const { message, modal } = App.useApp();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const requestedSection = searchParams.get("section");
    const customChannelsEnabled = useUserStore((state) => state.features.customChannelsEnabled);
    const initialSection = isConfigSection(requestedSection) ? requestedSection : "channels";
    const [activeTab, setActiveTab] = useState<ConfigSectionKey>(initialSection);
    const [connectionEditing, setConnectionEditing] = useState(false);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const modelPersistence = useSyncExternalStore(subscribeModelConfigPersistence, getModelConfigPersistenceState, getModelConfigPersistenceState);
    const shouldPromptContinue = searchParams.get("continue") === "1";
    const userChannels = config.channels.filter((channel) => channel.scope !== "system");
    useLayoutEffect(() => {
        document.body.classList.add("app-settings-overlays");
        return () => document.body.classList.remove("app-settings-overlays");
    }, []);

    useEffect(() => {
        setActiveTab(isConfigSection(requestedSection) ? requestedSection : "channels");
    }, [requestedSection]);

    const selectSection = (section: ConfigSectionKey) => {
        if (connectionEditing && section !== "channels" && section !== "diagnostics") {
            message.warning("请先保存或取消当前连接的更改");
            return;
        }
        setActiveTab(section);
        const next = new URLSearchParams(searchParams);
        next.set("section", section);
        setSearchParams(next, { replace: true });
    };

    const finishConfig = async () => {
        if (connectionEditing) { message.warning("请先保存或取消当前连接的更改"); return; }
        const invalidChannel = customChannelsEnabled ? userChannels.find((channel) => channelValidationError(channel)) : undefined;
        if (invalidChannel) {
            selectSection("channels");
            message.warning(`${invalidChannel.name || "未命名连接"}：${channelValidationError(invalidChannel)}`);
            focusInvalidChannelField(invalidChannel);
            return;
        }
        if (!effectiveConfig.channels.some(isChannelReady)) {
            selectSection("channels");
            message.error(customChannelsEnabled ? (shouldPromptContinue ? "请先完成至少一个连接的 Base URL、API Key 和模型配置" : "当前没有可用连接，请先完成连接信息和模型配置") : "当前没有可用的系统模型，请联系管理员配置系统连接");
            return;
        }
        try {
            await requireModelConfigSaved();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "模型配置未能保存");
            return;
        }
        message.success("配置已保存，正在返回创作页面");
        navigate(-1);
    };

    const reloadModelConfig = () => {
        modal.confirm({
            title: "重新加载模型配置？",
            content: "本页未保存的模型更改将丢失，接下来会读取最新配置。",
            okText: "重新加载",
            cancelText: "取消",
            onOk: () => window.location.reload(),
        });
    };

    const panes: Record<Exclude<ConfigSectionKey, "diagnostics">, ReactNode> = {
        channels: (
            <SettingsPane>
                <ChannelSettingsPane onEditingChange={setConnectionEditing} onOpenDiagnostics={() => selectSection("diagnostics")} />
            </SettingsPane>
        ),
        storage: (
            <SettingsPane>
                <PageHeader title="存储设置" />
                <div className="storage-settings-sections">
                    <StorageProviderPane />
                    <section className="settings-section storage-settings-block space-y-4" aria-label="深度捕捉组件">
                        <div className="settings-pane-header"><h2>深度捕捉组件</h2></div>
                        <DepthComponentsPanel />
                    </section>
                </div>
            </SettingsPane>
        ),
        models: (
            <SettingsPane>
                <div className="settings-pane-header">
                    <div className="min-w-0">
                        <h2>默认模型</h2>
                        <p>选择新建内容和助手默认使用的模型。</p>
                    </div>
                </div>
                <div className="settings-section">
                            <ModelDefaultGrid config={effectiveConfig} onChange={(key, model) => updateConfig(key, model)} onOpenChannels={customChannelsEnabled ? () => selectSection("channels") : undefined} />
                </div>
            </SettingsPane>
        ),
    };

    return (
        <ConfigProvider theme={settingsTheme}>
        <main className="settings-page app-workspace-page app-user-workspace app-section-page flex h-full min-h-0 flex-col text-foreground">
            <nav className="flex shrink-0 flex-wrap gap-2 border-b border-[var(--workspace-border)] px-4 py-3 sm:px-6" aria-label="设置导航">
                {([{ key: "channels", label: "连接管理" }, { key: "models", label: "默认模型" }, { key: "storage", label: "存储设置" }] as const).map(item => {
                    const selected = (activeTab === "diagnostics" ? "channels" : activeTab) === item.key;
                    return <Button key={item.key} type={selected ? "primary" : "text"} aria-current={selected ? "page" : undefined} disabled={connectionEditing && !selected} onClick={() => selectSection(item.key)}>{item.label}</Button>;
                })}
            </nav>
                {shouldPromptContinue ? <div className="settings-topbar shrink-0">
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                        {shouldPromptContinue ? <>
                        <Button disabled={connectionEditing} icon={<ArrowLeft className="size-4" />} onClick={() => navigate(-1)}>返回创作</Button>
                        <Button disabled={connectionEditing} loading={modelPersistence.status === "saving"} type="primary" onClick={() => void finishConfig()}>完成并返回</Button>
                        </> : null}
                    </div>
                </div> : null}
            <div className="settings-library-frame flex min-h-0 flex-1 flex-col md:flex-row">
                <section className="settings-content flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="app-workspace-scroll app-section-page-content min-h-0 flex-1 overflow-y-auto overscroll-contain">
                        <div className="settings-pane-root mx-auto w-full max-w-none">
                            {activeTab !== "storage" && (modelPersistence.status === "error" || modelPersistence.status === "conflict") && (
                                <Alert
                                    className="mb-4"
                                    type={modelPersistence.status === "conflict" ? "warning" : "error"}
                                    showIcon
                                    title={modelPersistence.error}
                                    action={modelPersistence.status === "conflict"
                                        ? <Button size="small" onClick={reloadModelConfig}>重新加载</Button>
                                        : <Button size="small" onClick={() => void flushModelConfig()}>重试保存</Button>}
                                />
                            )}
                            {panes[activeTab === "diagnostics" ? "channels" : activeTab]}
                        </div>
                    </div>
                </section>
            </div>
            <DiagnosticsPanel
                open={activeTab === "diagnostics"}
                onClose={() => selectSection("channels")}
                taskId={searchParams.get("taskId") || undefined}
                projectId={searchParams.get("projectId") || undefined}
            />
        </main>
        </ConfigProvider>
    );
}

function SettingsPane({ children, fill = false }: { children: ReactNode; fill?: boolean }) {
    return <div className={fill ? "settings-pane h-full" : "settings-pane"}>{children}</div>;
}
