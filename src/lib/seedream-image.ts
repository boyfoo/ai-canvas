import type { ImageCapabilityConfig } from "./model-capabilities";
import { modelConfigFor, modelConfigsFor } from "./model-config-files";

type SeedreamModelConfig = {
    model: string;
    family: "pro" | "flash" | "lite" | "4.5" | "4.0";
    model_prefixes?: string[];
    references: { prompt_max_chars: number; max_images: number; max_image_bytes: number };
    size: { values: string[]; default: string; allow_custom: boolean };
    transparent_background: boolean;
    max_outputs: number;
    parameters: {
        supports_layers: boolean;
        linked_images_max?: number;
        output_formats?: Array<{ value: string; label: string }>;
        prompt_optimization_options: Array<{ value: string; label: string }>;
    };
    generation_defaults: { mode: string; max_images: string; output_format: string; prompt_optimization: string; watermark: string };
};

const configs = modelConfigsFor<SeedreamModelConfig>("seedream");
const familyPrefixes = configs
    .flatMap((config) => (config.model_prefixes || []).map((prefix) => ({ prefix, config })))
    .sort((a, b) => b.prefix.length - a.prefix.length);

// 与后端 providerpreset.SeedreamFamily 保持同一套识别规则：国内官方型号带
// doubao- 前缀，去掉后使用最具体的系列前缀，再使用通用 5.0 前缀。
export function seedreamModelConfig(model = ""): SeedreamModelConfig | undefined {
    const name = (model.split("::").pop() || "").trim().toLowerCase();
    const exact = modelConfigFor<SeedreamModelConfig>("seedream", name);
    if (exact && !exact.model_prefixes) return exact;
    const familyName = name.replace(/^doubao-/, "");
    return familyPrefixes.find(({ prefix }) => familyName.startsWith(prefix))?.config;
}

export function seedreamFamily(model = "") {
    return seedreamModelConfig(model)?.family || "";
}

export function seedreamGenerationDefaults(model: string) {
    const defaults = seedreamModelConfig(model)?.generation_defaults;
    if (!defaults) return;
    return {
        seedreamMode: defaults.mode,
        seedreamMaxImages: defaults.max_images,
        seedreamOutputFormat: defaults.output_format,
        seedreamOptimize: defaults.prompt_optimization,
        seedreamWatermark: defaults.watermark,
    };
}

export function seedreamImageCapability(model: string): ImageCapabilityConfig | undefined {
    const config = seedreamModelConfig(model);
    if (!config) return;
    return {
        references: { promptMaxChars: config.references.prompt_max_chars, maxImages: config.references.max_images, maxImageBytes: config.references.max_image_bytes, maskSupported: false },
        size: { parameter: "size", values: [...config.size.values], default: config.size.default, allowCustom: config.size.allow_custom },
        quality: { supported: false, values: [], default: "auto" },
        transparentBackground: { supported: config.transparent_background, default: false },
        responseFormat: { supported: true }, outputFormat: { supported: Boolean(config.parameters.output_formats?.length) }, maxOutputs: config.max_outputs,
    };
}
