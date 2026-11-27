export type CanvasHostConfig = {
    /** Same-origin API is recommended for cookie auth, media and SSE. */
    apiBaseURL?: string;
};

declare global {
    interface Window {
        __CANVAS_CONFIG__?: CanvasHostConfig;
    }
}

export function canvasHostConfig(): CanvasHostConfig {
    return typeof window === "undefined" ? {} : window.__CANVAS_CONFIG__ || {};
}

/** 工具服务需要单独配置。 */
export function hasCanvasBackend() {
    return Boolean(canvasHostConfig().apiBaseURL || import.meta.env.VITE_CANVAS_BACKEND_URL);
}
