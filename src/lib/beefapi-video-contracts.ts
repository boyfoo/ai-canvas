import { modelConfigsFor } from "@/lib/model-config-files";
import type { H3ModelConfig } from "@/lib/h3-video";
import type { VideoModelConfig } from "@/lib/video-model-config";

type VideoContract = VideoModelConfig & {
    kind: "video";
    allowSuffix: boolean;
    protocol: string;
    inlineMedia: boolean;
    requiresHTTPReferences?: boolean;
    // An omitted kind keeps the model's existing capability limit, matching Go.
    maxReferences?: Partial<Record<"image" | "video" | "audio", number>>;
    resolutions?: string[];
    referenceResolution?: string;
    ratios?: string[];
    duration?: { min: number; max: number; default: number };
    maxImageDuration?: number;
    generateAudio?: boolean;
    h3?: H3ModelConfig;
};

const contracts = modelConfigsFor<VideoContract | { model: string; kind: "image" }>("beefapi")
    .filter((config): config is VideoContract => config.kind === "video");

export function isBeefAPIEndpoint(baseUrl: string): boolean {
    try {
        const url = new URL(baseUrl.trim());
        return url.protocol === "https:" && ["beeftv.app", "enterprise.beefapi.com"].includes(url.hostname) && !url.username && !url.password && (!url.port || url.port === "443");
    } catch { return false; }
}

export function beefAPIVideoContract(model: string): VideoContract | undefined {
    const name = model.trim().toLowerCase();
    return contracts.find((contract) => contract.model === name)
        ?? contracts.find((contract) => contract.allowSuffix && name.startsWith(`${contract.model}-`));
}
