import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { remapCanvasReferences, type CanvasIdMaps } from "../src/lib/canvas/canvas-id-remap.ts";
import { databaseId, resourceId } from "./database.ts";
import { FILE_STATUS } from "./file-repository.ts";
import { HttpError } from "./http-error.ts";

export type CanvasRow = {
    id: number;
    project_id: number;
    project_title: string;
    canvas_title: string;
    revision: number;
    created_at: string;
    updated_at: string;
    settings_json: string;
};

export type DeletedCanvasRow = CanvasRow & { deleted_at: string };

type CanvasInputId = string | number;

export type NodeRow<Id extends CanvasInputId = number> = {
    id: Id;
    type: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    sort_order: number;
    parent_node_id: Id | null;
    version_owner_node_id: Id | null;
    data_json: string;
};

export type EdgeRow<Id extends CanvasInputId = number> = {
    id: Id;
    from_node_id: Id;
    to_node_id: Id;
    from_handle_id: string | null;
    to_handle_id: string | null;
    sort_order: number;
    data_json: string;
};

export type ClipRow<Id extends CanvasInputId = number> = {
    id: Id;
    track_id: string;
    start_ms: number;
    duration_ms: number;
    sort_order: number;
    data_json: string;
};

export type CanvasGraph = {
    canvas: CanvasRow;
    nodes: NodeRow[];
    connections: EdgeRow[];
    timeline: { settings_json: string; clips: ClipRow[] } | null;
};

export type CreateCanvasInput = Pick<CanvasRow, "project_title" | "canvas_title" | "settings_json"> & { project_id?: number };

export type PatchCanvasInput = {
    base_revision: number;
    canvas_title?: string;
    project_title?: string;
    settings_json?: string;
    upsert_nodes?: NodeRow<CanvasInputId>[];
    delete_node_ids?: number[];
    upsert_connections?: EdgeRow<CanvasInputId>[];
    delete_connection_ids?: number[];
    timeline?: { settings_json: string; upsert_clips?: ClipRow<CanvasInputId>[]; delete_clip_ids?: number[] } | null;
    checkpoint?: boolean;
};

export type DrawingRow = { id: number; revision: number; engine: string; document_json: string; updated_at: string };
export type CreateDrawingInput = Pick<DrawingRow, "engine" | "document_json">;
export type PutDrawingInput = CreateDrawingInput & { base_revision: number };
export type RevisionRow = {
    id: number;
    revision: number;
    created_at: string;
    content_updated_at: string;
    title: string;
    node_count: number;
    connection_count: number;
    payload_bytes: number;
    reason: "manual" | "before_restore";
};

type Sql = string | number | null;
type Database = Pool | PoolConnection;
type Collection = "canvas_nodes" | "canvas_connections" | "canvas_timeline_clips";
type DraftEdge = Omit<EdgeRow, "id"> & { id: CanvasInputId };
type FileOwner = "canvas" | "node" | "connection" | "drawing" | "timeline" | "clip" | "revision";
type FileDocument = { json: string; mediaNode?: boolean };
type FileChange = { kind: FileOwner; id: number; documents?: FileDocument[] };
type RevisionSnapshot = { graph: CanvasGraph; drawings: DrawingRow[] };

const FILE_OWNER = { canvas: 1, node: 2, connection: 3, drawing: 4, timeline: 5, clip: 6, revision: 7 } as const satisfies Record<FileOwner, number>;
const REVISION_REASON = { manual: 1, before_restore: 2 } as const satisfies Record<RevisionRow["reason"], number>;
const canvasColumns = `c.id,c.project_id,p.title AS project_title,c.canvas_title,c.revision,
    CAST(c.created_at AS CHAR) AS created_at,CAST(c.updated_at AS CHAR) AS updated_at,CAST(c.settings_json AS CHAR) AS settings_json`;
const canvasSource = "canvases AS c JOIN projects AS p ON p.user_id = c.user_id AND p.id = c.project_id";
const drawingColumns = "id, revision, engine, CAST(document_json AS CHAR) AS document_json, CAST(updated_at AS CHAR) AS updated_at";
const revisionColumns = `id,revision,title,node_count,connection_count,payload_bytes,
    CASE reason WHEN ${REVISION_REASON.manual} THEN 'manual' WHEN ${REVISION_REASON.before_restore} THEN 'before_restore' END AS reason,
    CAST(created_at AS CHAR) AS created_at,CAST(content_updated_at AS CHAR) AS content_updated_at`;
const chunkSize = 200;

function invalid(field: string): never {
    throw new HttpError(400, `${field} 无效`);
}

function record(input: unknown, field: string): Record<string, unknown> {
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid(field);
    return input as Record<string, unknown>;
}

function identifier(input: unknown, field: string): string {
    if (typeof input !== "string" || !/^[\x21-\x7e]{1,191}$/.test(input)) invalid(field);
    return input;
}

function optionalIdentifier(input: unknown, field: string): string | null {
    return input === undefined || input === null ? null : identifier(input, field);
}

function draftId(input: unknown, field: string): CanvasInputId {
    return typeof input === "number" ? resourceId(input, field) : identifier(input, field);
}

function optionalDraftId(input: unknown, field: string): CanvasInputId | null {
    return input === undefined || input === null ? null : draftId(input, field);
}

function title(input: unknown, field: string, maximum: number): string {
    if (typeof input !== "string" || Array.from(input).length > maximum) invalid(field);
    return input;
}

function projectTitle(input: unknown): string {
    const name = title(input, "项目名称", 255).trim();
    if (!name) invalid("项目名称");
    return name;
}

function finite(input: unknown, field: string, positive = false): number {
    if (typeof input !== "number" || !Number.isFinite(input) || (positive && input <= 0)) invalid(field);
    return input;
}

function integer(input: unknown, field: string, maximum = Number.MAX_SAFE_INTEGER): number {
    if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > maximum) invalid(field);
    return input;
}

