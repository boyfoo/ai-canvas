import kimi from "@/contracts/models/ark/kimi-k3-1-pro-261024/config.json";
import deepseek from "@/contracts/models/ark/deepseek-v4-1-flash-261017/config.json";
import deepseekEconomy from "@/contracts/models/ark/deepseek-v4-1-flash-economy-261017/config.json";
import glm from "@/contracts/models/ark/glm-5-3-flash-260828/config.json";
import seedream from "@/contracts/models/seedream/seedream-5-5/config.json";
import { ARK_PLAN_BASE_URL, officialArkEndpoint } from "./ark-endpoint";
import { ARK_PLAN_VIDEO_FAMILIES, ARK_VIDEO_MODELS, ARK_VIDEO_PROTOCOL, arkVideoModelConfigFor } from "./providers/ark-video-capabilities";
import { seedreamModelDisplayName } from "./seedream-image";

export type ReasoningEffort = "none" | "low" | "high" | "max";

export type ReasoningEffortConfig = {
    options: ReadonlyArray<{ value: ReasoningEffort; label: string }>;
    default: ReasoningEffort;
};

type ArkModelConfig = {
    model: string;
    name: string;
    capability: "text" | "image" | "video";
    protocol: string;
    family?: string;
    text?: { reasoningEffort?: ReasoningEffortConfig };
};

const standardModels: ArkModelConfig[] = [
    ...([kimi, deepseek, deepseekEconomy, glm, seedream] as ArkModelConfig[]),
    ...["doubao-seedream-5-0-pro-260628", "doubao-seedream-5-0-flash-260915", "doubao-seedream-4-0-260415"].map((model) => ({
        model, name: seedreamModelDisplayName(model) || model, capability: "image" as const, protocol: "volcengine-ark-image",
    })),
    ...ARK_VIDEO_MODELS.map(({ model, name, family }) => ({ model, name, family, capability: "video" as const, protocol: ARK_VIDEO_PROTOCOL })),
];

const planModels: ArkModelConfig[] = [
    ...["doubao-seedream-5.0-pro", "doubao-seedream-5.0-flash"].map((model) => ({
        model, name: seedreamModelDisplayName(model) || model, capability: "image" as const, protocol: "volcengine-ark-agent-plan-image",
    })),
    { model: "doubao-seedream-5.5", name: seedream.name, capability: "image", protocol: "volcengine-ark-agent-plan-image" },
    ...Object.entries(ARK_PLAN_VIDEO_FAMILIES).map(([model, family]) => ({
        model, name: arkVideoModelConfigFor(model, family)!.name, family, capability: "video" as const, protocol: "volcengine-ark-agent-plan-video",
    })),
];

export function registeredArkModels(baseUrl: string): readonly ArkModelConfig[] {
    const endpoint = officialArkEndpoint(baseUrl);
    if (!endpoint) return [];
    return endpoint === ARK_PLAN_BASE_URL ? planModels : standardModels;
}

export function registeredArkModel(model: string, baseUrl: string): ArkModelConfig | undefined {
    return registeredArkModels(baseUrl).find((item) => item.model === model);
}
