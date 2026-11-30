import { file, serve } from "bun";
import { resolve, relative } from "node:path";
import { arkConnectionApi } from "./ark-provider.ts";
import { createArkTaskService } from "./ark-tasks.ts";
import { createCanvasRepository } from "./canvas-repository.ts";
import { createFileRepository } from "./file-repository.ts";
import { HttpError } from "./http-error.ts";
import { openDatabase, resourceId } from "./database.ts";
import { createSessionAuth } from "./session.ts";
import { createUserSettingsRepository, MAX_SETTINGS_BYTES } from "./user-settings-repository.ts";
import { findOwner } from "./users.ts";

const systemSecret = process.env.CANVAS_SYSTEM_SECRET;
if (!systemSecret || systemSecret.length < 32) throw new Error("请设置至少 32 个字符的 CANVAS_SYSTEM_SECRET");
const pool = openDatabase();
const auth = createSessionAuth(pool, systemSecret);
if (!await findOwner(pool)) throw new Error("请先运行 bun run user:create 创建画布登录账号");
const canvases = createCanvasRepository(pool);
const files = createFileRepository(pool);
const settings = createUserSettingsRepository(pool, systemSecret);
const generationTasks = createArkTaskService(pool, settings, files);
const webRoot = resolve(import.meta.dirname, "../dist");

function json(value: unknown, status = 200) {
    return Response.json(value ?? null, { status, headers: { "Cache-Control": "no-store" } });
}

async function readLimitedJson(request: Request, limit: number): Promise<unknown> {
    if (Number(request.headers.get("content-length")) > limit) throw new HttpError(413, "设置内容超过大小限制");
    const reader = request.body?.getReader();
    if (!reader) throw new HttpError(400, "请求 JSON 无效");
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > limit) {
                void reader.cancel().catch(() => undefined);
                throw new HttpError(413, "设置内容超过大小限制");
            }
            chunks.push(chunk.value);
        }
    } finally {
        reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

async function body<T>(request: Request, limit?: number): Promise<T> {
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") throw new HttpError(415, "请提交 JSON");
    const value: unknown = await (limit === undefined ? request.json() : readLimitedJson(request, limit)).catch((error) => {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "请求 JSON 无效");
    });
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "请求须为 JSON 对象");
    return value as T;
}

function routeId(value: string) {
    const decoded = decodeURIComponent(value);
    if (!/^[1-9]\d*$/u.test(decoded)) throw new HttpError(400, "资源标识无效");
    return resourceId(Number(decoded), "资源标识");
}

