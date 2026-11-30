import type { ModelChannel, ModelCapability } from "@/stores/use-config-store";
import { buildApiUrl } from "@/stores/use-config-store";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import { inferProtocolCapabilityFromModel, type ModelProtocol, type ModelProtocolDefinition } from "@/lib/model-protocols";
import { catalogEndpointCapability, type ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { serviceCredentialGuide } from "@/lib/service-credentials";
import { arkPlanVideoFamily, arkVideoModelConfigFor } from "@/lib/providers/ark-video-capabilities";
import { arkVideoModelProfile } from "@/lib/ark-video-models";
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

export function arkChannelProtocol(channel: Pick<ModelChannel, "baseUrl">, capability: ModelCapability): ModelProtocol | undefined {
    const plan = channel.baseUrl.trim().replace(/\/+$/, "") === ARK_PLAN_BASE_URL;
    if (capability === "video") return plan ? "volcengine-ark-agent-plan-video" : "volcengine-ark-video";
    if (capability === "image") return plan ? "volcengine-ark-agent-plan-image" : "volcengine-ark-image";
    if (capability === "text" && !plan) return "chat-completion";
}

export function providerPresetModelProfile(channel: ModelChannel, model: string) {
    if (servicePresetFor(channel) !== "ark") return undefined;
    const protocol = arkChannelProtocol(channel, "video");
    const family = protocol === "volcengine-ark-agent-plan-video" ? arkPlanVideoFamily(model) : undefined;
    if (!arkVideoModelConfigFor(model, family)) return undefined;
    return arkVideoModelProfile(model, family, protocol);
}

// Endpoint metadata is a hint, only resolve to protocols the host actually offers.
export function serviceModelProfile(channel: ModelChannel, item: ChannelModelCatalogItem, protocols: ModelProtocolDefinition[], explicitCapability?: ModelCapability): NonNullable<ModelChannel["modelProfiles"]>[number] {
    const existing = channel.modelProfiles?.find((profile) => profile.model === item.id);
    const provider = servicePresetFor(channel);
    if (provider === "ark") {
        const preset = providerPresetModelProfile(channel, item.id);
        const capability = preset?.capability || explicitCapability || existing?.capability || item.modelType || catalogEndpointCapability(item) || inferProtocolCapabilityFromModel(item.id);
        const protocol = arkChannelProtocol(channel, capability);
        const family = existing?.provider_model_family;
        const displayName = existing?.displayName || item.displayName || preset?.displayName;
        if (preset) return { ...existing, ...preset, displayName };
        if (capability === "video" && arkVideoModelConfigFor(item.id, family)) {
            return { ...existing, ...arkVideoModelProfile(item.id, family, protocol), displayName };
        }
        return { ...existing, model: item.id, displayName, capability, protocol, authType: undefined, capabilityConfig: protocol ? defaultModelCapabilityConfig(protocol, item.id) : undefined };
    }
    if (existing?.protocol && !explicitCapability) {
        const definition = protocols.find((protocol) => protocol.value === existing.protocol && protocol.enabled !== false);
        return { ...existing, displayName: existing.displayName?.trim() || item.displayName, authType: definition ? definition.authType : existing.authType };
    }
    const fullvideoFull = ["sd-native-full-2.0", "sd-native-full-2.5", "原生不卡人脸-全参2.0", "原生不卡人脸-全参2.5"].includes(item.id);
    const capability = explicitCapability || existing?.capability || item.modelType || catalogEndpointCapability(item) || (fullvideoFull ? "video" : inferProtocolCapabilityFromModel(item.id));
    const preset = channel.apiFormat === "gemini" ? "gemini" : servicePresetFor(channel);
    const endpoints: Record<string, string> = { "responses": "openai-response", "openai-responses": "openai-response", "chat.completions": "chat-completion", "chat-completions": "chat-completion", "images.generations": "openai-image", "image-generation": "openai-image", "audio.speech": "openai-audio", "openai-video": "newapi", "openai-videos": "newapi", "video-generations-json": "video-generations-json", "volcengine-ark-video": "volcengine-ark-video" };
    const endpoint = item.supportedEndpointTypes?.map((value) => endpoints[value.trim().toLowerCase()]).find((id) => protocols.some((p) => p.value === id && p.capability === capability && p.enabled !== false));
    const inherited = protocols.find((p) => p.value === channel.interfaceType && p.capability === capability && p.enabled !== false)?.value;
    let proposed = inherited || endpoint || MODEL_SERVICE_PRESETS.find(item => item.id === preset)?.protocols[capability];
    // Model names identify a family, not a provider's wire protocol. Ask the
    // user to select its contract unless the catalog explicitly declares it.
    if (fullvideoFull && capability === "video" && !inherited) proposed = item.supportedEndpointTypes?.includes("full-video") ? "full-video" : undefined;
    const definition = protocols.find((p) => p.value === proposed && p.capability === capability && p.enabled !== false);
    const protocol = definition?.value;
    return { ...existing, model: item.id, displayName: existing?.displayName || item.displayName, capability, protocol, authType: definition ? definition.authType : existing?.authType, capabilityConfig: existing?.capability === capability && existing.capabilityConfig ? existing.capabilityConfig : (capability === "image" || capability === "video") && protocol ? defaultModelCapabilityConfig(protocol, item.id) : undefined };
}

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
