import { registeredArkModel, registeredArkModels } from "./ark-model-config";
import { arkVideoModelProfile } from "./ark-video-models";
import { isArkServiceUrl } from "./ark-endpoint";
import { defaultModelCapabilityConfig } from "./model-capabilities";
import { modelConfigsFor } from "./model-config-files";
import type { ModelProtocolDefinition } from "./model-protocols";
import type { ModelCapability, ModelChannel } from "@/stores/use-config-store";

type ModelProfile = NonNullable<ModelChannel["modelProfiles"]>[number];
type ModelConfig = {
    model: string;
    name?: string;
    capability?: ModelCapability;
    protocol?: string;
    compatible_protocol?: string;
    family?: string;
    api_format?: ModelChannel["apiFormat"];
};

const openaiModels = [
    ...modelConfigsFor<ModelConfig>("openai"),
    ...modelConfigsFor<ModelConfig>("openai-image").map((config) => ({ ...config, capability: "image" as const, protocol: "openai-image", compatible_protocol: "openai-image" })),
    ...modelConfigsFor<ModelConfig>("openai-videos").map((config) => ({ ...config, capability: "video" as const, protocol: "newapi", compatible_protocol: "newapi" })),
];
const compatibleModels = openaiModels.filter(({ compatible_protocol }) => compatible_protocol)
    .map((config) => ({ ...config, protocol: config.compatible_protocol }));
const geminiModels = modelConfigsFor<ModelConfig>("gemini");
const thirdPartyModels = modelConfigsFor<ModelConfig>("compatible");

export function developerManagedConnection(channel: ModelChannel) {
    return channel.scope === "system" || channel.id === "beefapi" || channel.id === "fal-topaz-upscale";
}

function catalogProvider(channel: ModelChannel) {
    if (channel.provider_id) return channel.provider_id;
    if (isArkServiceUrl(channel.baseUrl)) return "ark";
    const endpoint = URL.parse(channel.baseUrl);
    if (endpoint?.hostname === "api.openai.com") return "openai";
    if (endpoint?.hostname === "generativelanguage.googleapis.com") return "gemini";
    return "compatible";
}

export function developerModelCatalog(channel: ModelChannel): readonly ModelConfig[] {
    switch (catalogProvider(channel)) {
        case "ark": return registeredArkModels(channel.baseUrl);
        case "openai": return openaiModels;
        case "gemini": return geminiModels;
        case "compatible": {
            const defaults = channel.apiFormat === "gemini" ? geminiModels : channel.apiFormat === "openai" ? compatibleModels : [];
            const configured = thirdPartyModels.filter((model) => model.api_format === channel.apiFormat);
            return [...new Map([...defaults, ...configured].map((model) => [model.model, model])).values()];
        }
    }
}

export function developerModelConfig(channel: ModelChannel, model: string) {
    return catalogProvider(channel) === "ark" ? registeredArkModel(model, channel.baseUrl) : developerModelCatalog(channel).find((config) => config.model === model);
}

export function developerModelProfile(channel: ModelChannel, model: string, protocols: ModelProtocolDefinition[] = []): ModelProfile | undefined {
    if (developerManagedConnection(channel)) return channel.modelProfiles?.find((profile) => profile.model === model);
    const config = developerModelConfig(channel, model);
    if (!config?.capability || !config.protocol) return undefined;
    if (config.family && config.capability === "video") {
        return { ...arkVideoModelProfile(model, config.family, config.protocol), displayName: config.name };
    }
    return {
        model,
        displayName: config.name,
        capability: config.capability,
        protocol: config.protocol,
        authType: protocols.find((item) => item.value === config.protocol)?.authType,
        capabilityConfig: defaultModelCapabilityConfig(config.protocol, model),
    };
}