function json(input: unknown, field: string): string {
    if (typeof input !== "string") invalid(field);
    let decoded: unknown;
    try { decoded = JSON.parse(input); } catch { invalid(field); }
    record(decoded, field);
    return input;
}

function array<T>(input: unknown, field: string, read: (value: unknown) => T): T[] {
    if (input === undefined) return [];
    if (!Array.isArray(input)) invalid(field);
    return input.map(read);
}

function node(input: unknown): NodeRow<CanvasInputId> {
    const row = record(input, "节点");
    const id = draftId(row.id, "节点 ID");
    const parent = optionalDraftId(row.parent_node_id, "父节点 ID");
    const versionOwner = optionalDraftId(row.version_owner_node_id, "版本所属节点 ID");
    if (id === parent || id === versionOwner) invalid("节点归属");
    return {
        id, type: identifier(row.type, "节点类型"), title: title(row.title, "节点名称", 16383),
        x: finite(row.x, "x"), y: finite(row.y, "y"), width: finite(row.width, "width", true), height: finite(row.height, "height", true),
        sort_order: integer(row.sort_order, "sort_order", 0xffffffff), parent_node_id: parent, version_owner_node_id: versionOwner,
        data_json: json(row.data_json, "节点 data_json"),
    };
}

function edge(input: unknown): EdgeRow<CanvasInputId> {
    const row = record(input, "连线");
    const from = draftId(row.from_node_id, "起点 ID");
    const to = draftId(row.to_node_id, "终点 ID");
    if (from === to) invalid("连线端点");
    return {
        id: draftId(row.id, "连线 ID"), from_node_id: from, to_node_id: to,
        from_handle_id: optionalIdentifier(row.from_handle_id, "起点端口"), to_handle_id: optionalIdentifier(row.to_handle_id, "终点端口"),
        sort_order: integer(row.sort_order, "sort_order", 0xffffffff), data_json: json(row.data_json, "连线 data_json"),
    };
}

function clip(input: unknown): ClipRow<CanvasInputId> {
    const row = record(input, "时间线片段");
    return {
        id: draftId(row.id, "片段 ID"), track_id: identifier(row.track_id, "轨道 ID"),
        start_ms: integer(row.start_ms, "start_ms"), duration_ms: integer(row.duration_ms, "duration_ms"),
        sort_order: integer(row.sort_order, "sort_order", 0xffffffff), data_json: json(row.data_json, "片段 data_json"),
    };
}

function validateChange(upserts: { id: CanvasInputId }[], deletes: number[], field: string) {
    const ids = new Set([...deletes, ...upserts.map(row => row.id)]);
    if (ids.size !== deletes.length + upserts.length) invalid(`${field}操作 ID`);
}

function readPatch(input: unknown) {
    const body = record(input, "画布修改");
    const upsertNodes = array(body.upsert_nodes, "upsert_nodes", node);
    const upsertEdges = array(body.upsert_connections, "upsert_connections", edge);
    const deleteNodes = array(body.delete_node_ids, "delete_node_ids", value => resourceId(value, "节点 ID"));
    const deleteEdges = array(body.delete_connection_ids, "delete_connection_ids", value => resourceId(value, "连线 ID"));
    validateChange(upsertNodes, deleteNodes, "节点");
    validateChange(upsertEdges, deleteEdges, "连线");
    const timeline = body.timeline === null || body.timeline === undefined ? body.timeline : readTimeline(body.timeline);
    if (body.checkpoint !== undefined && typeof body.checkpoint !== "boolean") invalid("checkpoint");
    return {
        base: integer(body.base_revision, "base_revision"),
        canvasTitle: body.canvas_title === undefined ? undefined : title(body.canvas_title, "画布名称", 255),
        projectTitle: body.project_title === undefined ? undefined : projectTitle(body.project_title),
        settings: body.settings_json === undefined ? undefined : json(body.settings_json, "settings_json"),
        upsertNodes, upsertEdges, deleteNodes, deleteEdges, timeline, checkpoint: body.checkpoint === true,
    };
}

function readTimeline(input: unknown) {
    const body = record(input, "时间线");
    const upserts = array(body.upsert_clips, "upsert_clips", clip);
    const deletes = array(body.delete_clip_ids, "delete_clip_ids", value => resourceId(value, "片段 ID"));
    validateChange(upserts, deletes, "片段");
    return { settings: json(body.settings_json, "时间线 settings_json"), upserts, deletes };
}

function placeholders(count: number) {
    return Array(count).fill("?").join(",");
}

async function rows<T>(db: Database, sql: string, args: Sql[] = []): Promise<T[]> {
    const [result] = await db.execute<(T & RowDataPacket)[]>(sql, args);
    return result;
}

async function insertId(db: Database, sql: string, args: Sql[]): Promise<number> {
    const [result] = await db.execute<ResultSetHeader>(sql, args);
    return databaseId(result.insertId);
}

async function transaction<T>(pool: Pool, work: (db: PoolConnection) => Promise<T>, readOnly = false) {
    const db = await pool.getConnection();
    try {
        if (readOnly) {
            await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
            await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
        } else {
            await db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
            await db.beginTransaction();
        }
        const result = await work(db);
        await db.commit();
        return result;
    } catch (error) {
        await db.rollback();
        switch ((error as { code?: string } | null)?.code) {
            case "ER_DUP_ENTRY": throw new HttpError(409, "记录或连线已存在");
            case "ER_LOCK_DEADLOCK":
            case "ER_LOCK_WAIT_TIMEOUT": throw new HttpError(409, "画布或文件正在更新，请重新读取后重试");
            default: throw error;
        }
    } finally {
        db.release();
    }
}

