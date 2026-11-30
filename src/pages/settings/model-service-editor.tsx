import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Collapse, Form, Input, Select, Spin, Tabs } from "antd";
import { Check, KeyRound, Search } from "lucide-react";
import { ModelLogo } from "@/components/model-logo";
import { ChannelHeadersEditor, validateChannelHeaders } from "@/components/channel-headers-editor";
import { fetchPluginProviderCatalog } from "@/services/api/plugin-catalog";
import {
    ARK_BASE_URL,
    ARK_PLAN_BASE_URL,
    MODEL_SERVICE_PRESETS,
    configuredServiceModelCatalog,
    configuredServiceModelProfile,
    isTopazUpscaleChannel,
    modelProviderDefinition,
    serviceConnectionError,
    servicePresetFor,
    type ModelServicePresetId,
} from "@/lib/model-service-presets";
import { modelParameterError } from "@/lib/generation-parameters";
import { serviceCredentialGuide } from "@/lib/service-credentials";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { createModelChannel, isBuiltinBeefAPIChannel, type ModelChannel } from "@/stores/use-config-store";
import { ChannelModelSettings } from "./channel-model-settings";
import { ModelDirectTestModal } from "./model-direct-test-modal";
import "./model-service-editor.css";

type Props = { initial?: ModelChannel; onClose: () => void; onSave: (channel: ModelChannel) => Promise<void>; onDirtyChange?: (dirty: boolean) => void };

