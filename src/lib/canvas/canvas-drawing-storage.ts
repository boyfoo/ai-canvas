import { getActiveUserScope } from "@/lib/user-scope";
import type { CanvasDrawingEngine } from "@/lib/canvas/canvas-drawing-engine";
import { readImageMeta } from "@/lib/image-utils";
import {
    DRAWING_DOCUMENTS_STORE_NAME,
    DRAWING_GENERATION_RENDERS_STORE_NAME,
    DRAWING_PREVIEWS_STORE_NAME,
    localForageInstance,
} from "@/lib/localforage-storage";
import { ApiError } from "@/services/api/request";
import { cloudRequest, cloudUtcTimestamp } from "@/services/canvas-cloud-client";
import { assertDrawingScope, ensureCloudDrawingId, readCloudDrawingId } from "@/services/canvas-drawing-identity";
import { imageToDataUrl } from "@/services/image-storage";
import { getActiveStorageProvider, getStorageProviderBlob, storageProviderURL, storeProviderFile } from "@/services/storage-provider";
import { saveLocalCanvasProject } from "@/services/local-workspace-repository";

export type CanvasDrawingSnapshot = {
    version: 2;
    engine: CanvasDrawingEngine;
    snapshot: unknown;
    revision: number;
    updatedAt: string;
    shapeCount: number;
    pageCount: number;
    previewStorageKey?: string;
    cloudRender?: Omit<CanvasDrawingRenderDraft, "blob">;
    origin?: "canonical" | "draft" | "cache";
    canonicalMissing?: boolean;
    draftGeneration?: number;
};

export type CanvasDrawingRenderDraft = {
    blob: Blob;
    pageId: string;
    width: number;
    height: number;
    mimeType: string;
    background: "white";
    storageKey?: string;
    url?: string;
};

export type CanvasDrawingRender = CanvasDrawingRenderDraft & {
    version: 1;
    revision: number;
    updatedAt: string;
};

export class CanvasDrawingCanonicalMissingError extends Error {
    constructor() {
        super("画板在工作区中不存在或已删除，本地草稿已保留");
        this.name = "CanvasDrawingCanonicalMissingError";
    }
}

type DrawingDraftState = {
    document: CanvasDrawingSnapshot;
    generation: number;
    canonicalMissing?: boolean;
};

type DrawingCacheEnvelope = {
    version: 3;
    committed?: CanvasDrawingSnapshot;
    draft?: DrawingDraftState;
    generationHighWater?: number;
    blobGenerations?: number[];
};

type DrawingKeyStore<T> = {
    getItem(key: string): Promise<T | null>;
    setItem(key: string, value: T): Promise<T>;
    removeItem(key: string): Promise<void>;
};

const defaultDrawingStore = localForageInstance(DRAWING_DOCUMENTS_STORE_NAME) as DrawingKeyStore<DrawingCacheEnvelope>;
const defaultDrawingPreviewStore = localForageInstance(DRAWING_PREVIEWS_STORE_NAME) as DrawingKeyStore<Blob>;
const defaultDrawingRenderStore = localForageInstance(DRAWING_GENERATION_RENDERS_STORE_NAME) as DrawingKeyStore<CanvasDrawingRender>;

let drawingStore: DrawingKeyStore<DrawingCacheEnvelope> = defaultDrawingStore;
let drawingPreviewStore: DrawingKeyStore<Blob> = defaultDrawingPreviewStore;
let drawingRenderStore: DrawingKeyStore<CanvasDrawingRender> = defaultDrawingRenderStore;
const drawingCommitChains = new Map<string, Promise<unknown>>();
const envelopeLocks = new Map<string, Promise<unknown>>();
const inFlightBlobGenerations = new Map<string, Set<number>>();
let stageBarrierForTests: (() => Promise<void>) | undefined;

const INITIAL_DRAWING_RENDER_MAX_DIMENSION = 2048;
const INITIAL_DRAWING_RENDER_PADDING = 24;

function drawingKey(projectId: string, drawingId: string, userScope: string) {
    return `${userScope}:${projectId}:${drawingId}`;
}

function enqueueDrawingCommit<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = drawingCommitChains.get(key) ?? Promise.resolve();
    const run = previous.then(undefined, () => undefined).then(job);
    drawingCommitChains.set(key, run.then(() => undefined, () => undefined));
    return run;
}