async function requireCanvas(db: Database, user: number, id: number, lock = false): Promise<CanvasRow> {
    resourceId(id, "画布 ID");
    if (lock) {
        const [locked] = await rows<{ id: number }>(db, "SELECT id FROM canvases WHERE user_id = ? AND id = ? AND deleted_at IS NULL FOR UPDATE", [user, id]);
        if (!locked) throw new HttpError(404, "画布不存在");
    }
    const [canvas] = await rows<CanvasRow>(db, `SELECT ${canvasColumns} FROM ${canvasSource} WHERE c.user_id = ? AND c.id = ? AND c.deleted_at IS NULL`, [user, id]);
    if (!canvas) throw new HttpError(404, "画布不存在");
    return canvas;
}

function requireRevision(canvas: CanvasRow, revision: number) {
    if (Number(canvas.revision) !== revision) throw new HttpError(409, "画布已在其他页面更新，请重新读取后再保存");
}

async function readGraph(db: Database, canvas: CanvasRow): Promise<CanvasGraph> {
    const id = canvas.id;
    const nodes = await rows<NodeRow>(db, `SELECT id,type,title,x,y,width,height,sort_order,NULLIF(parent_node_id,0) AS parent_node_id,
        NULLIF(version_owner_node_id,0) AS version_owner_node_id,
        CAST(data_json AS CHAR) AS data_json FROM canvas_nodes WHERE canvas_id = ? ORDER BY sort_order,id`, [id]);
    const connections = await rows<EdgeRow>(db, `SELECT id,from_node_id,to_node_id,NULLIF(from_handle_id,'') AS from_handle_id,
        NULLIF(to_handle_id,'') AS to_handle_id,sort_order,CAST(data_json AS CHAR) AS data_json FROM canvas_connections WHERE canvas_id = ? ORDER BY sort_order,id`, [id]);
    const [timeline] = await rows<{ settings_json: string }>(db, "SELECT CAST(settings_json AS CHAR) AS settings_json FROM canvas_timelines WHERE canvas_id = ?", [id]);
    const clips = timeline ? await rows<ClipRow>(db, `SELECT id,track_id,start_ms,duration_ms,sort_order,CAST(data_json AS CHAR) AS data_json
        FROM canvas_timeline_clips WHERE canvas_id = ? ORDER BY sort_order,id`, [id]) : [];
    return { canvas, nodes, connections, timeline: timeline ? { ...timeline, clips } : null };
}

async function insert(db: Database, prefix: string, data: Sql[][], suffix = "") {
    if (!data.length) return;
    const tuple = `(${placeholders(data[0].length)})`;
    for (let start = 0; start < data.length; start += chunkSize) {
        const part = data.slice(start, start + chunkSize);
        await db.execute(`${prefix} ${part.map(() => tuple).join(",")} ${suffix}`, part.flat());
    }
}

async function eachChunk<T>(list: T[], call: (part: T[]) => Promise<void>) {
    for (let start = 0; start < list.length; start += chunkSize) await call(list.slice(start, start + chunkSize));
}

async function deleteIds(db: Database, table: Collection, canvas: number, ids: number[]) {
    await eachChunk(ids, async part => {
        await db.execute(`DELETE FROM ${table} WHERE canvas_id = ? AND id IN (${placeholders(part.length)})`, [canvas, ...part]);
    });
}

async function requireExistingIds(db: Database, table: Collection, canvas: number, changes: { id: CanvasInputId }[]) {
    const ids = changes.flatMap(row => typeof row.id === "number" ? [row.id] : []);
    await eachChunk(ids, async part => {
        const found = await rows<{ id: number }>(db, `SELECT id FROM ${table} WHERE canvas_id = ? AND id IN (${placeholders(part.length)})`, [canvas, ...part]);
        if (found.length !== part.length) throw new HttpError(409, "要更新的记录不存在或不属于当前画布，请重新读取后再保存");
    });
}

async function allocateIds<T extends { id: CanvasInputId }>(changes: T[], create: (row: T) => Promise<number>) {
    const allocated = new Map<string, number>();
    for (const row of changes) {
        if (typeof row.id === "string") allocated.set(row.id, await create(row));
    }
    return Object.fromEntries(allocated);
}

function resolveId(id: CanvasInputId, allocated: Record<string, number>, field: string): number {
    if (typeof id === "number") return id;
    if (!Object.hasOwn(allocated, id)) invalid(field);
    return allocated[id];
}

function remapDocument(input: string, ids: CanvasIdMaps): string {
    const document: unknown = JSON.parse(input);
    const remapped = remapCanvasReferences(document, ids);
    return document === remapped ? input : JSON.stringify(remapped);
}

function createNodeIds(db: Database, canvas: number, nodes: NodeRow<CanvasInputId>[]) {
    return allocateIds(nodes, row => insertId(db, `INSERT INTO canvas_nodes (canvas_id,type,title,x,y,width,height,sort_order,data_json)
        VALUES (?,?,?,?,?,?,?,?,?)`, [canvas, row.type, row.title, row.x, row.y, row.width, row.height, row.sort_order, "{}"]));
}

function writeNodes(db: Database, canvas: number, nodes: NodeRow[]) {
    return insert(db, `INSERT INTO canvas_nodes (canvas_id,id,type,title,x,y,width,height,sort_order,parent_node_id,version_owner_node_id,data_json) VALUES`,
        nodes.map(row => [canvas, row.id, row.type, row.title, row.x, row.y, row.width, row.height, row.sort_order, row.parent_node_id ?? 0, row.version_owner_node_id ?? 0, row.data_json]),
        `ON DUPLICATE KEY UPDATE type=VALUES(type),title=VALUES(title),x=VALUES(x),y=VALUES(y),width=VALUES(width),height=VALUES(height),sort_order=VALUES(sort_order),parent_node_id=VALUES(parent_node_id),version_owner_node_id=VALUES(version_owner_node_id),data_json=VALUES(data_json)`);
}

