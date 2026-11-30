import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import type { ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import type { ModelChannel } from "@/stores/use-config-store";
import { ARK_VIDEO_MODELS, ARK_VIDEO_PROTOCOL, arkVideoModelDefinition, applyArkVideoCapabilities } from "@/lib/providers/ark-video-capabilities";
import type { ModelProtocol } from "@/lib/model-protocols";

export { ARK_VIDEO_MODELS, ARK_VIDEO_PROTOCOL, arkVideoModelDefinition } from "@/lib/providers/ark-video-capabilities";

export const ARK_VIDEO_FAMILIES = ARK_VIDEO_MODELS.map(({ family, name }) => ({ value: family, label: name }));

export function arkVideoModelProfile(model: string, family?: string, protocol: ModelProtocol = ARK_VIDEO_PROTOCOL): NonNullable<ModelChannel["modelProfiles"]>[number] {
    const definition = arkVideoModelDefinition(model, family);
    const capabilityConfig = applyArkVideoCapabilities(defaultModelCapabilityConfig(protocol, definition.id), model, definition.family);
    return { model, displayName: definition.id === model ? definition.name : undefined, provider_model_family: definition.family, capability: "video", protocol, capabilityConfig };
}

export function arkVideoModelCatalog(): ChannelModelCatalogItem[] {
    return ARK_VIDEO_MODELS.map(item => ({ id: item.id, displayName: item.name, modelType: "video", supportedEndpointTypes: [ARK_VIDEO_PROTOCOL] }));
}
