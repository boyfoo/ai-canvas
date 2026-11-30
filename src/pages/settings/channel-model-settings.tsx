import { useState } from "react";
import { App, Button, Popconfirm, Tag } from "antd";
import { FlaskConical, Trash2 } from "lucide-react";
import { modelParameterError, type ModelProfile } from "@/lib/generation-parameters";
import { testChannelModelConnection } from "@/lib/model-connection-test";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { CAPABILITY_LABELS, configuredServiceModelProfile } from "@/lib/model-service-presets";
import { isBuiltinBeefAPIChannel, modelOptionName, type ModelChannel } from "@/stores/use-config-store";
import { currentModelConnectionReceipt, useModelConnectionTests } from "@/stores/use-model-connection-tests";

export function ChannelModelSettings({
    channel,
    protocols,
    canVerify = true,
    onRemove,
}: {
    channel: ModelChannel;
    protocols: ModelProtocolDefinition[];
    canVerify?: boolean;
    onRemove: (model: string) => void;
}) {
    const { message } = App.useApp();
    const { receipts, record } = useModelConnectionTests();
    const [testingModel, setTestingModel] = useState("");
    const managed = channel.scope === "system" || isBuiltinBeefAPIChannel(channel);

    async function runTest(modelChannel: ModelChannel, profile: ModelProfile) {
        const { model, protocol, capability } = profile;
        if (!canVerify || !protocol || testingModel) return;
        setTestingModel(model);
        try {
            const detail = await testChannelModelConnection(modelChannel, model, capability, protocol);
            record(modelChannel, model, { success: true, detail });
            message.success(detail);
        } catch (failure) {
            const detail = failure instanceof Error ? failure.message : "生成验证失败";
            record(modelChannel, model, { success: false, detail });
            message.error(detail);
        } finally {
            setTestingModel("");
        }
    }

    if (!channel.models.length) {
        return <p className="rounded-lg bg-surface-active p-5 text-center text-xs text-foreground/50">还没有启用模型。</p>;
    }

    return (
        <div className="space-y-1.5" aria-label="已启用模型">
            {channel.models.map((rawModel) => {
                const model = modelOptionName(rawModel);
                const profile = configuredServiceModelProfile(channel, model, protocols);
                const name = profile?.displayName?.trim() || model;
                const modelChannel = profile ? {
                    ...channel,
                    modelProfiles: [profile, ...(channel.modelProfiles || []).filter((item) => item.model !== model)],
                } : channel;
                const problem = profile?.protocol ? modelParameterError(modelChannel, profile) : "";
                const usable = Boolean(profile?.protocol) && !problem;
                const receipt = usable ? currentModelConnectionReceipt(receipts, modelChannel, model) : undefined;
                const status = !usable ? "待开发者配置" : receipt ? (receipt.success ? "生成验证通过" : "生成验证失败") : "未生成验证";
                return (
                    <div key={model} className="model-connection-model">
                        <div className="min-w-0 flex-1 basis-32">
                            <div className="truncate text-xs font-medium" title={model}>{name}</div>
                            {name !== model && <div className="mt-1 truncate text-xs text-foreground/50" title={model}>{model}</div>}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                {profile && <Tag className="!m-0">{CAPABILITY_LABELS[profile.capability]}</Tag>}
                                <span className="text-xs text-foreground/45" title={receipt?.detail}>{status}</span>
                            </div>
                            {problem && <p className="mt-1 text-xs text-destructive">{problem}</p>}
                        </div>
                        {profile && (
                            <Popconfirm
                                title="提交一次真实生成？"
                                description="费用由服务商收取，结果可在任务中心查看。"
                                okText="开始生成"
                                cancelText="取消"
                                disabled={!canVerify || !usable || Boolean(testingModel)}
                                onConfirm={() => void runTest(modelChannel, profile)}
                            >
                                <Button
                                    type="text"
                                    size="small"
                                    aria-label={`生成验证 ${name}`}
                                    icon={<FlaskConical size={13} />}
                                    loading={testingModel === model}
                                    disabled={!canVerify || !usable || Boolean(testingModel)}
                                >
                                    生成验证
                                </Button>
                            </Popconfirm>
                        )}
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
    );
}
