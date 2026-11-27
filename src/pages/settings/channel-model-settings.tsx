import { useState } from "react";
import { App, Button, Collapse, Popconfirm, Select, Tag } from "antd";
import { FlaskConical, Trash2 } from "lucide-react";
import { ModelCapabilityEditor } from "@/components/model-capability-editor";
import { ModelProtocolBrowser } from "@/components/model-protocol-browser";
import { AppModal } from "@/components/ui/product/app-modal";
import { modelParameterError, type ModelProfile } from "@/lib/generation-parameters";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import { testChannelModelConnection } from "@/lib/model-connection-test";
import { modelProtocolDefinition, type ModelProtocolDefinition } from "@/lib/model-protocols";
import { CAPABILITY_LABELS, modelProviderDefinition, providerPresetModelProfile, serviceModelProfile } from "@/lib/model-service-presets";
import { signatureCredentialHint } from "@/lib/service-credentials";
import { isBuiltinBeefAPIChannel, modelOptionName, type ModelChannel } from "@/stores/use-config-store";
import { currentModelConnectionReceipt, useModelConnectionTests } from "@/stores/use-model-connection-tests";

export function ChannelModelSettings({
    channel,
    protocols,
    onChange,
    onRemove,
}: {
    channel: ModelChannel;
    protocols: ModelProtocolDefinition[];
    onChange: (profile: ModelProfile) => void;
    onRemove: (model: string) => void;
}) {
    const { message } = App.useApp();
    const { receipts, record } = useModelConnectionTests();
    const [testingModel, setTestingModel] = useState("");
    const [editing, setEditing] = useState<ModelProfile | null>(null);
    const provider = modelProviderDefinition(channel);
    const { createProfile, families } = provider;
    const managedChannel = channel.scope === "system" || isBuiltinBeefAPIChannel(channel);

    async function runTest(profile: ModelProfile) {
        const { model, protocol, capability } = profile;
        if (!protocol || testingModel) return;
        setTestingModel(model);
        try {
            const detail = await testChannelModelConnection(channel, model, capability, protocol);
            record(channel, model, { success: true, detail });
            message.success(detail);
        } catch (failure) {
            const detail = failure instanceof Error ? failure.message : "生成验证失败";
            record(channel, model, { success: false, detail });
            message.error(detail);
        } finally {
            setTestingModel("");
        }
    }

    function patchEditing(patch: Partial<ModelProfile>) {
        setEditing((current) => current && { ...current, ...patch });
    }

    if (!channel.models.length) {
        return <p className="rounded-lg bg-surface-active p-5 text-center text-xs text-foreground/50">还没有启用模型，请从目录选择或手动添加。</p>;
    }
    return (
        <>
            <div className="space-y-1.5" aria-label="已启用模型">
                {channel.models.map((rawModel) => {
                    const model = modelOptionName(rawModel);
                    const profile = serviceModelProfile(channel, { id: model }, protocols);
                    const name = profile.displayName || model;
                    const preset = providerPresetModelProfile(channel, model);
                    const presetMismatch = preset && preset.provider_model_family !== profile.provider_model_family;
                    const managed = managedChannel || Boolean(profile.logicalModelId || profile.videoCapabilitiesVersion || profile.imageCapabilitiesVersion);
                    const canEdit = !managed && (!provider.fixedProtocol || Boolean(families && !preset));
                    const error = modelParameterError(channel, profile);
                    const receipt = currentModelConnectionReceipt(receipts, channel, model);
                    const status = !profile.protocol ? "待配置协议" : receipt ? (receipt.success ? "生成验证通过" : "生成验证失败") : "未生成验证";
                    return (
                        <div key={model} className="model-connection-model">
                            <div className="min-w-0 flex-1 basis-32">
                                <div className="truncate text-xs font-medium" title={model}>{name}</div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    <Tag className="!m-0">{CAPABILITY_LABELS[profile.capability]}</Tag>
                                    <span className="text-xs text-foreground/45" title={receipt?.detail}>{status}</span>
                                </div>
                                {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
                            </div>
                            {canEdit && (
                                <Button type="text" size="small" disabled={Boolean(testingModel)} aria-label={`编辑模型 ${name}`} onClick={() => setEditing(profile)}>
                                    编辑
                                </Button>
                            )}
                            {!managed && error && (
                                <Button type="text" size="small" disabled={Boolean(testingModel)} onClick={() => onChange({
                                    ...profile,
                                    ...(presetMismatch ? preset : {}),
                                    generationDefaults: {},
                                    defaultOptions: {},
                                })}>
                                    {presetMismatch ? "恢复预置接入" : "恢复推荐参数"}
                                </Button>
                            )}
                            <Popconfirm
                                title="提交一次真实生成？"
                                description="费用由服务商收取，结果可在任务中心查看。"
                                okText="开始生成"
                                cancelText="取消"
                                disabled={!profile.protocol || Boolean(error || testingModel)}
                                onConfirm={() => void runTest(profile)}
                            >
                                <Button
                                    type="text"
                                    size="small"
                                    aria-label={`生成验证 ${name}`}
                                    icon={<FlaskConical size={13} />}
                                    loading={testingModel === model}
                                    disabled={!profile.protocol || Boolean(error || (testingModel && testingModel !== model))}
                                >
                                    生成验证
                                </Button>
                            </Popconfirm>
                            {!managed && (
                                <Button
                                    type="text"
                                    size="small"
                                    className="model-connection-model-remove"
                                    disabled={Boolean(testingModel)}
                                    aria-label={`停用模型 ${name}`}
                                    icon={<Trash2 size={13} />}
                                    onClick={() => onRemove(rawModel)}
                                />
                            )}
                        </div>
                    );
                })}
            </div>
            {editing && (
                <AppModal
                    open
                    title="编辑模型"
                    okText="应用"
                    cancelText="取消"
                    okButtonProps={{ disabled: !editing.protocol }}
                    onCancel={() => setEditing(null)}
                    onOk={() => {
                        onChange(editing);
                        setEditing(null);
                    }}
                >
                    <div className="space-y-4">
                        <p className="break-all text-sm font-medium">{editing.displayName || editing.model}</p>
                        {createProfile && families ? (
                            <Select
                                aria-label="模型系列"
                                className="w-full"
                                value={editing.provider_model_family}
                                options={families}
                                onChange={(family) => patchEditing({
                                    ...createProfile(editing.model, family),
                                    generationDefaults: {},
                                    defaultOptions: {},
                                })}
                            />
                        ) : (
                            <>
                                <label className="block space-y-1.5 text-xs">
                                    <span>模型类型</span>
                                    <Select
                                        aria-label="模型类型"
                                        className="w-full"
                                        value={editing.capability}
                                        options={Object.entries(CAPABILITY_LABELS).map(([value, label]) => ({ value, label }))}
                                        onChange={(capability) => patchEditing({
                                            capability,
                                            protocol: undefined,
                                            authType: undefined,
                                            capabilityConfig: undefined,
                                            generationDefaults: {},
                                            defaultOptions: {},
                                        })}
                                    />
                                </label>
                                <ModelProtocolBrowser
                                    value={editing.protocol || ""}
                                    protocols={protocols}
                                    capability={editing.capability}
                                    onChange={(protocol) => patchEditing({
                                        protocol,
                                        authType: modelProtocolDefinition(protocol, protocols)?.authType,
                                        capabilityConfig: defaultModelCapabilityConfig(protocol, editing.model),
                                        generationDefaults: {},
                                        defaultOptions: {},
                                    })}
                                />
                                {editing.protocol && <p className="text-xs text-foreground/50">{signatureCredentialHint(modelProtocolDefinition(editing.protocol, protocols)?.authType)}</p>}
                                {provider.id === "compatible" && editing.protocol && editing.capability !== "audio" && (
                                    <Collapse
                                        ghost
                                        items={[{
                                            key: "capability",
                                            label: "自定义模型能力",
                                            children: (
                                                <ModelCapabilityEditor
                                                    capability={editing.capability}
                                                    model={editing.model}
                                                    protocol={editing.protocol}
                                                    value={editing.capabilityConfig || defaultModelCapabilityConfig(editing.protocol, editing.model)}
                                                    onChange={(capabilityConfig) => patchEditing({ capabilityConfig, generationDefaults: {} })}
                                                />
                                            ),
                                        }]}
                                    />
                                )}
                            </>
                        )}
                    </div>
                </AppModal>
            )}
        </>
    );
}