function withEnvelopeLock<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = envelopeLocks.get(key) ?? Promise.resolve();
    const run = previous.then(undefined, () => undefined).then(job);
    envelopeLocks.set(key, run.then(() => undefined, () => undefined));
    return run;
}

function documentFields(snapshot: CanvasDrawingSnapshot): CanvasDrawingSnapshot {
    return {
        version: 2,
        engine: snapshot.engine,
        snapshot: snapshot.snapshot,
        revision: snapshot.revision,
        updatedAt: snapshot.updatedAt,
        shapeCount: snapshot.shapeCount,
        pageCount: snapshot.pageCount,
        previewStorageKey: snapshot.previewStorageKey,
        cloudRender: snapshot.cloudRender,
    };
}

function emptyEnvelope(): DrawingCacheEnvelope {
    return { version: 3 };
}

function parseEnvelope(raw: DrawingCacheEnvelope | null): DrawingCacheEnvelope {
    return raw?.version === 3 ? raw : emptyEnvelope();
}

function generationHighWaterOf(envelope: DrawingCacheEnvelope) {
    return Math.max(envelope.draft?.generation || 0, envelope.generationHighWater || 0);
}

function generationBlobKey(key: string, generation: number) {
    return `${key}\0g${generation}`;
}

function ownedBlobGenerations(envelope: Pick<DrawingCacheEnvelope, "blobGenerations"> | null | undefined) {
    const values = envelope?.blobGenerations;
    if (!Array.isArray(values) || !values.length) return undefined;
    const owned = [...new Set(values.map(Number).filter((generation) => Number.isInteger(generation) && generation > 0))].sort((left, right) => left - right);
    return owned.length ? owned : undefined;
}

function unionBlobGenerations(...lists: Array<number[] | undefined>) {
    const owned = new Set<number>();
    for (const list of lists) {
        for (const generation of list || []) {
            if (Number.isInteger(generation) && generation > 0) owned.add(generation);
        }
    }
    return owned.size ? [...owned].sort((left, right) => left - right) : undefined;
}

function markInFlightBlobGeneration(key: string, generation: number) {
    const current = inFlightBlobGenerations.get(key) ?? new Set<number>();
    current.add(generation);
    inFlightBlobGenerations.set(key, current);
}

function unmarkInFlightBlobGeneration(key: string, generation: number) {
    const current = inFlightBlobGenerations.get(key);
    if (!current) return;
    current.delete(generation);
    if (!current.size) inFlightBlobGenerations.delete(key);
}

function retainBlobGenerations(key: string, envelope: DrawingCacheEnvelope, extraRetain: number[] = []) {
    const keep = new Set(extraRetain);
    if (envelope.draft?.generation) keep.add(envelope.draft.generation);
    for (const generation of inFlightBlobGenerations.get(key) ?? []) keep.add(generation);
    return keep;
}

async function dropGenerationBlobs(key: string, generations: number[]) {
    if (!generations.length) return;
    await Promise.all(generations.flatMap((generation) => [
        drawingPreviewStore.removeItem(generationBlobKey(key, generation)),
        drawingRenderStore.removeItem(generationBlobKey(key, generation)),
    ]));
}

async function reclaimGenerationBlobsUnlocked(key: string, envelope: DrawingCacheEnvelope, extraRetain: number[] = []) {
    const keep = retainBlobGenerations(key, envelope, extraRetain);
    const owned = ownedBlobGenerations(envelope) || [];
    const drop = owned.filter((generation) => !keep.has(generation));
    const remaining = owned.filter((generation) => keep.has(generation));
    if (drop.length) await dropGenerationBlobs(key, drop);
    const blobGenerations = remaining.length ? remaining : undefined;
    if ((ownedBlobGenerations({ blobGenerations }) || []).join() === owned.join() && !drop.length) return envelope;
    const next: DrawingCacheEnvelope = { ...envelope, blobGenerations };
    await drawingStore.setItem(key, next);
    return next;
}

async function reclaimGenerationBlobsBestEffort(key: string) {
    try {
        await withEnvelopeLock(key, async () => {
            const live = await readEnvelope(key);
            await reclaimGenerationBlobsUnlocked(key, live);
        });
    } catch {
        return;
    }
}