async function api(request: Request, url: URL) {
    auth.checkOrigin(request);
    const [resource, rawId, part, rawChild, action, ...extra] = url.pathname.slice("/canvas-sync/".length).split("/");
    const method = request.method;
    if (resource === "session" && rawId === undefined) {
        if (method === "POST") return json(await auth.login(await body(request)));
        if (method === "GET") return json({ user: await auth.read(request) });
    }
    const { id: userId } = await auth.read(request);
    if (resource === "settings" && (rawId === "models" || rawId === "storage") && part === undefined) {
        if (method === "GET") return json(await settings.get(userId, rawId));
        // 配置 JSON 作为请求中的字符串传输，转义后长度最多接近原始 JSON 的两倍。
        if (method === "PUT") return json(await settings.put(userId, rawId, await body(request, MAX_SETTINGS_BYTES * 2 + 128)));
    }
    if (resource === "ark" && part === undefined && method === "GET" && (rawId === "catalog" || rawId === "history" || rawId === "check")) {
        return json(await arkConnectionApi(request, userId, rawId, settings));
    }
    if (resource === "generation-tasks") {
        if (rawId === undefined) {
            if (method === "GET") return json(await generationTasks.list(userId, url.searchParams));
            if (method === "POST") return json(await generationTasks.create(userId, await body(request, 2 * 1024 * 1024)), 201);
        }
        if (rawId === "by-operation" && part && !rawChild && method === "GET") {
            return json(await generationTasks.byOperation(userId, decodeURIComponent(part), url.searchParams.get("canvas_id")));
        }
        if (rawId && !part) {
            if (method === "GET") return json(await generationTasks.get(userId, decodeURIComponent(rawId)));
            if (method === "DELETE") {
                await generationTasks.remove(userId, decodeURIComponent(rawId));
                return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
            }
        }
        if (rawId && part && !rawChild && method === "POST") {
            return json(await generationTasks.action(userId, decodeURIComponent(rawId), part, request.body ? await body(request, 16 * 1024) : {}));
        }
    }
    if (resource === "canvases" && rawId === undefined) {
        if (method === "GET") return json(await canvases.list(userId));
        if (method === "POST") return json(await canvases.create(userId, await body(request)), 201);
    }
    if (resource === "deleted-canvases" && rawId === undefined && method === "GET") {
        return json(await canvases.listDeleted(userId));
    }
    if (resource === "canvases" && rawId) {
        const id = routeId(rawId);
        if (!part) {
            if (method === "GET") return json(await canvases.get(userId, id));
            if (method === "PATCH") return json(await canvases.patch(userId, id, await body(request)));
            if (method === "DELETE") return json(await canvases.remove(userId, id));
        }
        if (part === "undelete" && !rawChild && method === "POST") return json(await canvases.undelete(userId, id));
        if (part === "purge" && !rawChild && method === "DELETE") return json(await canvases.purge(userId, id));
        if (part === "drawings" && !rawChild && method === "POST") return json(await canvases.createDrawing(userId, id, await body(request)), 201);
        if (part === "drawings" && rawChild && !action) {
            const drawingId = routeId(rawChild);
            if (method === "GET") return json(await canvases.getDrawing(userId, id, drawingId));
            if (method === "PUT") return json(await canvases.putDrawing(userId, id, drawingId, await body(request)));
            if (method === "DELETE") return json(await canvases.removeDrawing(userId, id, drawingId));
        }
        if (part === "revisions" && !extra.length) {
            if (!rawChild && method === "GET") return json(await canvases.listRevisions(userId, id));
            if (rawChild && !action && method === "GET") return json(await canvases.getRevision(userId, id, routeId(rawChild)));
            if (rawChild && action === "restore" && method === "POST") {
                const { base_revision } = await body<{ base_revision: number }>(request);
                return json(await canvases.restoreRevision(userId, id, routeId(rawChild), base_revision));
            }
        }
    }
    if (resource === "files" && rawId === "reserve" && !part && method === "POST") {
        return json(await files.reserve(userId, await body(request)), 201);
    }
    if (resource === "files" && rawId === "by-url" && !part && method === "GET") {
        return json(await files.getByUrl(userId, url.searchParams.get("public_url") || ""));
    }
    if (resource === "files" && rawId && part && !rawChild && method === "POST") {
        const id = routeId(rawId);
        if (part === "confirm") return json(await files.confirm(userId, id));
        if (part === "prepare-delete") return json(await files.prepareDelete(userId, id));
        if (part === "complete-delete") return json(await files.completeDelete(userId, id));
    }
    throw new HttpError(404, "接口不存在");
}

async function web(request: Request, url: URL) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    const path = decodeURIComponent(url.pathname);
    if (path.includes("\\") || path.split("/").some((segment) => segment.startsWith("."))) return new Response(null, { status: 404 });
    const target = resolve(webRoot, `.${path}`);
    if (relative(webRoot, target).startsWith("..")) return new Response(null, { status: 404 });
    if (target !== webRoot && !path.endsWith("/")) {
        const asset = file(target);
        if (await asset.exists()) return new Response(request.method === "HEAD" ? null : asset, { headers: { "Content-Type": asset.type } });
    }
    if (!request.headers.get("accept")?.includes("text/html")) return new Response(null, { status: 404 });
    const index = file(resolve(webRoot, "index.html"));
    if (!await index.exists()) return new Response("请先构建画布前端", { status: 503 });
    return new Response(request.method === "HEAD" ? null : index, { headers: { "Content-Type": index.type, "Cache-Control": "no-cache" } });
}

serve({
    hostname: process.env.CANVAS_SYNC_HOST || "127.0.0.1",
    port: Number(process.env.CANVAS_SYNC_PORT || 4319),
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request) {
        const url = new URL(request.url);
        try {
            if (url.pathname.startsWith("/canvas-sync/")) return await api(request, url);
            return await web(request, url);
        } catch (error) {
            if (error instanceof HttpError) return json({ message: error.message }, error.status);
            if (error instanceof URIError) return json({ message: "请求地址无效" }, 400);
            const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
            console.error("云端画布请求失败", request.method, url.pathname, code);
            return json({ message: "云端保存服务错误" }, 500);
        }
    },
});

generationTasks.start();
console.log(`云端画布服务已启动于端口 ${process.env.CANVAS_SYNC_PORT || 4319}`);
