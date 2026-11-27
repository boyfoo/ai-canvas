import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Alert, Button, Card, Form, Input } from "antd";

import { FullScreenLoader } from "@/components/ui/aceternity/full-screen-loader";
import { WorkspaceErrorState } from "@/components/layout/workspace-state";
import { appPathname } from "@/lib/app-routing";
import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { applyUserSession, type CloudAccount } from "@/lib/user-session";
import { commitModelConfig, flushModelConfig } from "@/services/model-config-repository";
import { useConfigStore } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { cloudRequest, loginCloudWorkspace } from "@/services/canvas-cloud-client";

type CloudLogin = { username: string; password: string };

export function WorkspaceBootstrapHydrator({ children }: { children: ReactNode }) {
    const [account, setAccount] = useState<CloudAccount | null>();
    const [sessionError, setSessionError] = useState("");
    const [loginError, setLoginError] = useState("");
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        void cloudRequest<{ user: CloudAccount }>("/session", { signal: controller.signal }).then(({ user }) => {
            if (!controller.signal.aborted) setAccount(user);
        }).catch((error: unknown) => {
            if (controller.signal.aborted) return;
            if (error && typeof error === "object" && "status" in error && error.status === 401) setAccount(null);
            else setSessionError(error instanceof Error ? error.message : "无法连接云端画布服务");
        });
        return () => controller.abort();
    }, []);

    async function login(values: CloudLogin) {
        setBusy(true);
        setLoginError("");
        try {
            setAccount(await loginCloudWorkspace(values));
        } catch (error) {
            setLoginError(error instanceof Error ? error.message : "登录失败");
        } finally {
            setBusy(false);
        }
    }

    if (sessionError) return <WorkspaceErrorState title="云端工作区无法打开" description={sessionError} onRetry={() => window.location.reload()} />;
    if (account === undefined) return <FullScreenLoader label="正在连接云端工作区" />;
    if (account) return <WorkspaceSessionHydrator account={account}>{children}</WorkspaceSessionHydrator>;
    return (
        <main className="grid min-h-dvh place-items-center p-4">
            <Card className="w-full max-w-sm" title="登录云端工作区">
                <Form<CloudLogin> layout="vertical" onFinish={login} requiredMark={false}>
                    <Form.Item name="username" label="账号" rules={[{ required: true, message: "请输入账号" }]}>
                        <Input autoComplete="username" maxLength={128} />
                    </Form.Item>
                    <Form.Item name="password" label="密码" rules={[{ required: true, message: "请输入密码" }]}>
                        <Input.Password autoComplete="current-password" />
                    </Form.Item>
                    {loginError ? <Alert className="mb-4" type="error" title={loginError} /> : null}
                    <Button block loading={busy} htmlType="submit" type="primary">登录</Button>
                </Form>
            </Card>
        </main>
    );
}

function WorkspaceSessionHydrator({ children, account }: { children: ReactNode; account: CloudAccount }) {
    const hydrated = useUserStore((state) => state.hydrated);
    const [restoreError, setRestoreError] = useState("");
    const [ready, setReady] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        let unsubscribe: (() => void) | undefined;
        const flush = () => { void flushModelConfig(); };
        setReady(false);
        setRestoreError("");
        void applyUserSession(account, controller.signal)
            .then(() => {
                if (controller.signal.aborted) return;
                unsubscribe = useConfigStore.subscribe((state, previous) => {
                    if (state.config !== previous.config) void commitModelConfig(state.config);
                });
                window.addEventListener("pagehide", flush);
                setReady(true);
                preloadWorkspaceRoute(appPathname());
            })
            .catch((error: unknown) => {
                if (controller.signal.aborted) return;
                setRestoreError(error instanceof Error ? error.message : "读取工作区失败");
            });
        return () => {
            controller.abort();
            unsubscribe?.();
            window.removeEventListener("pagehide", flush);
        };
    }, [account]);

    if (restoreError) return <WorkspaceErrorState title="无法加载工作区" description={restoreError} onRetry={() => window.location.reload()} />;
    return hydrated && ready ? children : <FullScreenLoader label="正在准备工作区" detail="加载账号设置与编辑草稿" />;
}