async function readEnvelope(key: string) {
    return parseEnvelope(await drawingStore.getItem(key));
}

function pickDraft(live: DrawingCacheEnvelope, proposed: DrawingCacheEnvelope, ackDraftGeneration: number): DrawingDraftState | undefined {
    const liveGeneration = live.draft?.generation || 0;
    const proposedGeneration = proposed.draft?.generation || 0;
    if (live.draft && liveGeneration > ackDraftGeneration && liveGeneration >= proposedGeneration) return live.draft;
    if (proposed.draft) {
        if (liveGeneration > proposedGeneration) return live.draft;
        if (!live.draft && proposedGeneration <= (live.generationHighWater || 0)) return undefined;
        if (live.draft && liveGeneration === proposedGeneration) {
            return {
                ...live.draft,
                canonicalMissing: live.draft.canonicalMissing === true || proposed.draft.canonicalMissing === true,
            };
        }
        return proposed.draft;
    }
    if (liveGeneration > ackDraftGeneration) return live.draft;
    return undefined;
}

function mergeEnvelope(live: DrawingCacheEnvelope, proposed: DrawingCacheEnvelope, ackDraftGeneration: number): DrawingCacheEnvelope {
    const draft = pickDraft(live, proposed, ackDraftGeneration);
    const draftGeneration = draft?.generation || 0;
    const highWater = Math.max(generationHighWaterOf(live), generationHighWaterOf(proposed), ackDraftGeneration, draftGeneration);
    const liveRevision = live.committed?.revision ?? -1;
    const proposedRevision = proposed.committed?.revision ?? -1;
    const committed = liveRevision > proposedRevision ? live.committed : proposed.committed;
    const blobGenerations = unionBlobGenerations(live.blobGenerations, proposed.blobGenerations, draft ? [draft.generation] : undefined);
    return {
        version: 3,
        committed,
        draft,
        generationHighWater: highWater,
        blobGenerations,
    };
}

async function writeEnvelope(key: string, envelope: DrawingCacheEnvelope, ackDraftGeneration = envelope.draft?.generation || 0) {
    return withEnvelopeLock(key, () => writeEnvelopeUnlocked(key, envelope, ackDraftGeneration));
}

async function writeEnvelopeUnlocked(key: string, envelope: DrawingCacheEnvelope, ackDraftGeneration: number) {
    const live = await readEnvelope(key);
    const merged = mergeEnvelope(live, envelope, ackDraftGeneration);
    await drawingStore.setItem(key, merged);
    return merged;
}

function nextDraftGeneration(envelope: DrawingCacheEnvelope) {
    return generationHighWaterOf(envelope) + 1;
}

function publishSnapshot(envelope: DrawingCacheEnvelope, origin: CanvasDrawingSnapshot["origin"]): CanvasDrawingSnapshot | null {
    if (envelope.draft) {
        const casRevision = envelope.committed?.revision ?? 0;
        return {
            ...envelope.draft.document,
            revision: casRevision,
            origin: origin || "draft",
            canonicalMissing: envelope.draft.canonicalMissing || !envelope.committed,
            draftGeneration: envelope.draft.generation,
        };
    }
    if (envelope.committed) return { ...envelope.committed, origin: origin || "canonical" };
    return null;
}

async function writeDraftBlobs(
    key: string,
    generation: number,
    preview: Blob | null | undefined,
    render: CanvasDrawingRenderDraft | null | undefined,
    meta: Pick<CanvasDrawingSnapshot, "revision" | "updatedAt">,
) {
    const draftKey = generationBlobKey(key, generation);
    if (preview) {
        await Promise.all([drawingPreviewStore.setItem(draftKey, preview), drawingPreviewStore.setItem(key, preview)]);
    } else if (preview === null) {
        await Promise.all([drawingPreviewStore.removeItem(draftKey), drawingPreviewStore.removeItem(key)]);
    }
    if (render) {
        const stored: CanvasDrawingRender = {
            ...render,
            url: storageProviderURL(render.storageKey),
            version: 1,
            revision: meta.revision,
            updatedAt: meta.updatedAt,
        };
        await Promise.all([drawingRenderStore.setItem(draftKey, stored), drawingRenderStore.setItem(key, stored)]);
    } else if (render === null) {
        await Promise.all([drawingRenderStore.removeItem(draftKey), drawingRenderStore.removeItem(key)]);
    }
}

