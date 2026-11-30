export const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
export const ARK_PLAN_BASE_URL = "https://ark.cn-beijing.volces.com/api/plan/v3";

export function isArkServiceUrl(value: unknown) {
    if (typeof value !== "string") return false;
    const host = URL.parse(value)?.hostname;
    return Boolean(host && (/^ark\.[a-z0-9-]+\.volces\.com$/u.test(host) || host === "ark.ap-southeast.bytepluses.com"));
}

export function officialArkEndpoint(value: unknown) {
    const endpoint = typeof value === "string" ? value.trim().replace(/\/+$/u, "") : "";
    return endpoint === ARK_BASE_URL || endpoint === ARK_PLAN_BASE_URL ? endpoint : undefined;
}