async function validateEdgeEndpoints(db: Database, canvas: number, edges: DraftEdge[]) {
    const endpoints = [...new Set(edges.flatMap(edge => [edge.from_node_id, edge.to_node_id]))];
    await eachChunk(endpoints, async part => {
        const found = await rows<{ id: number }>(db, `SELECT id FROM canvas_nodes WHERE canvas_id = ? AND id IN (${placeholders(part.length)})`, [canvas, ...part]);
        if (found.length !== part.length) throw new HttpError(400, "连线端点不属于当前画布或已删除");
    });
}

function createEdgeIds(db: Database, canvas: number, edges: DraftEdge[]) {
    return allocateIds(edges, row => insertId(db, `INSERT INTO canvas_connections (canvas_id,from_node_id,to_node_id,from_handle_id,to_handle_id,sort_order,data_json)
        VALUES (?,?,?,?,?,?,?)`, [canvas, row.from_node_id, row.to_node_id, row.from_handle_id ?? "", row.to_handle_id ?? "", row.sort_order, "{}"]));
}

function writeEdges(db: Database, canvas: number, edges: EdgeRow[]) {
    return insert(db, "INSERT INTO canvas_connections (canvas_id,id,from_node_id,to_node_id,from_handle_id,to_handle_id,sort_order,data_json) VALUES",
        edges.map(row => [canvas, row.id, row.from_node_id, row.to_node_id, row.from_handle_id ?? "", row.to_handle_id ?? "", row.sort_order, row.data_json]));
}

function createClipIds(db: Database, canvas: number, clips: ClipRow<CanvasInputId>[]) {
    return allocateIds(clips, row => insertId(db, `INSERT INTO canvas_timeline_clips (canvas_id,track_id,start_ms,duration_ms,sort_order,data_json)
        VALUES (?,?,?,?,?,?)`, [canvas, row.track_id, row.start_ms, row.duration_ms, row.sort_order, "{}"]));
}

function writeClips(db: Database, canvas: number, clips: ClipRow[]) {
    return insert(db, "INSERT INTO canvas_timeline_clips (canvas_id,id,track_id,start_ms,duration_ms,sort_order,data_json) VALUES",
        clips.map(row => [canvas, row.id, row.track_id, row.start_ms, row.duration_ms, row.sort_order, row.data_json]),
        "ON DUPLICATE KEY UPDATE track_id=VALUES(track_id),start_ms=VALUES(start_ms),duration_ms=VALUES(duration_ms),sort_order=VALUES(sort_order),data_json=VALUES(data_json)");
}