async function readGenerationPreview(key: string, envelope: DrawingCacheEnvelope) {
    if (envelope.draft) {
        return drawingPreviewStore.getItem(generationBlobKey(key, envelope.draft.generation));
    }
    return drawingPreviewStore.getItem(key);
}

async function readGenerationRender(key: string, envelope: DrawingCacheEnvelope) {
    if (envelope.draft) {
        return drawingRenderStore.getItem(generationBlobKey(key, envelope.draft.generation));
    }
    return drawingRenderStore.getItem(key);
}

function withRenderUrl(render: CanvasDrawingRender): CanvasDrawingRender {
    return { ...render, url: storageProviderURL(render.storageKey) };
}

function isNotFoundDrawingError(error: unknown) {
    return error instanceof ApiError && (error.status === 404 || error.code === 404);
}

type CloudDrawingRow = { id: number; revision: number; engine: CanvasDrawingEngine; document_json: string; updated_at: string };

function cloudDrawingPath(canvasId: string, drawingId: number): `/${string}` {
    return `/canvases/${encodeURIComponent(canvasId)}/drawings/${drawingId}`;
}

async function mapDrawingImages(snapshot: unknown, map: (url: string) => Promise<string>) {
    if (!snapshot || typeof snapshot !== "object" || !("files" in snapshot) || !snapshot.files || typeof snapshot.files !== "object") return snapshot;
    const files: Record<string, unknown> = {};
    for (const [id, item] of Object.entries(snapshot.files)) {
        files[id] = item && typeof item === "object" && typeof item.dataURL === "string"
            ? { ...item, dataURL: await map(item.dataURL) }
            : item;
    }
    return { ...snapshot, files };
}

async function fromCloudDrawing(row: CloudDrawingRow): Promise<CanvasDrawingSnapshot> {
    const saved = JSON.parse(row.document_json) as CanvasDrawingSnapshot;
    const snapshot = await mapDrawingImages(saved.snapshot, async (url) => {
        const source = storageProviderURL(url);
        if (!source) return url;
        const data = await imageToDataUrl({ url: source, storageKey: url });
        if (!data.startsWith("data:")) throw new Error("画板中的图片暂时无法读取");
        return data;
    });
    return documentFields({ ...saved, engine: row.engine, revision: row.revision, updatedAt: cloudUtcTimestamp(row.updated_at), snapshot });
}

export async function loadCanvasDrawing(projectId: string, drawingId: string) {
    if (!projectId || !drawingId) return null;
    const scope = getActiveUserScope();
    const key = drawingKey(projectId, drawingId, scope);
    return withEnvelopeLock(key, async () => {
        const live = await readEnvelope(key);
        if (live.draft) return publishSnapshot(live, "draft");
        try {
            const cloudId = await readCloudDrawingId(projectId, drawingId, scope);
            assertDrawingScope(scope);
            if (!cloudId) return null;
            const remote = await cloudRequest<CloudDrawingRow>(cloudDrawingPath(projectId, cloudId));
            assertDrawingScope(scope);
            if ((live.committed?.revision || 0) >= remote.revision) return publishSnapshot(live, "canonical");
            const committed = await fromCloudDrawing(remote);
            if (live.committed?.previewStorageKey !== committed.previewStorageKey) await drawingPreviewStore.removeItem(key);
            const envelope = { ...live, committed };
            await drawingStore.setItem(key, envelope);
            return publishSnapshot(envelope, "canonical");
        } catch (error) {
            if (isNotFoundDrawingError(error)) {
                await Promise.all([drawingStore.removeItem(key), drawingPreviewStore.removeItem(key), drawingRenderStore.removeItem(key)]);
                return null;
            }
            if (live.committed) return publishSnapshot(live, "cache");
            throw error;
        }
    });
}

