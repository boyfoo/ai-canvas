import { h3ModelConfig } from "./h3-video";
import { modelConfigFor } from "./model-config-files";

type VideoPromptModelConfig = {
    model: string;
    prompt_max_chars?: number;
    prompt_max_utf16_units?: number;
};

// Provider endpoint contracts, not limits inferred from a model's display name.
// Sources and unverified providers: docs/backend/video-prompt-limits.
export function videoPromptLimits(protocol = "", model = "") {
    const name = model.trim().toLowerCase().split("/").pop() || "";
    const group = ["openai", "openai-videos", "newapi"].includes(protocol) ? "openai-videos" : protocol;
    const config = modelConfigFor<VideoPromptModelConfig>(group, name);
    let promptMaxChars = 0;
    if (protocol === "full-video") promptMaxChars = 4000;
    if (protocol === "minimax-video") promptMaxChars = h3ModelConfig(name)?.prompt_max_chars ?? 0;
    if (protocol === "dashscope-wan-video") {
        if (/^wan3[.-]0/.test(name)) promptMaxChars = 20000;
        else if (/^wan2[.-]7/.test(name)) promptMaxChars = 5000;
        else if (/^wan2[.-][56]/.test(name)) promptMaxChars = 1500;
        else if (/^wan2[.-][12]/.test(name)) promptMaxChars = 800;
    }
    // Ark does not publish a character hard limit. Veo uses tokens, not chars.
    // Unknown/third-party/workflow limits remain with the supplier or explicit profile.
    return { promptMaxChars: config?.prompt_max_chars ?? promptMaxChars, promptMaxUtf16Units: config?.prompt_max_utf16_units ?? 0 };
}
