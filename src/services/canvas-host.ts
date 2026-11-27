import { configureApiRuntime, http } from "@/services/api/request";
import { canvasHostConfig } from "@/lib/canvas-host-config";

export type DepthServiceState = {
    status: "ready" | "unavailable";
    engine?: string;
    detail?: string;
};

type RequestOptions = { signal?: AbortSignal };

/** Capabilities that previously crossed the Wails bridge. All writes stay on the service. */
export interface CanvasHostServices {
    getDepthStatus(options?: RequestOptions): Promise<DepthServiceState>;
}

const httpServices: CanvasHostServices = {
    getDepthStatus: (options) => http.get("/canvas-host/depth/status", options),
};

declare global {
    interface Window {
        /** Inject before main.tsx to adapt an existing backend without changing canvas code. */
        __CANVAS_SERVICES__?: Partial<CanvasHostServices>;
    }
}

let services: CanvasHostServices | undefined;

export function getCanvasHostServices(): CanvasHostServices {
    // Stable identity is required by settings and capability-check effects.
    return services ??= { ...httpServices, ...(typeof window === "undefined" ? {} : window.__CANVAS_SERVICES__) };
}

export function bootstrapCanvasHost() {
    const configured = canvasHostConfig().apiBaseURL || import.meta.env.VITE_CANVAS_BACKEND_URL || "/api";
    const url = new URL(configured, window.location.origin);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("画布 API 地址必须是无凭据、查询参数和片段的 HTTP(S) 地址");
    }
    configureApiRuntime(url.href.replace(/\/+$/u, ""));
}
