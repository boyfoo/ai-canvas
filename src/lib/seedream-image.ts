import type { ImageCapabilityConfig } from "./model-capabilities";
import seedream40 from "@/contracts/models/seedream/seedream-4-0/config.json";
import seedream45 from "@/contracts/models/seedream/seedream-4-5/config.json";
import seedream50 from "@/contracts/models/seedream/seedream-5-0/config.json";
import seedream50Flash from "@/contracts/models/seedream/seedream-5-0-flash/config.json";
import seedream50Pro from "@/contracts/models/seedream/seedream-5-0-pro/config.json";
import seedream55 from "@/contracts/models/seedream/seedream-5-5/config.json";

type SeedreamModelConfig = {
    model: string;
    name: string;
    family: "5.5" | "pro" | "flash" | "lite" | "4.5" | "4.0";
    model_aliases?: string[];
    model_prefixes?: string[];
    references: { prompt_max_chars: number; max_images: number; max_image_bytes: number };
    size: { values: string[]; default: string; allow_custom: boolean; min_pixels?: number; max_pixels?: number; min_ratio?: number; max_ratio?: number };
    transparent_background: boolean;
    transparent_background_requires_reference?: boolean;
    max_outputs: number;
    parameters: {
        supports_layers: boolean;
        linked_images_max?: number;
        output_formats?: Array<{ value: string; label: string }>;
        prompt_optimization_options: Array<{ value: string; label: string }>;
    };
    generation_defaults: { mode: string; max_images: string; output_format: string; prompt_optimization: string; watermark: string };
};

const configs = [seedream40, seedream45, seedream50, seedream50Flash, seedream50Pro, seedream55] as SeedreamModelConfig[];
const familyPrefixes = configs
    .flatMap((config) => (config.model_prefixes || []).map((prefix) => ({ prefix, config })))
    .sort((a, b) => b.prefix.length - a.prefix.length);

// 与后端 providerpreset.SeedreamFamily 保持同一套识别规则：国内官方型号带
// doubao- 前缀，去掉后使用最具体的系列前缀，再使用通用 5.0 前缀。
export function seedreamModelConfig(model = ""): SeedreamModelConfig | undefined {
    const name = (model.split("::").pop() || "").trim().toLowerCase().replace(/\./gu, "-");
    const exact = configs.find(config => config.model === name || config.model === name.replace(/^doubao-/u, "") || config.model_aliases?.includes(name));
    if (exact) return exact;
    const familyName = name.replace(/^doubao-/, "");
    return familyPrefixes.find(({ prefix }) => familyName.startsWith(prefix))?.config;
}

export function seedreamFamily(model = "") {
    return seedreamModelConfig(model)?.family || "";
}

export function seedreamModelDisplayName(model: string) {
    const id = model.trim().toLowerCase().replace(/\./gu, "-");
    const familyId = id.replace(/^(?:doubao|dola)-/u, "").replace(/-(?:\d{6}|\d{8})$/u, "");
    return configs.find(({ model }) => model === id || model === familyId || (model === "seedream-5-0" && familyId === "seedream-5-0-lite"))?.name;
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