export async function saveCanvasDrawing(
    projectId: string,
    drawingId: string,
    engine: CanvasDrawingEngine,
    snapshot: unknown,
    previous?: CanvasDrawingSnapshot | null,
    preview?: Blob | null,
    render?: CanvasDrawingRenderDraft | null,
) {
    const scope = getActiveUserScope();
    const key = drawingKey(projectId, drawingId, scope);
    const summary = summarizeCanvasDrawing(engine, snapshot);
    if (stageBarrierForTests) {
        await readEnvelope(key);
        await stageBarrierForTests();
    }
    const generation = await withEnvelopeLock(key, async () => {
        const envelope = await readEnvelope(key);
        const generation = nextDraftGeneration(envelope);
        const updatedAt = new Date().toISOString();
        const casRevision = envelope.committed?.revision ?? 0;
        const storedPreview = (envelope.draft?.document ?? previous ?? envelope.committed)?.previewStorageKey;
        const draftDocument: CanvasDrawingSnapshot = {
            version: 2,
            engine,
            snapshot,
            revision: casRevision,
            updatedAt,
            shapeCount: summary.shapeCount,
            pageCount: Math.min(summary.pageCount, 1),
            previewStorageKey: preview === undefined ? storedPreview : undefined,
        };
        const previousGeneration = envelope.draft?.generation;
        const next: DrawingCacheEnvelope = {
            version: 3,
            committed: envelope.committed,
            draft: {
                document: draftDocument,
                generation,
                canonicalMissing: envelope.draft?.canonicalMissing,
            },
            generationHighWater: Math.max(generationHighWaterOf(envelope), generation),
            blobGenerations: unionBlobGenerations(envelope.blobGenerations, [generation], previousGeneration ? [previousGeneration] : undefined),
        };
        await writeEnvelopeUnlocked(key, next, generation);
        if (preview === undefined) {
            const inheritedPreview = previousGeneration
                ? await drawingPreviewStore.getItem(generationBlobKey(key, previousGeneration))
                : await drawingPreviewStore.getItem(key);
            if (inheritedPreview) await drawingPreviewStore.setItem(generationBlobKey(key, generation), inheritedPreview);
        }
        if (render === undefined) {
            const inheritedRender = previousGeneration
                ? await drawingRenderStore.getItem(generationBlobKey(key, previousGeneration))
                : await drawingRenderStore.getItem(key);
            if (inheritedRender) await drawingRenderStore.setItem(generationBlobKey(key, generation), inheritedRender);
        }
        await writeDraftBlobs(key, generation, preview, render, draftDocument);
        return generation;
    });

    return enqueueDrawingCommit(key, () => commitDrawingDraft(projectId, drawingId, scope, key, generation, preview, render));
}

async function commitDrawingDraft(
    projectId: string,
    drawingId: string,
    scope: string,
    key: string,
    generation: number,
    preview: Blob | null | undefined,
    render: CanvasDrawingRenderDraft | null | undefined,
) {
    const envelope = await readEnvelope(key);
    const draft = envelope.draft;
    if (!draft || draft.generation !== generation) {
        await withEnvelopeLock(key, async () => {
            const live = await readEnvelope(key);
            await reclaimGenerationBlobsUnlocked(key, live);
        });
        return publishSnapshot(envelope, envelope.draft ? "draft" : "canonical")!;
    }
    if (draft.canonicalMissing && envelope.committed) {
        throw new CanvasDrawingCanonicalMissingError();
    }
    try {
        markInFlightBlobGeneration(key, generation);
        const stagedPreview = await drawingPreviewStore.getItem(generationBlobKey(key, generation));
        const stagedRender = await drawingRenderStore.getItem(generationBlobKey(key, generation));
        const persistPreview = stagedPreview ?? preview;
        const persistRender = stagedRender ?? render;
        const saved = await persistCloudDrawing(projectId, drawingId, scope, draft.document, envelope.committed, persistPreview, persistRender);
        const live = await readEnvelope(key);
        if ((live.draft?.generation || 0) !== generation) {
            const acked: DrawingCacheEnvelope = {
                version: 3,
                committed: saved,
                draft: live.draft,
                generationHighWater: Math.max(generationHighWaterOf(live), generation),
                blobGenerations: live.blobGenerations,
            };
            const written = await writeEnvelope(key, acked, generation);
            return publishSnapshot(written, written.draft ? "draft" : "canonical")!;
        }
        const acked: DrawingCacheEnvelope = {
            version: 3,
            committed: saved,
            draft: undefined,
            generationHighWater: Math.max(generationHighWaterOf(live), generation),
            blobGenerations: live.blobGenerations,
        };
        const written = await writeEnvelope(key, acked, generation);
        if (!written.draft && persistRender && saved.cloudRender) {
            const committedRender = { ...persistRender, ...saved.cloudRender, version: 1 as const, revision: saved.revision, updatedAt: saved.updatedAt };
            await withEnvelopeLock(key, async () => {
                const current = await readEnvelope(key);
                if (!current.draft && current.committed?.revision === saved.revision) await drawingRenderStore.setItem(key, committedRender);
            });
        }
        return publishSnapshot(written, written.draft ? "draft" : "canonical")!;
    } catch (error) {
        const live = await readEnvelope(key);
        if ((live.draft?.generation || 0) === generation) {
            await writeEnvelope(key, {
                ...live,
                generationHighWater: Math.max(generationHighWaterOf(live), generation),
                blobGenerations: live.blobGenerations,
                draft: {
                    ...live.draft!,
                    canonicalMissing: live.draft!.canonicalMissing || isNotFoundDrawingError(error),
                },
            }, generation);
        }
        if (isNotFoundDrawingError(error) && envelope.committed) throw new CanvasDrawingCanonicalMissingError();
        throw error;
    } finally {
        unmarkInFlightBlobGeneration(key, generation);
        await reclaimGenerationBlobsBestEffort(key);
    }
}

