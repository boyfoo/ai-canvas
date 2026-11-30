export type ArkReferenceMediaKind = "image" | "video" | "audio";

const knownFormats = new Set([
    "jpeg", "png", "webp", "bmp", "tiff", "gif", "heic", "heif", "avif", "svg", "ico", "jxl",
    "mp4", "mov", "webm", "mkv", "avi", "mpeg", "ogv", "wmv", "flv", "m4v", "3gp",
    "wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "aiff", "wma", "amr", "mp2",
]);
const aliases: Record<string, string> = {
    jpg: "jpeg", tif: "tiff", "svg+xml": "svg", "vnd.microsoft.icon": "ico", quicktime: "mov", matroska: "mkv",
    msvideo: "avi", mpg: "mpeg", "ms-wmv": "wmv", "ms-wma": "wma", wave: "wav", "vnd.wave": "wav", "pn-wav": "wav",
    aacp: "aac", oga: "ogg", weba: "webm", aif: "aiff", "3gpp": "3gp",
};
const mediaLabels = { image: "图片", video: "视频", audio: "音频" };

function recognizedFormat(value?: string): string | undefined {
    if (!value) return undefined;
    const normalized = value.toLowerCase().replace(/^x-/u, "");
    const format = Object.hasOwn(aliases, normalized) ? aliases[normalized] : normalized;
    return knownFormats.has(format) ? format : undefined;
}

function formatFromMimeType(mimeType?: string): string | undefined {
    const mime = mimeType?.split(";", 1)[0].trim().toLowerCase();
    if (mime === "audio/mpeg" || mime === "audio/x-mpeg") return "mp3";
    if (mime === "audio/mp4") return "m4a";
    if (mime === "application/ogg") return "ogg";
    return recognizedFormat(mime?.match(/^(?:image|video|audio)\/(.+)$/u)?.[1]);
}

function formatFromAddress(url?: string): string | undefined {
    if (!url) return undefined;
    const parsed = URL.parse(url);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined;
    return formatFromPath(parsed.pathname);
}

function formatFromPath(path?: string): string | undefined {
    return path ? recognizedFormat(/(?:\.|%2e)([a-z0-9]+)$/iu.exec(path)?.[1]) : undefined;
}

export function assertArkVideoReferenceFormat(
    kind: ArkReferenceMediaKind,
    allowed: readonly string[] | undefined,
    source: { url?: string; mimeType?: string; originalFileName?: string },
) {
    if (!allowed?.length || source.url?.startsWith("asset://")) return;
    const candidates = [formatFromMimeType(source.mimeType), formatFromAddress(source.url), formatFromPath(source.originalFileName)];
    const format = candidates.find(value => value && !allowed.includes(value));
    if (format) throw new Error(`当前型号不支持 ${format.toUpperCase()} 格式的参考${mediaLabels[kind]}，请换成 ${allowed.map(value => value.toUpperCase()).join("、")} 格式后重新选择素材`);
}
