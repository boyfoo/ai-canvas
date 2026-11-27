import { defaultModelCapabilityConfig, normalizeModelCapabilityConfig, type ModelCapabilityConfig } from "@/lib/model-capabilities";
import type { ModelProtocol } from "@/lib/model-protocols";

export type ModelCapabilityDraftInput = {
    capability?: string;
    category?: string;
    type?: string;
    protocol?: ModelProtocol | string;
    interfaceType?: ModelProtocol | string;
    model: string;
    baseUrl?: string;
    channelId?: string;
    videoCapabilitiesVersion?: string;
    capabilityConfig?: ModelCapabilityConfig;
};

export async function normalizeModelCapabilityDraft(draft: ModelCapabilityDraftInput): Promise<ModelCapabilityConfig & { capabilityConfig?: ModelCapabilityConfig }> {
    return normalizeModelCapabilityConfig(draft.capabilityConfig || defaultModelCapabilityConfig(draft.protocol || draft.interfaceType, draft.model));
}