export async function createCanvasDrawingFromImage(
    projectId: string,
    drawingId: string,
    engine: CanvasDrawingEngine,
    image: { url: string; storageKey?: string; name: string; mimeType?: string },
) {
    const dataUrl = await imageToDataUrl({ url: image.url, storageKey: image.storageKey, name: image.name, mimeType: image.mimeType });
    if (!dataUrl?.startsWith("data:image/")) throw new Error("无法读取来源图片");

    const { width, height, mimeType } = await readImageMeta(dataUrl);
    const source = { dataUrl, width, height, mimeType: mimeType || image.mimeType || "image/png", name: image.name || "来源图片" };
    const document = (await import("@/lib/canvas/canvas-drawing-excalidraw-document")).createExcalidrawDrawingFromImage(source);

    let render: CanvasDrawingRenderDraft | undefined;
    try {
        render = await createInitialDrawingRender(dataUrl, width, height, document.pageId);
    } catch (error) {
    }
    return saveCanvasDrawing(projectId, drawingId, engine, document.snapshot, null, render?.blob, render);
}

export async function loadCanvasDrawingPreview(projectId: string, drawingId: string) {
    if (!projectId || !drawingId) return null;
    const key = drawingKey(projectId, drawingId, getActiveUserScope());
    const envelope = await withEnvelopeLock(key, () => readEnvelope(key));
    if (envelope.draft) {
        return readGenerationPreview(key, envelope);
    }
    const saved = await loadCanvasDrawing(projectId, drawingId);
    if (!saved) return null;
    if (saved.origin === "draft") return readGenerationPreview(key, await readEnvelope(key));
    const existing = await drawingPreviewStore.getItem(key);
    if (existing || !saved.previewStorageKey) return existing;
    const blob = await getStorageProviderBlob(saved.previewStorageKey);
    if (blob) {
        await withEnvelopeLock(key, async () => {
            const live = await readEnvelope(key);
            if (!live.draft && live.committed?.previewStorageKey === saved.previewStorageKey) {
                await drawingPreviewStore.setItem(key, blob);
            }
        });
    }
    return blob;
}

