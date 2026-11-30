import { beefAPIVideoContract, isBeefAPIEndpoint } from "./beefapi-video-contracts";
import { modelConfigFor } from "./model-config-files";
import { arkVideoModelConfigFor } from "./providers/ark-video-capabilities";
import { isVolcengineArkVideoProtocol } from "./model-protocols";
import { modelOptionName, resolveModelChannel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

export type VideoModelOperationConfig = {
    value: string;
    label: string;
    help: string;
};

export type VideoModelConfig = {
    model: string;
    operations: VideoModelOperationConfig[];
    video?: { settingsHelp?: string };
};

export function videoModelConfigFor(config: AiConfig): VideoModelConfig | undefined {
    const selection = config.model || config.videoModel;
    const model = modelOptionName(selection);
    const channel = resolveModelChannel(config, selection);
    const profile = channel.modelProfiles?.find((item) => item.model === model);
    if (channel.provider_id === "ark" && profile?.capability === "video" && isVolcengineArkVideoProtocol(profile.protocol)) {
        return arkVideoModelConfigFor(model, profile.provider_model_family);
    }
    const request = resolveModelRequestConfig(config, selection);
    const contract = beefAPIVideoContract(model);
    if (contract && (channel.id === "beefapi" || channel.credentialRef === "beefapi-enterprise" || isBeefAPIEndpoint(request.baseUrl) || (contract.model === model && contract.h3))) {
        return contract;
    }
    const protocol = request.interfaceType;
    const group = protocol === "openai" || protocol === "newapi" ? "openai-videos" : protocol;
    const name = model.trim().toLowerCase().split("/").pop() || "";
    const declared = group ? modelConfigFor<VideoModelConfig>(group, name) : undefined;
    return Array.isArray(declared?.operations) ? declared : undefined;
}