export function ModelServiceEditor({ initial, onClose, onSave, onDirtyChange }: Props) {
    const [draft, setDraft] = useState<ModelChannel>(() =>
        initial ? structuredClone(initial) : { ...createModelChannel({ provider_id: "compatible" }), name: "", baseUrl: "" },
    );
    const [tab, setTab] = useState(initial && !initial.models.length ? "models" : "connection");
    const [catalogOpen, setCatalogOpen] = useState(false);
    const [protocols, setProtocols] = useState<ModelProtocolDefinition[]>([]);
    const [protocolLoading, setProtocolLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [directTestOpen, setDirectTestOpen] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [query, setQuery] = useState("");
    const alive = useRef(true);
    const provider = modelProviderDefinition(draft);
    const ark = provider.id === "ark";
    const canUseSavedArk = !ark || Boolean(initial && !dirty && draft.hasApiKey);
    const managed = isBuiltinBeefAPIChannel(draft) || draft.scope === "system";
    const topaz = isTopazUpscaleChannel(draft);
    const profiles = managed || topaz
        ? draft.modelProfiles || []
        : draft.models.flatMap((model) => configuredServiceModelProfile(draft, model, protocols) ?? []);
    const configuredChannel = managed || topaz ? draft : { ...draft, models: profiles.map(({ model }) => model), modelProfiles: profiles };
    const credential = serviceCredentialGuide(configuredChannel, protocols);

    useEffect(() => {
        alive.current = true;
        void fetchPluginProviderCatalog("user.custom-channel")
            .then((items) => {
                if (alive.current) setProtocols(items);
            })
            .catch(() => {
                if (alive.current) setError("无法读取请求协议，请重新打开连接");
            })
            .finally(() => {
                if (alive.current) setProtocolLoading(false);
            });
        return () => {
            alive.current = false;
        };
    }, []);
    useEffect(() => {
        onDirtyChange?.(dirty || saving);
    }, [dirty, saving, onDirtyChange]);
    useEffect(() => {
        if (!dirty) return;
        const preventLoss = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", preventLoss);
        return () => window.removeEventListener("beforeunload", preventLoss);
    }, [dirty]);

    const patch = (value: Partial<ModelChannel>) => {
        setDraft((current) => ({ ...current, ...value }));
        setDirty(true);
        setError("");
    };
    const chooseProvider = (id: ModelServicePresetId) => {
        const definition = MODEL_SERVICE_PRESETS.find((item) => item.id === id)!;
        setDraft({
            ...createModelChannel({ id: draft.id, provider_id: id, apiFormat: definition.apiFormat }),
            name: definition.name,
            baseUrl: definition.baseUrl,
        });
        setCatalogOpen(false);
        setQuery("");
        setError("");
        setNotice("");
        setDirty(true);
    };
    const validateConnection = (requireCredential = true) => {
        const needsCredential = requireCredential && (ark || topaz || configuredChannel.models.length > 0);
        const problem = managed ? "" : serviceConnectionError(configuredChannel, { protocols, requireCredential: needsCredential }) || (!ark ? validateChannelHeaders(draft.headers) : "");
        if (problem) {
            setError(problem);
            setTab("connection");
        }
        return !problem;
    };
    const toggleModel = (id: string, enabled: boolean) => {
        if (managed || (enabled && !configuredServiceModelProfile(draft, id, protocols)?.protocol)) return;
        patch({ models: enabled ? [...new Set([...draft.models, id])] : draft.models.filter((model) => model !== id) });
    };
    const save = async () => {
        if (!validateConnection()) return;
        const invalid = profiles.find((profile) => !profile.protocol || modelParameterError(configuredChannel, profile));
        if (invalid) {
            setError(`${invalid.displayName || invalid.model} 的型号配置需要开发者修正`);
            setTab("models");
            return;
        }
        const resolvedModels = new Set(profiles.map(({ model }) => model));
        const savedDraft = {
            ...draft,
            provider_id: servicePresetFor(draft),
            modelProfiles: [...profiles, ...(draft.modelProfiles || []).filter((profile) => !resolvedModels.has(profile.model) && draft.models.includes(profile.model))],
            name: draft.name.trim() || provider.name,
            baseUrl: draft.baseUrl.trim().replace(/\/+$/, ""),
            apiKey: draft.apiKey.trim(),
            secretKey: draft.secretKey?.trim(),
        };
        setSaving(true);
        setError("");
        try {
            await onSave(savedDraft);
            if (alive.current) {
                setDraft(ark ? { ...savedDraft, apiKey: "", hasApiKey: true } : savedDraft);
                setDirty(false);
                setNotice("连接和模型配置已保存。");
            }
        } catch (failure) {
            if (alive.current) setError(failure instanceof Error ? failure.message : "保存失败");
        } finally {
            if (alive.current) setSaving(false);
        }
    };
    const visibleModels = configuredServiceModelCatalog(draft)
        .map((item) => ({ ...item, label: item.displayName || item.id }))
        .filter((item) => `${item.id} ${item.label}`.toLowerCase().includes(query.toLowerCase()));

    return (
        <section className="model-service-editor" aria-label={initial ? `编辑连接 ${initial.name}` : "添加连接"}>
            <div className="model-service-header">
                <div className="flex items-center gap-3">
                    <ModelLogo icon={provider.icon} size={26} />
                    <div>
                        <h2>{initial ? draft.name || "编辑连接" : "添加连接"}</h2>
                        <p className="mt-1 text-xs text-foreground/50">
                            {provider.name}
                            {dirty ? " · 有未保存更改" : ""}
                        </p>
                    </div>
                </div>
            </div>
            <div className="model-service-body" inert={saving}>
                <Tabs
                    activeKey={tab}
                    onChange={setTab}
                    animated={false}
                    items={[
                        {
                            key: "connection",
                            label: "连接信息",
                            children: (
                                <Form component="div" layout="vertical" requiredMark={false} className="model-service-fields" disabled={saving}>
                                    {!topaz && (
                                        <Form.Item label="提供商" tooltip="决定连接使用的接入规则、模型目录和扩展功能。不同账号可以分别添加连接。">
                                            <Select
                                                aria-label="提供商"
                                                value={servicePresetFor(draft)}
                                                disabled={Boolean(initial)}
                                                options={MODEL_SERVICE_PRESETS.map((item) => ({ value: item.id, label: item.name }))}
                                                onChange={chooseProvider}
                                            />
                                        </Form.Item>
                                    )}
                                    <Form.Item label="连接名称" tooltip="用于区分你的账号或服务，不会作为模型 ID 发送给服务商。">
                                        <Input
                                            id={`channel-${draft.id}-name`}
                                            aria-label="连接名称"
                                            value={draft.name}
                                            disabled={managed}
                                            placeholder="例如：我的创作账号"
                                            onChange={(event) => patch({ name: event.target.value })}
                                        />
                                    </Form.Item>
                                    {managed ? (
                                        <Alert
                                            type="info"
                                            showIcon
                                            title="此连接由账号服务管理"
                                            description="连接地址和凭证由账号服务维护，可以在模型管理中查看模型。"
                                        />
                                    ) : (
                                        <>
                                            <Form.Item label={credential.apiKeyLabel} tooltip={credential.apiKeyHelp || "用于向服务商验证身份。填写当前服务提供的密钥。"}>
                                                <Input.Password
                                                    id={`channel-${draft.id}-api-key`}
                                                    prefix={<KeyRound size={15} />}
                                                    aria-label={credential.apiKeyLabel}
                                                    autoComplete="new-password"
                                                    placeholder={draft.hasApiKey ? "已保存；填写以替换" : credential.apiKeyPlaceholder}
                                                    value={draft.apiKey}
                                                    onChange={(event) => patch({ apiKey: event.target.value })}
                                                />
                                            </Form.Item>
                                            {credential.secretKeyRequired && (
                                                <Form.Item label={credential.secretKeyLabel} tooltip={credential.secretKeyHelp || "与上面的访问密钥成对使用，用于请求签名。"}>
                                                    <Input.Password
                                                        id={`channel-${draft.id}-secret-key`}
                                                        aria-label={credential.secretKeyLabel}
                                                        autoComplete="new-password"
                                                        value={draft.secretKey}
                                                        onChange={(event) => patch({ secretKey: event.target.value })}
                                                    />
                                                </Form.Item>
                                            )}
                                            {ark ? <Form.Item label="接入方式">
                                                <Select
                                                    aria-label="火山方舟接入方式"
                                                    value={draft.baseUrl.trim().replace(/\/+$/, "")}
                                                    options={[{ value: ARK_BASE_URL, label: "方舟 API" }, { value: ARK_PLAN_BASE_URL, label: "Agent Plan" }]}
                                                    onChange={(baseUrl) => {
                                                        const changed = { ...draft, baseUrl };
                                                        const modelProfiles = draft.models.flatMap((model) => configuredServiceModelProfile(changed, model, protocols) ?? []);
                                                        const models = modelProfiles.map(({ model }) => model);
                                                        patch({ baseUrl, apiKey: "", hasApiKey: false, models, modelProfiles });
                                                        setCatalogOpen(false);
                                                        setQuery("");
                                                        const removed = draft.models.length - models.length;
                                                        setNotice(removed > 0 ? `当前接入方式不支持原来的 ${removed} 个模型。请填写对应的密钥并选择模型。` : "请填写当前接入方式对应的密钥。");
                                                    }}
                                                />
                                            </Form.Item> : <Form.Item label="服务地址" tooltip="模型服务的基础地址，例如 https://api.example.com/v1，不要填写具体的生成接口路径。">
                                                <Input
                                                    id={`channel-${draft.id}-base-url`}
                                                    aria-label="服务地址"
                                                    inputMode="url"
                                                    value={draft.baseUrl}
                                                    placeholder="https://api.example.com/v1"
                                                    onChange={(event) => patch({ baseUrl: event.target.value })}
                                                />
                                            </Form.Item>}
                                            {!ark && <Collapse
                                                ghost
                                                items={[
                                                    {
                                                        key: "advanced",
                                                        label: "高级连接设置",
                                                        children: (
                                                            <div>
                                                                {servicePresetFor(draft) === "compatible" && (
                                                                    <Form.Item label="接入格式" tooltip="决定此兼容服务使用的接口与鉴权格式。">
                                                                        <Select
                                                                            aria-label="服务接入格式"
                                                                            value={draft.apiFormat}
                                                                            options={[
                                                                                { value: "openai", label: "OpenAI 兼容" },
                                                                                { value: "gemini", label: "Gemini 原生" },
                                                                            ]}
                                                                            onChange={(apiFormat) => patch({ apiFormat })}
                                                                        />
                                                                    </Form.Item>
                                                                )}
                                                                <ChannelHeadersEditor value={draft.headers} onChange={(headers) => patch({ headers })} />
                                                            </div>
                                                        ),
                                                    },
                                                ]}
                                            />}
                                        </>
                                    )}
                                </Form>
                            ),
                        },
                        {
                            key: "models",
                            label: `模型管理${draft.models.length ? ` (${draft.models.length})` : ""}`,
                            children: (
                                <div className="model-service-models">
                                    <div className="model-service-catalog-header">
                                        <h3>已启用模型</h3>
                                        {!managed && !topaz && <Button disabled={protocolLoading || saving} onClick={() => { setCatalogOpen(true); setQuery(""); }}>选择模型</Button>}
                                    </div>
                                    {catalogOpen && !managed && !topaz && (
                                        <div className="mb-5 rounded-lg border border-[var(--workspace-border)] p-3">
                                            <Input
                                                aria-label="搜索模型目录"
                                                prefix={<Search size={14} />}
                                                placeholder="搜索模型目录"
                                                value={query}
                                                onChange={(event) => setQuery(event.target.value)}
                                                allowClear
                                            />
                                            <div className="model-service-catalog mt-3">
                                                {visibleModels.map((item) => (
                                                    <label key={item.id} className="model-service-model">
                                                        <Checkbox
                                                            disabled={saving || (!draft.models.includes(item.id) && !configuredServiceModelProfile(draft, item.id, protocols)?.protocol)}
                                                            checked={draft.models.includes(item.id)}
                                                            onChange={(event) => toggleModel(item.id, event.target.checked)}
                                                        />
                                                        <span>
                                                            <strong>{item.label}</strong>
                                                            {item.label !== item.id && <small>{item.id}</small>}
                                                        </span>
                                                    </label>
                                                ))}
                                                {!visibleModels.length && (
                                                    <p className="py-5 text-center text-xs text-foreground/50">{query.trim() ? "没有匹配的模型" : "此连接暂无开发者登记的模型"}</p>
                                                )}
                                            </div>
                                            <Button className="mt-2" type="text" size="small" onClick={() => setCatalogOpen(false)}>
                                                收起目录
                                            </Button>
                                        </div>
                                    )}
                                    {topaz ? (
                                        <p className="text-xs leading-6 text-foreground/55">
                                            已配置 {draft.models.length} 个超分接口，从图片或视频节点的「AI超分」中使用。
                                        </p>
                                    ) : protocolLoading ? (
                                        <Spin />
                                    ) : (
                                        <ChannelModelSettings
                                            channel={draft}
                                            protocols={protocols}
                                            canVerify={canUseSavedArk}
                                            onRemove={(model) => toggleModel(model, false)}
                                        />
                                    )}
                                </div>
                            ),
                        },
                    ]}
                />
            </div>
            {(error || notice || credential.conflict) && (
                <div className="model-service-feedback">
                    {(error || credential.conflict) && <Alert type="error" showIcon title={error || credential.conflict} />}
                    {notice && <Alert type="info" showIcon title={notice} />}
                </div>
            )}
            <div className="model-service-footer flex-wrap">
                <span>{dirty ? "更改尚未保存" : initial ? "配置已保存" : "连接尚未保存"}</span>
                <div>
                    <Button disabled={saving} onClick={onClose}>
                        取消
                    </Button>
                    {!managed && !topaz && <Button disabled={saving || !canUseSavedArk} title={ark ? "保存后由后端检查连接" : "使用当前填写的连接信息检查接口，无需先保存。"} onClick={() => { if (validateConnection(false)) setDirectTestOpen(true); }}>检查连接</Button>}
                    <Button type="primary" icon={<Check size={14} />} loading={saving} disabled={protocolLoading || !dirty} onClick={() => void save()}>
                        保存
                    </Button>
                </div>
            </div>
            {directTestOpen && <ModelDirectTestModal channel={draft} onClose={() => setDirectTestOpen(false)} />}
        </section>
    );
}