const mediaFields = new Set([
    "storageKey", "storage_key", "resourceKey", "previewStorageKey", "resultStorageKey", "maskStorageKey",
    "drawingPreviewStorageKey", "directorCoverStorageKey", "url", "publicUrl", "public_url", "dataUrl", "dataURL", "data_url",
    "previewUrl", "previewContent", "coverUrl", "coverDataUrl", "themeCover", "characterCoverUrl", "directImageUrl",
    "drawingPreviewUrl", "directorCoverUrl", "sourceUrl", "mediaUrl", "imageUrl", "videoUrl", "audioUrl", "resultUrl", "thumbnailUrl",
    "resultUrls", "imageUrls", "videoUrls", "audioUrls",
]);
const mediaNodeTypes = new Set(["image", "video", "audio", "panorama", "model"]);
const embeddedMedia = /^data:(?:image\/|video\/|audio\/|model\/|application\/octet-stream)/i;
const localMediaKey = /^(?:(?:generation-|external-)?(?:image|video|audio)|file|media|model|resource|director-clay|video-reference|audio-reference|(?:canvas-)?drawing(?:-preview|-render|-image)?):/i;
const localResourcePath = /^(?:\/api)?\/resources\/[^/?#]+\/(?:file|playback)(?:[?#]|$)/i;
const providerKeyPrefix = "storage-provider:";

function isLoopbackMediaHost(hostname: string) {
    const host = hostname.replace(/\.$/, "");
    return host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "[::]"
        || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i.test(host);
}

function fileUrls(documents: FileDocument[]) {
    const urls = new Map<string, boolean>();
    const remaining = documents.map(document => ({ value: JSON.parse(document.json) as unknown, field: "", mediaNode: document.mediaNode, media: false }));
    while (remaining.length) {
        const { value, field, mediaNode, media } = remaining.pop()!;
        if (media && typeof value === "string") {
            const reference = value.trim();
            if (/^blob:/i.test(reference) || embeddedMedia.test(reference) || localMediaKey.test(reference) || localResourcePath.test(reference)) {
                throw new HttpError(422, "画布含本机素材，请先上传到存储提供者再保存");
            }
            const managed = reference.startsWith(providerKeyPrefix);
            const input = managed ? reference.slice(providerKeyPrefix.length) : reference;
            const url = /^https?:\/\//i.test(input) ? URL.parse(input) : null;
            if (url && isLoopbackMediaHost(url.hostname)) throw new HttpError(422, "画布含本机素材地址，请先上传到存储提供者再保存");
            if (url?.protocol === "https:" && !url.username && !url.password) {
                // 蓝本地址登记时无查询参数。预览参数和片段不改变同一来源、路径的对象归属。
                const original = `${url.origin}${url.pathname}`;
                if (original.length <= 1536) {
                    urls.set(original, managed || urls.get(original) === true);
                    continue;
                }
            }
            if (managed) throw new HttpError(422, "存储提供者文件引用无效，请重新上传后再保存");
        } else if (Array.isArray(value)) {
            for (const item of value) remaining.push({ value: item, field, mediaNode, media });
        } else if (value && typeof value === "object") {
            const object = value as Record<string, unknown>;
            const hasMediaContent = (field === "metadata" && (mediaNode || (typeof object.mimeType === "string" && /^(?:image|video|audio|model)\//i.test(object.mimeType))))
                || field === "videoPreview" || field === "videoTrimSource" || (field === "directMedia" && object.kind !== "text");
            for (const [key, item] of Object.entries(object)) {
                remaining.push({ value: item, field: key, mediaNode, media: mediaFields.has(key) || (key === "content" && hasMediaContent === true) });
            }
        }
    }
    return urls;
}

async function writeFileReferences(db: Database, user: number, canvas: number, changes: FileChange[]) {
    if (!changes.length) return;
    const filesByUrl = new Map<string, number>();
    const allUrls = new Set<string>();
    const owners = new Map<FileOwner, number[]>();
    const entries = changes.map(change => {
        const ids = owners.get(change.kind) ?? [];
        ids.push(change.id);
        owners.set(change.kind, ids);
        const urls = fileUrls(change.documents ?? []);
        for (const url of urls.keys()) allUrls.add(url);
        return { change, urls };
    });
    await eachChunk([...allUrls].sort(), async urls => {
        const files = await rows<{ id: number; public_url: string; status: number }>(db,
            `SELECT id,public_url,status FROM files WHERE user_id = ? AND public_url IN (${placeholders(urls.length)}) ORDER BY public_url FOR UPDATE`, [user, ...urls]);
        for (const file of files) {
            if (file.status !== FILE_STATUS.ready) throw new HttpError(422, "关联文件尚不可用，请检查上传状态后重试");
            filesByUrl.set(file.public_url, file.id);
        }
    });
    const references: Sql[][] = [];
    for (const { change, urls } of entries) {
        const fileIds = new Set<number>();
        for (const [url, managed] of urls) {
            const fileId = filesByUrl.get(url);
            if (fileId) fileIds.add(fileId);
            else if (managed) throw new HttpError(422, "存储提供者文件尚未登记，请重新上传后再保存");
        }
        for (const fileId of fileIds) references.push([canvas, FILE_OWNER[change.kind], change.id, fileId]);
    }
    for (const [kind, ids] of owners) await eachChunk(ids, async part => {
        await db.execute(`DELETE FROM file_references WHERE canvas_id = ? AND owner_type = ? AND owner_id IN (${placeholders(part.length)})`, [canvas, FILE_OWNER[kind], ...part]);
    });
    await insert(db, "INSERT INTO file_references (canvas_id,owner_type,owner_id,file_id) VALUES", references);
}

function documentChanges(kind: FileOwner, upserts: { id: number; data_json: string; type?: string }[], deletes: number[] = []): FileChange[] {
    return [
        ...deletes.map(id => ({ kind, id })),
        ...upserts.map(row => ({ kind, id: row.id, documents: [{ json: row.data_json, mediaNode: kind === "node" && mediaNodeTypes.has(row.type ?? "") }] })),
    ];
}

function graphChanges(graph: CanvasGraph): FileChange[] {
    const { canvas, nodes, connections, timeline } = graph;
    return [
        { kind: "canvas", id: canvas.id, documents: [{ json: canvas.settings_json }] },
        ...documentChanges("node", nodes), ...documentChanges("connection", connections),
        ...(timeline ? [{ kind: "timeline" as const, id: canvas.id, documents: [{ json: timeline.settings_json }] }, ...documentChanges("clip", timeline.clips)] : []),
    ];
}

type NodeLink = Pick<NodeRow, "id" | "parent_node_id" | "version_owner_node_id">;

async function validateNodeLinks(db: Database, canvas: number, upserts: NodeRow[]) {
    const known = new Map<number, NodeLink>(upserts.map(item => [item.id, item]));
    let frontier: NodeLink[] = upserts;
    while (frontier.length) {
        const ids = new Set<number>();
        for (const item of frontier) {
            if (item.parent_node_id && !known.has(item.parent_node_id)) ids.add(item.parent_node_id);
            if (item.version_owner_node_id && !known.has(item.version_owner_node_id)) ids.add(item.version_owner_node_id);
        }
        frontier = [];
        await eachChunk([...ids], async part => {
            const found = await rows<NodeLink>(db, `SELECT id,parent_node_id,version_owner_node_id FROM canvas_nodes WHERE canvas_id = ? AND id IN (${placeholders(part.length)})`, [canvas, ...part]);
            if (found.length !== part.length) throw new HttpError(400, "父节点或版本所属节点不属于当前画布");
            found.forEach(item => known.set(item.id, item));
            frontier.push(...found);
        });
    }
    for (const item of upserts) {
        if (item.version_owner_node_id && known.get(item.version_owner_node_id)?.version_owner_node_id) invalid("版本所属节点");
        const visited = new Set([item.id]);
        let parent = item.parent_node_id;
        while (parent) {
            if (visited.has(parent)) invalid("节点分组存在循环");
            visited.add(parent);
            parent = known.get(parent)?.parent_node_id ?? null;
        }
    }
}

async function expandVersionDeletes(db: Database, canvas: number, requested: number[]) {
    let owners = requested;
    const removed = new Set(requested);
    while (owners.length) {
        const discovered: number[] = [];
        await eachChunk(owners, async part => {
            const versions = await rows<{ id: number }>(db, `SELECT id FROM canvas_nodes WHERE canvas_id = ? AND version_owner_node_id IN (${placeholders(part.length)})`, [canvas, ...part]);
            for (const { id } of versions) {
                if (removed.has(id)) continue;
                removed.add(id);
                discovered.push(id);
            }
        });
        owners = discovered;
    }
    return [...removed];
}

async function incidentEdges(db: Database, canvas: number, deletedNodes: number[]) {
    const ids = new Set<number>();
    await eachChunk(deletedNodes, async part => {
        const entries = await rows<{ id: number }>(db, `SELECT id FROM canvas_connections WHERE canvas_id = ?
            AND (from_node_id IN (${placeholders(part.length)}) OR to_node_id IN (${placeholders(part.length)}))`, [canvas, ...part, ...part]);
        for (const { id } of entries) ids.add(id);
    });
    return [...ids];
}

async function writeTimeline(db: Database, canvas: number, settings: string, clips: ClipRow[], deletedClips: number[] = []) {
    await db.execute("INSERT INTO canvas_timelines (canvas_id,settings_json) VALUES (?,?) ON DUPLICATE KEY UPDATE settings_json=VALUES(settings_json)", [canvas, settings]);
    await deleteIds(db, "canvas_timeline_clips", canvas, deletedClips);
    await writeClips(db, canvas, clips);
}

function readDrawings(db: Database, canvas: number) {
    return rows<DrawingRow>(db, `SELECT ${drawingColumns} FROM canvas_drawings WHERE canvas_id = ? AND deleted_at IS NULL ORDER BY id`, [canvas]);
}

async function readDrawing(db: Database, canvas: number, id: number) {
    const [drawing] = await rows<DrawingRow>(db, `SELECT ${drawingColumns} FROM canvas_drawings WHERE canvas_id = ? AND id = ? AND deleted_at IS NULL`, [canvas, id]);
    if (!drawing) throw new HttpError(404, "画板不存在");
    return drawing;
}

function readDrawingDocument(body: Record<string, unknown>) {
    if (body.engine !== "excalidraw") invalid("画板引擎");
    return json(body.document_json, "画板 document_json");
}

async function checkpoint(db: Database, user: number, graph: CanvasGraph, drawings: DrawingRow[], reason: RevisionRow["reason"]) {
    const canvas = graph.canvas;
    const snapshot: RevisionSnapshot = { graph, drawings };
    const snapshotJson = JSON.stringify(snapshot);
    const id = await insertId(db, `INSERT INTO canvas_revisions (canvas_id,revision,title,node_count,connection_count,payload_bytes,reason,content_updated_at,snapshot_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP())`, [canvas.id, canvas.revision, canvas.canvas_title || canvas.project_title, graph.nodes.length, graph.connections.length,
        Buffer.byteLength(snapshotJson, "utf8"), REVISION_REASON[reason], canvas.updated_at, snapshotJson]);
    const documents = [...graphChanges(graph).flatMap(change => change.documents ?? []), ...drawings.map(drawing => ({ json: drawing.document_json }))];
    await writeFileReferences(db, user, canvas.id, [{ kind: "revision", id, documents }]);
}

async function readCheckpoint(db: Database, canvas: number, id: number) {
    resourceId(id, "版本 ID");
    const [row] = await rows<RevisionRow & { snapshot_json: string }>(db,
        `SELECT ${revisionColumns},CAST(snapshot_json AS CHAR) AS snapshot_json FROM canvas_revisions WHERE canvas_id = ? AND id = ?`, [canvas, id]);
    if (!row) throw new HttpError(404, "画布版本不存在");
    const { snapshot_json, ...revision } = row;
    return { revision, snapshot: JSON.parse(snapshot_json) as RevisionSnapshot };
}

export function createCanvasRepository(pool: Pool) {
    return {
        list(userId: number) {
            return rows<CanvasRow>(pool, `SELECT ${canvasColumns} FROM ${canvasSource} WHERE c.user_id = ? AND c.deleted_at IS NULL ORDER BY c.updated_at DESC,c.id DESC`, [userId]);
        },

        listDeleted(userId: number) {
            return rows<DeletedCanvasRow>(pool, `SELECT ${canvasColumns}, CAST(c.deleted_at AS CHAR) AS deleted_at
                FROM ${canvasSource} WHERE c.user_id = ? AND c.deleted_at IS NOT NULL ORDER BY c.deleted_at DESC,c.id DESC`, [userId]);
        },

        get(userId: number, id: number) {
            return transaction(pool, async db => readGraph(db, await requireCanvas(db, userId, id)), true);
        },

        async create(userId: number, input: CreateCanvasInput) {
            const body = record(input, "新画布");
            const projectId = body.project_id === undefined ? undefined : resourceId(body.project_id, "项目 ID");
            const name = title(body.canvas_title, "画布名称", 255);
            const projectName = projectTitle(body.project_title);
            const settings = json(body.settings_json, "settings_json");
            return transaction(pool, async db => {
                let project = projectId;
                if (project === undefined) {
                    project = await insertId(db, "INSERT INTO projects (user_id,title) VALUES (?,?)", [userId, projectName]);
                } else {
                    const [existing] = await rows<{ id: number }>(db, "SELECT id FROM projects WHERE user_id = ? AND id = ? FOR UPDATE", [userId, project]);
                    if (!existing) throw new HttpError(404, "项目不存在");
                }
                const id = await insertId(db, `INSERT INTO canvases (user_id,project_id,canvas_title,settings_json)
                    VALUES (?,?,?,?)`, [userId, project, name, settings]);
                await writeFileReferences(db, userId, id, [{ kind: "canvas", id, documents: [{ json: settings }] }]);
                return requireCanvas(db, userId, id);
            });
        },

        async patch(userId: number, id: number, input: PatchCanvasInput) {
            const patch = readPatch(input);
            return transaction(pool, async db => {
                const canvas = await requireCanvas(db, userId, id, true);
                requireRevision(canvas, patch.base);
                await requireExistingIds(db, "canvas_nodes", id, patch.upsertNodes);
                await requireExistingIds(db, "canvas_connections", id, patch.upsertEdges);
                if (patch.timeline) await requireExistingIds(db, "canvas_timeline_clips", id, patch.timeline.upserts);
                if (patch.projectTitle !== undefined) {
                    await db.execute("UPDATE projects SET title = ?, updated_at = UTC_TIMESTAMP() WHERE user_id = ? AND id = ?", [patch.projectTitle, userId, canvas.project_id]);
                }
                const deletedNodes = await expandVersionDeletes(db, id, patch.deleteNodes);
                validateChange(patch.upsertNodes, deletedNodes, "节点");
                const removedEdges = [...new Set([...patch.deleteEdges, ...await incidentEdges(db, id, deletedNodes)])];
                const changedEdges = new Set(patch.upsertEdges.flatMap(row => typeof row.id === "number" ? [row.id] : []));
                await deleteIds(db, "canvas_connections", id, [...new Set([...removedEdges, ...changedEdges])]);
                await eachChunk(deletedNodes, async part => {
                    // Ordinary groups detach their children. The editor sends workflow-owned deletions explicitly.
                    await db.execute(`UPDATE canvas_nodes SET parent_node_id = 0 WHERE canvas_id = ? AND parent_node_id IN (${placeholders(part.length)})`, [id, ...part]);
                });
                await deleteIds(db, "canvas_nodes", id, deletedNodes);

                // 先在事务内取得正式主键，再写入端点、分组关系和内嵌节点引用。
                const nodes = await createNodeIds(db, id, patch.upsertNodes);
                const resolveNode = (nodeId: CanvasInputId, field: string) => resolveId(nodeId, nodes, field);
                const draftEdges: DraftEdge[] = patch.upsertEdges.map(row => {
                    const from = resolveNode(row.from_node_id, "连线起点");
                    const to = resolveNode(row.to_node_id, "连线终点");
                    if (from === to) invalid("连线端点");
                    return { ...row, from_node_id: from, to_node_id: to };
                });
                await validateEdgeEndpoints(db, id, draftEdges);
                const connections = await createEdgeIds(db, id, draftEdges);
                const clips = await createClipIds(db, id, patch.timeline?.upserts ?? []);
                const idMaps: CanvasIdMaps = { nodes, connections, clips };

                const savedNodes: NodeRow[] = patch.upsertNodes.map(row => ({
                    ...row,
                    id: resolveNode(row.id, "节点 ID"),
                    parent_node_id: row.parent_node_id === null ? null : resolveNode(row.parent_node_id, "父节点 ID"),
                    version_owner_node_id: row.version_owner_node_id === null ? null : resolveNode(row.version_owner_node_id, "版本所属节点 ID"),
                    data_json: remapDocument(row.data_json, idMaps),
                }));
                await validateNodeLinks(db, id, savedNodes);
                await writeNodes(db, id, savedNodes);
                const savedEdges: EdgeRow[] = draftEdges.map(row => ({
                    ...row,
                    id: resolveId(row.id, connections, "连线 ID"),
                    data_json: remapDocument(row.data_json, idMaps),
                }));
                await writeEdges(db, id, savedEdges.filter(row => changedEdges.has(row.id)));
                for (const row of savedEdges) {
                    if (!changedEdges.has(row.id) && row.data_json !== "{}") {
                        await db.execute("UPDATE canvas_connections SET data_json = ? WHERE canvas_id = ? AND id = ?", [row.data_json, id, row.id]);
                    }
                }

                const changes = [
                    ...documentChanges("node", savedNodes, deletedNodes),
                    ...documentChanges("connection", savedEdges, removedEdges.filter(edgeId => !changedEdges.has(edgeId))),
                ];
                const settings = patch.settings === undefined ? undefined : remapDocument(patch.settings, idMaps);
                if (settings !== undefined) changes.push({ kind: "canvas", id, documents: [{ json: settings }] });
                if (patch.timeline === null) {
                    await db.execute("DELETE FROM canvas_timeline_clips WHERE canvas_id = ?", [id]);
                    await db.execute("DELETE FROM canvas_timelines WHERE canvas_id = ?", [id]);
                    await db.execute("DELETE FROM file_references WHERE canvas_id = ? AND owner_type IN (?,?)", [id, FILE_OWNER.timeline, FILE_OWNER.clip]);
                } else if (patch.timeline) {
                    const { settings, upserts, deletes } = patch.timeline;
                    const timelineSettings = remapDocument(settings, idMaps);
                    const savedClips: ClipRow[] = upserts.map(row => ({
                        ...row,
                        id: resolveId(row.id, clips, "片段 ID"),
                        data_json: remapDocument(row.data_json, idMaps),
                    }));
                    await writeTimeline(db, id, timelineSettings, savedClips, deletes);
                    changes.push({ kind: "timeline", id, documents: [{ json: timelineSettings }] });
                    changes.push(...documentChanges("clip", savedClips, deletes));
                }
                await writeFileReferences(db, userId, id, changes);
                await db.execute(`UPDATE canvases SET canvas_title = ?, settings_json = ?, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                    WHERE user_id = ? AND id = ?`, [patch.canvasTitle ?? canvas.canvas_title, settings ?? canvas.settings_json, userId, id]);
                const updated = await requireCanvas(db, userId, id);
                if (patch.checkpoint) await checkpoint(db, userId, await readGraph(db, updated), await readDrawings(db, id), "manual");
                return { revision: Number(updated.revision), updated_at: updated.updated_at, project_title: updated.project_title, canvas_title: updated.canvas_title, id_maps: idMaps };
            });
        },

        remove(userId: number, id: number) {
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id, true);
                await db.execute("UPDATE canvases SET deleted_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(), revision = revision + 1 WHERE user_id = ? AND id = ?", [userId, id]);
            });
        },

        undelete(userId: number, id: number) {
            resourceId(id, "画布 ID");
            return transaction(pool, async db => {
                const [stored] = await rows<{ deleted_at: string | null }>(db, "SELECT deleted_at FROM canvases WHERE user_id = ? AND id = ? FOR UPDATE", [userId, id]);
                if (!stored) throw new HttpError(404, "画布不存在");
                if (stored.deleted_at) {
                    await db.execute(`UPDATE canvases SET deleted_at = NULL, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                        WHERE user_id = ? AND id = ?`, [userId, id]);
                }
                return requireCanvas(db, userId, id);
            });
        },

        purge(userId: number, id: number) {
            resourceId(id, "画布 ID");
            return transaction(pool, async db => {
                const [stored] = await rows<{ project_id: number }>(db, "SELECT project_id FROM canvases WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL FOR UPDATE", [userId, id]);
                if (!stored) throw new HttpError(404, "回收站中没有这张画布");
                const project = [userId, stored.project_id];
                // 创建画布会先锁同一项目行，防止清理空项目时并发新增画布。
                await db.execute("SELECT id FROM projects WHERE user_id = ? AND id = ? FOR UPDATE", project);
                await db.execute("DELETE FROM file_references WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_revisions WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_drawings WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_connections WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_nodes WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_timeline_clips WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_timelines WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvases WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL", [userId, id]);
                const [remaining] = await rows<{ id: number }>(db, "SELECT id FROM canvases WHERE user_id = ? AND project_id = ? LIMIT 1", project);
                if (!remaining) await db.execute("DELETE FROM projects WHERE user_id = ? AND id = ?", project);
            });
        },

        listRevisions(userId: number, id: number) {
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id);
                return rows<RevisionRow>(db, `SELECT ${revisionColumns} FROM canvas_revisions
                    WHERE canvas_id = ? ORDER BY revision DESC,canvas_revisions.created_at DESC,canvas_revisions.reason DESC,id DESC`, [id]);
            }, true);
        },

        getRevision(userId: number, id: number, revisionId: number) {
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id);
                const { revision, snapshot } = await readCheckpoint(db, id, revisionId);
                return { graph: snapshot.graph, revision };
            }, true);
        },

        restoreRevision(userId: number, id: number, revisionId: number, baseRevision: number) {
            return transaction(pool, async db => {
                const current = await requireCanvas(db, userId, id, true);
                requireRevision(current, integer(baseRevision, "base_revision"));
                const { snapshot: { graph, drawings } } = await readCheckpoint(db, id, revisionId);
                await checkpoint(db, userId, await readGraph(db, current), await readDrawings(db, id), "before_restore");
                await db.execute("DELETE FROM canvas_connections WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_nodes WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_timeline_clips WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM canvas_timelines WHERE canvas_id = ?", [id]);
                await db.execute("DELETE FROM file_references WHERE canvas_id = ? AND owner_type <> ?", [id, FILE_OWNER.revision]);
                // 快照来自当前画布的已提交记录，恢复时保留这些已分配的正式 ID。
                await writeNodes(db, id, graph.nodes);
                await writeEdges(db, id, graph.connections);
                if (graph.timeline) await writeTimeline(db, id, graph.timeline.settings_json, graph.timeline.clips);
                await db.execute(`UPDATE canvas_drawings SET deleted_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                    WHERE canvas_id = ? AND deleted_at IS NULL`, [id]);
                const [{ restored_at }] = await rows<{ restored_at: string }>(db, "SELECT CAST(UTC_TIMESTAMP() AS CHAR) AS restored_at");
                await insert(db, "INSERT INTO canvas_drawings (canvas_id,id,revision,engine,document_json,updated_at) VALUES",
                    drawings.map(drawing => [id, drawing.id, Number(drawing.revision) + 1, drawing.engine, drawing.document_json, restored_at]),
                    `ON DUPLICATE KEY UPDATE revision=GREATEST(revision+1,VALUES(revision)),engine=VALUES(engine),document_json=VALUES(document_json),updated_at=VALUES(updated_at),deleted_at=NULL`);
                await writeFileReferences(db, userId, id, [...graphChanges(graph), ...drawings.map(drawing => ({ kind: "drawing" as const, id: drawing.id, documents: [{ json: drawing.document_json }] }))]);
                await db.execute(`UPDATE canvases SET canvas_title = ?, settings_json = ?, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                    WHERE user_id = ? AND id = ?`, [graph.canvas.canvas_title, graph.canvas.settings_json, userId, id]);
                return readGraph(db, await requireCanvas(db, userId, id));
            });
        },

        getDrawing(userId: number, id: number, drawingId: number) {
            resourceId(drawingId, "画板 ID");
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id);
                return readDrawing(db, id, drawingId);
            }, true);
        },

        createDrawing(userId: number, id: number, input: CreateDrawingInput) {
            const document = readDrawingDocument(record(input, "画板"));
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id, true);
                const drawingId = await insertId(db, `INSERT INTO canvas_drawings (canvas_id,revision,engine,document_json,updated_at)
                    VALUES (?,1,'excalidraw',?,UTC_TIMESTAMP())`, [id, document]);
                await writeFileReferences(db, userId, id, [{ kind: "drawing", id: drawingId, documents: [{ json: document }] }]);
                return readDrawing(db, id, drawingId);
            });
        },

        putDrawing(userId: number, id: number, drawingId: number, input: PutDrawingInput) {
            resourceId(drawingId, "画板 ID");
            const body = record(input, "画板");
            const base = integer(body.base_revision, "base_revision");
            const document = readDrawingDocument(body);
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id, true);
                const [previous] = await rows<{ revision: number; removed: number }>(db, "SELECT revision,deleted_at IS NOT NULL AS removed FROM canvas_drawings WHERE canvas_id = ? AND id = ?", [id, drawingId]);
                if (!previous) throw new HttpError(404, "画板不存在");
                if (previous.removed) throw new HttpError(409, "画板已删除，请重新读取画布");
                if (Number(previous.revision) !== base) throw new HttpError(409, "画板已更新，请重新读取后再保存");
                await db.execute(`UPDATE canvas_drawings SET revision = revision + 1, document_json = ?, updated_at = UTC_TIMESTAMP()
                    WHERE canvas_id = ? AND id = ?`, [document, id, drawingId]);
                await writeFileReferences(db, userId, id, [{ kind: "drawing", id: drawingId, documents: [{ json: document }] }]);
                return readDrawing(db, id, drawingId);
            });
        },

        removeDrawing(userId: number, id: number, drawingId: number) {
            resourceId(drawingId, "画板 ID");
            return transaction(pool, async db => {
                await requireCanvas(db, userId, id, true);
                await db.execute(`UPDATE canvas_drawings SET deleted_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(), revision = revision + 1
                    WHERE canvas_id = ? AND id = ? AND deleted_at IS NULL`, [id, drawingId]);
                await writeFileReferences(db, userId, id, [{ kind: "drawing", id: drawingId }]);
            });
        },
    };
}
