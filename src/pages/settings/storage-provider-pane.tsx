import { useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, App, Button, Input, Select } from "antd";
import { getActiveUserScope } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import {
    checkStorageProvider,
    emptyAliyunOSSStorageProviderConfig,
    emptyStorageProviderConfig,
    hydrateStorageProviderConfig,
    readStorageProviderSettings,
    saveStorageProviderConfig,
    type StorageProviderConfig,
} from "@/services/storage-provider";

type StorageSettingsAction = "checking" | "saving" | "loading";

export function StorageProviderPane() {
    const { message } = App.useApp();
    const [scope] = useState(getActiveUserScope);
    const [saved, setSaved] = useState(() => readStorageProviderSettings(scope));
    const [config, setConfig] = useState(saved?.config ?? emptyAliyunOSSStorageProviderConfig);
    const [verified, setVerified] = useState<StorageProviderConfig>();
    const [action, setAction] = useState<StorageSettingsAction>();
    const [conflict, setConflict] = useState(false);
    const [result, setResult] = useState<{ ok: boolean; message: string }>();
    const activeOperation = useRef<AbortController | null>(null);
    useEffect(() => () => activeOperation.current?.abort(), []);

    function updateConfig(value: StorageProviderConfig) {
        setResult(undefined);
        setVerified(undefined);
        setConfig(value);
    }

    function changeProvider(type: StorageProviderConfig["type"]) {
        if (type === config.type) return;
        const emptyConfig = type === "aliyun_oss" ? emptyAliyunOSSStorageProviderConfig : emptyStorageProviderConfig;
        updateConfig({ ...emptyConfig });
    }

    async function runAction(nextAction: StorageSettingsAction, run: (signal: AbortSignal) => Promise<void>) {
        if (activeOperation.current) return;
        const controller = new AbortController();
        activeOperation.current = controller;
        setAction(nextAction);
        setResult(undefined);
        try {
            if (scope !== getActiveUserScope()) throw new Error("工作区已切换，请重新打开存储设置");
            await run(controller.signal);
        } catch (error) {
            if (controller.signal.aborted) return;
            const changedElsewhere = nextAction === "saving" && error instanceof ApiError && error.status === 409;
            if (changedElsewhere) setConflict(true);
            setResult({
                ok: false,
                message: changedElsewhere
                    ? "存储配置已在其他页面更新。请读取已保存配置后重新编辑。"
                    : error instanceof DOMException && error.name === "TimeoutError"
                        ? "存储设置操作超时，请重试"
                        : error instanceof Error ? error.message : "存储设置操作失败",
            });
        } finally {
            activeOperation.current = null;
            if (!controller.signal.aborted) setAction(undefined);
        }
    }

    const disabled = Boolean(action) || !saved;
    const dirty = config !== saved?.config;
    const verifyBeforeSaving = dirty && config !== verified;

    function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (disabled || !saved || !dirty || conflict) return;
        void runAction("saving", async (signal) => {
            if (verifyBeforeSaving) {
                await checkStorageProvider(config, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
                signal.throwIfAborted();
                setVerified(config);
            }
            const next = await saveStorageProviderConfig(config, scope, saved.revision, signal);
            setSaved(next);
            setConfig(next.config ?? emptyAliyunOSSStorageProviderConfig);
            void message.success("存储提供者配置已保存");
        });
    }

    function check() {
        void runAction("checking", async (signal) => {
            await checkStorageProvider(config, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
            signal.throwIfAborted();
            setVerified(config);
            setResult({ ok: true, message: "写入、读取和清理均已通过" });
        });
    }

    function reload() {
        void runAction("loading", async (signal) => {
            const next = await hydrateStorageProviderConfig(scope, signal);
            setSaved(next);
            setConfig(next.config ?? emptyAliyunOSSStorageProviderConfig);
            setVerified(undefined);
            setConflict(false);
        });
    }

    return (
        <form className="settings-section storage-settings-block space-y-4" aria-label="存储提供者" onSubmit={save}>
            <div className="settings-pane-header"><h2>存储提供者</h2></div>
            <p className="text-sm leading-6 text-foreground/60">工作区上传的素材、媒体处理产物和生成文件使用此存储。请填写应用和生成服务均可访问的读取地址。配置会加密保存到工作区数据库。</p>
            <div className="grid min-w-0 gap-4 md:grid-cols-2">
                <label htmlFor="storage-provider-type" className="block min-w-0 space-y-2 text-sm">
                    <span>存储厂商</span>
                    <Select<StorageProviderConfig["type"]>
                        id="storage-provider-type"
                        className="w-full"
                        value={config.type}
                        disabled={disabled}
                        options={[
                            { value: "aliyun_oss", label: "阿里云 OSS" },
                            { value: "s3", label: "S3 兼容对象存储" },
                        ]}
                        onChange={changeProvider}
                    />
                </label>
                {config.type === "aliyun_oss" ? (
                    <div className="min-w-0 space-y-2 text-sm">
                        <label className="block space-y-2">
                            <span>存储桶名称</span>
                            <Input aria-describedby="storage-provider-oss-bucket-help" value={config.bucket} placeholder="例如 my-canvas-assets" disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, bucket: event.target.value })} />
                        </label>
                        <p id="storage-provider-oss-bucket-help" className="text-foreground/60">默认写入地址由存储桶名称和地域生成。</p>
                    </div>
                ) : (
                    <label className="block min-w-0 space-y-2 text-sm">
                        <span>存储桶写入地址</span>
                        <Input value={config.write_endpoint} placeholder="https://account.r2.cloudflarestorage.com/bucket" disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, write_endpoint: event.target.value })} />
                    </label>
                )}
                <label className="block min-w-0 space-y-2 text-sm">
                    <span>{config.type === "aliyun_oss" ? "地域" : "区域"}</span>
                    <Input value={config.region} placeholder={config.type === "aliyun_oss" ? "例如 cn-hangzhou" : "例如 auto 或 us-east-1"} disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, region: event.target.value })} />
                </label>
                {config.type === "aliyun_oss" && (
                    <div className="min-w-0 space-y-2 text-sm">
                        <label className="block space-y-2">
                            <span>存储桶绑定的写入域名（选填）</span>
                            <Input
                                aria-describedby="storage-provider-oss-endpoint-help"
                                value={config.write_endpoint}
                                placeholder="https://oss-upload.example.com"
                                disabled={disabled}
                                autoComplete="off"
                                onChange={(event) => updateConfig({ ...config, write_endpoint: event.target.value })}
                            />
                        </label>
                        <p id="storage-provider-oss-endpoint-help" className="text-foreground/60">默认域名限制写入时，请在 OSS 控制台为存储桶绑定自定义域名，并填写支持写入的 HTTPS 域名根地址。</p>
                    </div>
                )}
                <label className="block min-w-0 space-y-2 text-sm">
                    <span>文件读取地址</span>
                    <Input aria-required value={config.public_base_url} placeholder="https://media.example.com" disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, public_base_url: event.target.value })} />
                </label>
                <label className="block min-w-0 space-y-2 text-sm">
                    <span>Access Key ID</span>
                    <Input value={config.access_key_id} disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, access_key_id: event.target.value })} />
                </label>
                <label className="block min-w-0 space-y-2 text-sm">
                    <span>Secret Access Key</span>
                    <Input.Password aria-label="Secret Access Key" value={config.secret_access_key} autoComplete="new-password" disabled={disabled} onChange={(event) => updateConfig({ ...config, secret_access_key: event.target.value })} />
                </label>
                {config.type === "aliyun_oss" && (
                    <label className="block min-w-0 space-y-2 text-sm">
                        <span>Security Token（可选）</span>
                        <Input.Password aria-label="Security Token（可选）" value={config.security_token} placeholder="使用 STS 临时凭证时填写" autoComplete="new-password" disabled={disabled} onChange={(event) => updateConfig({ ...config, security_token: event.target.value })} />
                    </label>
                )}
            </div>
            {!saved || conflict ? (
                <Alert
                    showIcon
                    type="error"
                    title={result?.message || (conflict ? "存储配置已在其他页面更新" : "无法读取当前工作区的存储配置")}
                    action={<Button loading={action === "loading"} onClick={reload}>读取已保存配置</Button>}
                />
            ) : result && <Alert showIcon type={result.ok ? "success" : "error"} title={result.message} />}
            <div className="flex flex-wrap gap-3">
                <Button type="primary" htmlType="submit" loading={action === "saving"} disabled={disabled || !dirty || conflict}>{verifyBeforeSaving ? "验证并保存" : "保存配置"}</Button>
                <Button onClick={check} loading={action === "checking"} disabled={disabled}>验证连接</Button>
            </div>
        </form>
    );
}
