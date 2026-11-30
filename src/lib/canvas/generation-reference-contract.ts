import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { assertCanvasImageReferenceTable, type CanvasImageTableReference } from "@/lib/canvas/canvas-reference-table";
import { canvasGenerationMentionMatches, seedanceMediaSlotToken } from "@/lib/canvas/canvas-resource-references";

export type BoundMediaMention = {
    token: string;
    kind: "image" | "video" | "audio";
    referenceId: string;
};

export type CharacterReferenceBinding = {
    role: number;
    name: string;
    imageIds: string[];
    audioIds: string[];
};

type ReferenceContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    boundMediaMentions?: BoundMediaMention[];
    imageReferenceTableReferences?: CanvasImageTableReference[];
};

/** Resolve bound references against the submitted arrays and preserve positional input order. */
export function compileBoundMediaReferences<T extends ReferenceContext>(context: T, firstMentionOrder: boolean, seedanceMediaSlots = false): T {
    const bindings = new Map((context.boundMediaMentions || []).map((binding) => [binding.token, binding]));
    const occurrences = canvasGenerationMentionMatches(context.prompt, seedanceMediaSlots);
    const hasLegacySlots = seedanceMediaSlots ? occurrences.some(seedanceMediaSlotToken) : /@(图片|视频|音频|绘图)\d+/u.test(context.prompt);
    const mentions = occurrences.flatMap((match) => {
        const binding = bindings.get(match[0]);
        if (binding) return [binding];
        if (match[1]) throw new Error(`引用 ${match[0]} 没有对应的素材，请重新选择后再生成`);
        return [];
    });
    const reorder = <R extends { id: string }>(items: R[], kind: BoundMediaMention["kind"]): R[] => {
        if (!firstMentionOrder || hasLegacySlots) return items;
        const byId = new Map(items.map((item) => [item.id, item]));
        const ids = [...new Set(mentions.filter((mention) => mention.kind === kind).map((mention) => mention.referenceId))];
        return [...ids.map((id) => {
            const item = byId.get(id);
            if (!item) throw new Error("引用的素材已不可用，请重新选择后再生成");
            return item;
        }), ...items.filter((item) => !ids.includes(item.id))];
    };
    const referenceImages = reorder(context.referenceImages, "image");
    const referenceVideos = reorder(context.referenceVideos, "video");
    const referenceAudios = reorder(context.referenceAudios, "audio");
    const labels = new Map<string, string>();
    const boundImageSlots = new Map<string, number>();
    const arrays = { image: referenceImages, video: referenceVideos, audio: referenceAudios };
    const names = { image: "图片", video: "视频", audio: "音频" };
    mentions.forEach((binding) => {
        const index = arrays[binding.kind].findIndex((item) => item.id === binding.referenceId);
        if (index < 0) throw new Error("引用的素材已不可用，请重新选择后再生成");
        labels.set(binding.token, `@${names[binding.kind]}${index + 1}`);
        if (binding.kind === "image") boundImageSlots.set(binding.token.slice(1), index + 1);
    });
    const tableReferencesById = new Map((context.imageReferenceTableReferences || []).map((image) => [image.id, image]));
    // Check the original table's explicit bindings against the final upload order.
    // Saved labels/names remain useful here; synthetic file names cannot replace them.
    assertCanvasImageReferenceTable(context.prompt, referenceImages.map((image, index) => tableReferencesById.get(image.id) || {
        title: image.name, label: `图片${index + 1}`,
    }), boundImageSlots);
    const parts: string[] = [];
    let cursor = 0;
    for (const match of occurrences) {
        const label = labels.get(match[0]);
        if (!label || match.index === undefined) continue;
        parts.push(context.prompt.slice(cursor, match.index), label);
        cursor = match.index + match[0].length;
    }
    parts.push(context.prompt.slice(cursor));
    return { ...context, prompt: parts.join(""), referenceImages, referenceVideos, referenceAudios };
}

export function renderCharacterReferenceBindings(bindings: CharacterReferenceBinding[], context: ReferenceContext) {
    const labels = (ids: string[], items: { id: string }[], kind: string) => ids.map((id) => {
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) throw new Error("角色参考素材已不可用，请重新选择后再生成");
        return `@${kind}${index + 1}`;
    });
    return `【角色与参考素材】\n${bindings.map((binding) => {
        const images = labels(binding.imageIds, context.referenceImages, "图片");
        const audios = labels(binding.audioIds, context.referenceAudios, "音频");
        return [
            `@角色${binding.role} 与「${binding.name}」指同一角色。`,
            images.length && `该角色外观参考 ${images.join("、")}，这些图片均属于同一角色。`,
            audios.length && `该角色音色参考 ${audios.join("、")}。`,
        ].filter(Boolean).join("");
    }).join("\n")}`;
}