export async function loadCanvasDrawingRender(projectId: string, drawingId: string) {
    if (!projectId || !drawingId) return null;
    const key = drawingKey(projectId, drawingId, getActiveUserScope());
    const envelope = await withEnvelopeLock(key, () => readEnvelope(key));
    if (envelope.draft) {
        const cached = await readGenerationRender(key, envelope);
        return cached ? withRenderUrl(cached) : null;
    }
    const saved = await loadCanvasDrawing(projectId, drawingId);
    if (!saved) return null;
    if (saved.origin === "draft") {
        const draftRender = await readGenerationRender(key, await readEnvelope(key));
        return draftRender ? withRenderUrl(draftRender) : null;
    }
    const cached = await drawingRenderStore.getItem(key);
    if (cached?.revision === saved.revision) return withRenderUrl(cached);
    const render = saved.cloudRender;
    if (!render?.storageKey) return null;
    const blob = await getStorageProviderBlob(render.storageKey);
    if (!blob) return null;
    const committedRender = { ...render, blob, version: 1 as const, revision: saved.revision, updatedAt: saved.updatedAt };
    await withEnvelopeLock(key, async () => {
        const live = await readEnvelope(key);
        if (!live.draft && live.committed?.revision === saved.revision) await drawingRenderStore.setItem(key, committedRender);
    });
    return committedRender;
}

export async function removeCanvasDrawing(projectId: string, drawingId: string) {
    if (!projectId || !drawingId) return;
    const scope = getActiveUserScope();
    const key = drawingKey(projectId, drawingId, scope);
    const generationBeforeDelete = generationHighWaterOf(await readEnvelope(key));
    await enqueueDrawingCommit(key, () => withEnvelopeLock(key, async () => {
        try {
            const cloudId = await readCloudDrawingId(projectId, drawingId, scope);
            assertDrawingScope(scope);
            if (cloudId) await cloudRequest(cloudDrawingPath(projectId, cloudId), { method: "DELETE" });
        } catch (error) {
            if (!isNotFoundDrawingError(error)) throw error;
        }
        const live = await readEnvelope(key);
        if (live.draft && live.draft.generation > generationBeforeDelete) return;
        await dropGenerationBlobs(key, ownedBlobGenerations(live) || []);
        await Promise.all([
            drawingPreviewStore.removeItem(key),
            drawingRenderStore.removeItem(key),
            drawingStore.removeItem(key),
        ]);
    }));
}

export async function cloneCanvasDrawing(projectId: string, sourceDrawingId: string, targetDrawingId: string, targetProjectId = projectId) {
    const [source, preview, render] = await Promise.all([
        loadCanvasDrawing(projectId, sourceDrawingId),
        loadCanvasDrawingPreview(projectId, sourceDrawingId),
        loadCanvasDrawingRender(projectId, sourceDrawingId),
    ]);
    if (!source) return null;
    const renderDraft = render
        ? {
            blob: render.blob,
            pageId: render.pageId,
            width: render.width,
            height: render.height,
            mimeType: render.mimeType,
            background: render.background,
            storageKey: render.storageKey,
            url: render.url,
        } satisfies CanvasDrawingRenderDraft
        : undefined;
    return saveCanvasDrawing(targetProjectId, targetDrawingId, source.engine, source.snapshot, null, preview || undefined, renderDraft);
}

export function summarizeCanvasDrawing(engine: CanvasDrawingEngine, snapshot: unknown) {
    void engine;
    const root = snapshot && typeof snapshot === "object" ? snapshot as Record<string, unknown> : {};
    const elements = Array.isArray(root.elements) ? root.elements : [];
    return { shapeCount: elements.filter((element) => Boolean(element) && typeof element === "object" && !(element as { isDeleted?: boolean }).isDeleted).length, pageCount: 1 };
}

