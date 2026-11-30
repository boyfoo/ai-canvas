import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import type { ModelChannel } from "@/stores/use-config-store";
import { ARK_VIDEO_PROTOCOL, arkVideoModelDefinition, applyArkVideoCapabilities } from "@/lib/providers/ark-video-capabilities";
import type { ModelProtocol } from "@/lib/model-protocols";

export function arkVideoModelProfile(model: string, family?: string, protocol: ModelProtocol = ARK_VIDEO_PROTOCOL): NonNullable<ModelChannel["modelProfiles"]>[number] {
    const definition = arkVideoModelDefinition(model, family);
    const capabilityConfig = applyArkVideoCapabilities(defaultModelCapabilityConfig(protocol, definition.id), model, definition.family);
    return { model, displayName: definition.id === model ? definition.name : undefined, provider_model_family: definition.family, capability: "video", protocol, capabilityConfig };
}
