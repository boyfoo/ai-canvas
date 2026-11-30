export type ModelSettingsChannel = {
    id: string;
    name: string;
    provider_id: "compatible" | "openai" | "gemini" | "ark";
    base_url: string;
    models: string[];
    enabled?: boolean;
    api_format?: "openai" | "gemini" | "claude";
    api_key?: string;
    secret_key?: string;
    headers?: Array<{ name: string; value: string }>;
};

export type ModelSettings = {
    channels: ModelSettingsChannel[];
    image_model?: string;
    video_model?: string;
    text_model?: string;
    audio_model?: string;
    assistant_model?: string;
    media_review_model?: string;
};

export type PublicModelSettings = Omit<ModelSettings, "channels"> & {
    channels: Array<ModelSettingsChannel & { has_api_key?: boolean }>;
};
