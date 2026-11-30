import type { ModelChannel, ModelCapability } from "@/stores/use-config-store";
import { buildApiUrl } from "@/stores/use-config-store";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import type { ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { serviceCredentialGuide } from "@/lib/service-credentials";
import { developerManagedConnection, developerModelCatalog, developerModelProfile } from "@/lib/developer-model-config";
import { ARK_BASE_URL, ARK_PLAN_BASE_URL, isArkServiceUrl, officialArkEndpoint } from "@/lib/ark-endpoint";

export type ProviderDefinition = {
    id: "compatible" | "openai" | "gemini" | "ark";
    name: string;
    subtitle: string;
    icon: string;
    baseUrl: string;
    apiFormat: ModelChannel["apiFormat"];
    protocols: Partial<Record<ModelCapability, string>>;
};

export { ARK_BASE_URL, ARK_PLAN_BASE_URL };

export const MODEL_SERVICE_PRESETS: ProviderDefinition[] = [
    { id: "compatible", name: "第三方模型服务", subtitle: "自定义兼容服务", icon: "OpenAI", baseUrl: "", apiFormat: "openai", protocols: { text: "chat-completion", image: "openai-image", audio: "openai-audio" } },
    { id: "openai", name: "OpenAI", subtitle: "文本 · 图片", icon: "OpenAI", baseUrl: "https://api.openai.com/v1", apiFormat: "openai", protocols: { text: "openai-response", image: "openai-image", video: "newapi", audio: "openai-audio" } },
    { id: "gemini", name: "Google Gemini", subtitle: "文本 · 图片", icon: "Gemini", baseUrl: "https://generativelanguage.googleapis.com", apiFormat: "gemini", protocols: { text: "gemini-generate-content", image: "gemini-image", video: "gemini-veo" } },
    { id: "ark", name: "火山方舟", subtitle: "文本 · 图片 · 视频", icon: "Volcengine", baseUrl: ARK_BASE_URL, apiFormat: "openai", protocols: { text: "chat-completion", image: "volcengine-ark-image", video: "volcengine-ark-video" } },
];
export type ModelServicePresetId = typeof MODEL_SERVICE_PRESETS[number]["id"];
export const CAPABILITY_LABELS: Record<ModelCapability, string> = { text: "文本", image: "图片", video: "视频", audio: "音频" };

export function isTopazUpscaleChannel(channel: Pick<ModelChannel, "id" | "models">): boolean {
    return channel.id === "fal-topaz-upscale" || channel.models.some(model => model.replace(/^\/+/, "").startsWith("topaz/upscale/"));
}

export function servicePresetFor(channel: ModelChannel): ModelServicePresetId {
    if (channel.provider_id) return channel.provider_id;
    try {
        const host = new URL(channel.baseUrl).hostname;
        if (host === "api.openai.com") return "openai";
        if (host === "generativelanguage.googleapis.com") return "gemini";
        if (isArkServiceUrl(channel.baseUrl)) return "ark";
    } catch { /* An unfinished connection has no provider identity yet. */ }
    return "compatible";
}

export function modelProviderDefinition(channel: ModelChannel): ProviderDefinition {
    return MODEL_SERVICE_PRESETS.find(item => item.id === servicePresetFor(channel))!;
}

export function configuredServiceModelCatalog(channel: ModelChannel): ChannelModelCatalogItem[] {
    if (developerManagedConnection(channel)) {
        return (channel.modelProfiles || []).map((profile) => ({ id: profile.model, displayName: profile.displayName, modelType: profile.capability }));
    }
    return developerModelCatalog(channel).map((config) => ({ id: config.model, displayName: config.name, modelType: config.capability }));
}

export const configuredServiceModelProfile = developerModelProfile;

export function channelAllowsEmptyAPIKey(channel: Pick<ModelChannel, "models" | "modelProfiles" | "interfaceType">, protocols?: ModelProtocolDefinition[]) {
    const models = (channel.models || []).map((model) => model.trim()).filter(Boolean);
    if (!models.length) return false;
    return models.every((model) => {
        const profile = channel.modelProfiles?.find((item) => item.model === model);
        const protocolId = profile?.protocol || channel.interfaceType;
        if (!protocolId) return false;
        const listed = protocols?.find((item) => item.value === protocolId);
        const auth = listed ? listed.authType : profile?.authType;
        return auth === "none";
    });
}

export function serviceConnectionError(channel: ModelChannel, options?: { protocols?: ModelProtocolDefinition[]; requireCredential?: boolean }): string {
    try {
        const url = new URL(channel.baseUrl.trim());
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "请填写不含账号、查询参数或片段的 HTTP(S) 服务地址";
        if (/\/(chat\/completions|responses|images\/generations|models)\/?$/i.test(url.pathname)) return "请填写服务的基础地址，不要包含模型或生成接口路径";
    } catch { return "请填写完整的服务地址，例如 https://api.example.com/v1"; }
    if (servicePresetFor(channel) === "ark") {
        if (!officialArkEndpoint(channel.baseUrl)) return "请选择火山方舟的官方服务地址";
        if (channel.headers?.length) return "火山方舟连接不支持自定义请求头";
    }
    if (options?.requireCredential !== false) {
        const credential = serviceCredentialGuide(channel, options?.protocols);
        if (credential.conflict) return credential.conflict;
        if (!channel.apiKey.trim() && !channel.hasApiKey && !channelAllowsEmptyAPIKey(channel, options?.protocols)) return `请填写 ${credential.apiKeyLabel}`;
        // 空的 Secret Key 栏有两种意思：还没填，或者后端已经存着一份（回读时被清空）。后端会把
        // 「这份密钥到底存没存」作为 hasApiKey/hasSecretKey 返回，只认这个标记，不靠
        // 「连接已经存在」推断——改协议后旧的空密钥仍然是空，后端沿用不了任何东西。
        if (credential.secretKeyRequired && !channel.secretKey?.trim() && channel.hasSecretKey !== true) return `请填写 ${credential.secretKeyLabel}：这个请求协议要两个密钥，缺一个会签名失败`;
    }
    return "";
}

export function modelCatalogRequestURL(channel: ModelChannel) {
    if (!channel.baseUrl.trim()) return "";
    try {
        if (channel.apiFormat === "gemini") return `${channel.baseUrl.replace(/\/+$/, "").replace(/\/v1beta$/, "")}/v1beta/models`;
        return buildApiUrl(channel.baseUrl, "/models");
    } catch { return ""; }
}