async function persistCloudDrawing(
    projectId: string,
    drawingId: string,
    scope: string,
    document: CanvasDrawingSnapshot,
    committed: CanvasDrawingSnapshot | undefined,
    preview: Blob | null | undefined,
    render: CanvasDrawingRenderDraft | null | undefined,
) {
    assertDrawingScope(scope);
    const provider = getActiveStorageProvider();
    const uploadDrawingImage = async (blob: Blob, purpose: "preview" | "render" | "image") => {
        if (!provider) throw new Error("请启用对象存储后重新保存画板图片，本地草稿已保留");
        const digest = await contentDigest(blob);
        assertDrawingScope(scope);
        return storeProviderFile(blob, { kind: "image", key: `canvas-drawing-${purpose}:sha256:${digest}`, provider });
    };
    await saveLocalCanvasProject(projectId);
    const cloudId = await ensureCloudDrawingId(projectId, drawingId, scope);
    let previewStorageKey = document.previewStorageKey;
    if (preview && !previewStorageKey) previewStorageKey = (await uploadDrawingImage(preview, "preview")).storageKey;
    let publishedRender = render;
    if (render && !storageProviderURL(render.storageKey)) {
        const uploaded = render.blob === preview && previewStorageKey
            ? { storageKey: previewStorageKey, url: storageProviderURL(previewStorageKey) }
            : await uploadDrawingImage(render.blob, "render");
        publishedRender = { ...render, ...uploaded };
    }
    const snapshot = await mapDrawingImages(document.snapshot, async (url) => {
        if (!url.startsWith("data:image/")) return url;
        const blob = await (await fetch(url)).blob();
        return (await uploadDrawingImage(blob, "image")).storageKey;
    });
    const cloudRender = publishedRender ? {
        pageId: publishedRender.pageId, width: publishedRender.width, height: publishedRender.height, mimeType: publishedRender.mimeType,
        background: publishedRender.background, storageKey: publishedRender.storageKey, url: publishedRender.url,
    } : publishedRender === null ? undefined : committed?.cloudRender;
    const fields = { ...documentFields(document), previewStorageKey, cloudRender };
    assertDrawingScope(scope);
    const saved = await cloudRequest<CloudDrawingRow>(cloudDrawingPath(projectId, cloudId), {
        method: "PUT",
        body: { base_revision: committed?.revision ?? 1, engine: document.engine, document_json: JSON.stringify({ ...fields, snapshot }) },
    });
    return { ...fields, revision: saved.revision, updatedAt: cloudUtcTimestamp(saved.updated_at) };
}

async function contentDigest(blob: Blob) {
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function createInitialDrawingRender(dataUrl: string, width: number, height: number, pageId: string): Promise<CanvasDrawingRenderDraft> {
    const source = await loadDrawingImage(dataUrl);
    const paddedWidth = width + INITIAL_DRAWING_RENDER_PADDING * 2;
    const paddedHeight = height + INITIAL_DRAWING_RENDER_PADDING * 2;
    const scale = Math.min(1, INITIAL_DRAWING_RENDER_MAX_DIMENSION / Math.max(paddedWidth, paddedHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(paddedWidth * scale));
    canvas.height = Math.max(1, Math.round(paddedHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法创建绘图预览");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(
        source,
        Math.round(INITIAL_DRAWING_RENDER_PADDING * scale),
        Math.round(INITIAL_DRAWING_RENDER_PADDING * scale),
        Math.max(1, Math.round(width * scale)),
        Math.max(1, Math.round(height * scale)),
    );
    const blob = await canvasToPngBlob(canvas);
    return {
        blob,
        pageId,
        width: canvas.width,
        height: canvas.height,
        mimeType: "image/png",
        background: "white",
    };
}

function loadDrawingImage(dataUrl: string) {
    return new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("来源图片无法载入绘图"));
        image.src = dataUrl;
    });
}

function canvasToPngBlob(canvas: HTMLCanvasElement) {
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("无法生成绘图预览")), "image/png");
    });
}

export function peekCanvasDrawingCacheForTests(projectId: string, drawingId: string, userScope: string) {
    return drawingStore.getItem(drawingKey(projectId, drawingId, userScope));
}

export function setCanvasDrawingStageBarrierForTests(barrier?: () => Promise<void>) {
    stageBarrierForTests = barrier;
}

export function replaceCanvasDrawingStoresForTests(stores?: {
    documents?: DrawingKeyStore<DrawingCacheEnvelope>;
    previews?: DrawingKeyStore<Blob>;
    renders?: DrawingKeyStore<CanvasDrawingRender>;
}) {
    drawingStore = stores?.documents ?? defaultDrawingStore;
    drawingPreviewStore = stores?.previews ?? defaultDrawingPreviewStore;
    drawingRenderStore = stores?.renders ?? defaultDrawingRenderStore;
}

export function resetCanvasDrawingStorageForTests() {
    drawingCommitChains.clear();
    envelopeLocks.clear();
    inFlightBlobGenerations.clear();
    stageBarrierForTests = undefined;
    drawingStore = defaultDrawingStore;
    drawingPreviewStore = defaultDrawingPreviewStore;
    drawingRenderStore = defaultDrawingRenderStore;
}
