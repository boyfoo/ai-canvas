import type { ImageResolutionOption } from "@/lib/image-resolution-tiers";
import { modelConfigsFor } from "@/lib/model-config-files";

type ImageContract = {
    model: string;
    kind: "image";
    protocol: string;
    path: string;
    promptMaxChars: number;
    maxImages: number;
    maxImageBytes: number;
    minSide: number;
    maxSide: number;
    maxPixels: number;
    sizes: Record<string, string>;
    fixedOutputs?: number;
    generationOutputs?: number[];
    presets?: ImageResolutionOption[];
};

const contracts = modelConfigsFor<ImageContract | { model: string; kind: "video" }>("beefapi")
    .filter((config): config is ImageContract => config.kind === "image");

export function beefAPIImageContract(model: string) {
    return contracts.find((contract) => contract.model === (model.split("::").pop() || "").trim().toLowerCase());
}
