import { useEffect, useRef, useState, type FormEvent } from "react";
import { Alert, App, Button, Input, Switch } from "antd";
import { getActiveUserScope } from "@/lib/user-scope";
import {
    checkStorageProvider, emptyStorageProviderConfig, readStorageProviderConfig, saveStorageProviderConfig,
    type StorageProviderConfig,
} from "@/services/storage-provider";

const fields = [
    ["write_endpoint", "存储桶写入地址", "https://account.r2.cloudflarestorage.com/bucket"],
    ["public_base_url", "文件读取地址", "https://media.example.com"],
    ["region", "区域", "例如 auto 或 us-east-1"],
    ["access_key_id", "Access Key ID", ""],
] as const;

export function StorageProviderPane() {
    const { message } = App.useApp();
    const [scope] = useState(getActiveUserScope);
    const [initial] = useState(() => {
        try {
            return { config: readStorageProviderConfig(), error: false };
        } catch {
            return { config: emptyStorageProviderConfig, error: true };
        }
    });
    const [config, setConfig] = useState(initial.config);
    const [saved, setSaved] = useState(initial.config);
    const [verified, setVerified] = useState<StorageProviderConfig>();
    const [checking, setChecking] = useState(false);
    const [result, setResult] = useState<{ ok: boolean; message: string }>();
    const checkController = useRef<AbortController | null>(null);
    useEffect(() => () => checkController.current?.abort(), []);

    function patch(update: Partial<StorageProviderConfig>) {
        setResult(undefined);
        setConfig((value) => ({ ...value, ...update }));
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
                <span>启用 S3 兼容对象存储</span>
                <Switch checked={config.enabled} disabled={disabled} onChange={(enabled) => patch({ enabled })} />
            </label>
            <p className="text-sm leading-6 text-foreground/60">启用后，工作区新增素材、媒体处理产物和生成结果统一写入此存储。读取地址须允许浏览器和生成服务访问，持有链接的人可以读取文件。访问密钥保存在当前浏览器。</p>
            <div className="grid min-w-0 gap-4 md:grid-cols-2">
                {fields.map(([key, label, placeholder]) => (
                    <label key={key} className="block min-w-0 space-y-2 text-sm">
                        <span>{label}</span>
                        <Input value={config[key]} placeholder={placeholder} disabled={disabled} autoComplete="off" onChange={(event) => patch({ [key]: event.target.value })} />
                    </label>
                ))}
                <label className="block min-w-0 space-y-2 text-sm">
                    <span>Secret Access Key</span>
                    <Input.Password aria-label="Secret Access Key" value={config.secret_access_key} autoComplete="new-password" disabled={disabled} onChange={(event) => patch({ secret_access_key: event.target.value })} />
                </label>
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
