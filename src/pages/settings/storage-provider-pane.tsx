import { useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, App, Button, Input, Select, Switch } from "antd";
import { getActiveUserScope } from "@/lib/user-scope";
import {
    checkStorageProvider,
    emptyAliyunOSSStorageProviderConfig,
    emptyStorageProviderConfig,
    readStorageProviderConfig,
    saveStorageProviderConfig,
    type StorageProviderConfig,
} from "@/services/storage-provider";

export function StorageProviderPane() {
    const { message } = App.useApp();
    const [scope] = useState(getActiveUserScope);
    const [initial] = useState(() => {
        try {
            return { config: readStorageProviderConfig(), error: false };
        } catch {
            return { config: emptyAliyunOSSStorageProviderConfig, error: true };
        }
    });
    const [config, setConfig] = useState(initial.config);
    const [saved, setSaved] = useState(initial.config);
    const [verified, setVerified] = useState<StorageProviderConfig>();
    const [checking, setChecking] = useState(false);
    const [result, setResult] = useState<{ ok: boolean; message: string }>();
    const checkController = useRef<AbortController | null>(null);
    useEffect(() => () => checkController.current?.abort(), []);

    function updateConfig(value: StorageProviderConfig) {
        setResult(undefined);
        setVerified(undefined);
        setConfig(value);
    }

    function changeProvider(type: StorageProviderConfig["type"]) {
        if (type === config.type) return;
        const emptyConfig = type === "aliyun_oss" ? emptyAliyunOSSStorageProviderConfig : emptyStorageProviderConfig;
        updateConfig({ ...emptyConfig, enabled: config.enabled });
    }

    function saveConfig() {
        const value = saveStorageProviderConfig(config, scope);
        setSaved(value);
        setConfig(value);
        void message.success("存储提供者配置已保存");
    }

    async function check(saveAfter = false) {
        if (checkController.current || initial.error) return;
        const controller = new AbortController();
        checkController.current = controller;
        setChecking(true);
        setResult(undefined);
        try {
            if (scope !== getActiveUserScope()) throw new Error("工作区已切换，请重新打开存储设置");
            await checkStorageProvider(config, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
            if (controller.signal.aborted) return;
            setVerified(config);
            if (saveAfter) saveConfig();
            else setResult({ ok: true, message: "写入、读取和清理均已通过" });
        } catch (error) {
            if (!controller.signal.aborted) setResult({ ok: false, message: error instanceof DOMException && error.name === "TimeoutError" ? "验证存储连接超时" : error instanceof Error ? error.message : "验证存储连接失败" });
        } finally {
            checkController.current = null;
            if (!controller.signal.aborted) setChecking(false);
        }
    }

    const disabled = checking || initial.error;
    const verifyBeforeSaving = config.enabled && config !== saved && config !== verified;

    function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (disabled) return;
        if (verifyBeforeSaving) {
            void check(true);
            return;
        }
        setResult(undefined);
        try {
            saveConfig();
        } catch (error) {
            setResult({ ok: false, message: error instanceof Error ? error.message : "保存存储提供者失败" });
        }
    }

    return (
        <form className="settings-section storage-settings-block space-y-4" aria-label="存储提供者" onSubmit={save}>
            <div className="settings-pane-header"><h2>存储提供者</h2></div>
            <label className="flex items-center justify-between gap-4 text-sm">
                <span>启用存储提供者</span>
                <Switch aria-label="启用存储提供者" checked={config.enabled} disabled={disabled} onChange={(enabled) => updateConfig({ ...config, enabled })} />
            </label>
            <p className="text-sm leading-6 text-foreground/60">启用后，工作区新增素材、媒体处理产物和生成结果统一写入此存储。须填写本应用和生成服务均可访问的读取地址，持有链接的人可以读取文件。访问密钥保存在当前浏览器。</p>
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
                    <Input aria-required={config.enabled} value={config.public_base_url} placeholder="https://media.example.com" disabled={disabled} autoComplete="off" onChange={(event) => updateConfig({ ...config, public_base_url: event.target.value })} />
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
            {initial.error && <Alert showIcon type="error" title="无法读取当前工作区的存储配置" />}
            {result && <Alert showIcon type={result.ok ? "success" : "error"} title={result.message} />}
            <div className="flex flex-wrap gap-3">
                <Button type="primary" htmlType="submit" disabled={disabled}>{verifyBeforeSaving ? "验证并保存" : "保存配置"}</Button>
                <Button onClick={() => void check()} loading={checking} disabled={initial.error}>验证连接</Button>
            </div>
        </form>
    );
}
