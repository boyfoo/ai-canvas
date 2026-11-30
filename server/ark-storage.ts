import { createHash, randomInt } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import OSSClient from "ali-oss";
import { AwsClient } from "aws4fetch";
import type { createFileRepository } from "./file-repository.ts";
import type { ArkGeneratedOutput, ArkSettings } from "./ark-provider.ts";
import { HttpError } from "./http-error.ts";

type Kind = "image" | "video";
type Files = ReturnType<typeof createFileRepository>;
type StorageConfig = {
    type: "s3" | "aliyun_oss";
    write_endpoint: string;
    public_base_url: string;
    region: string;
    access_key_id: string;
    secret_access_key: string;
    security_token?: string;
    bucket?: string;
};

type StoredMedia = { url: string; storage_key: string; mime_type: string; bytes: number };
type StoredImage = StoredMedia & { width?: number; height?: number };
export type ArkTaskResult = {
    text?: string;
    reasoning?: string;
    tool_calls?: ArkGeneratedOutput["tool_calls"];
    images?: StoredImage[];
    video?: StoredMedia & { duration_ms?: number; last_frame?: StoredImage };
};

const MEDIA_LIMIT: Record<Kind, number> = { image: 64 * 1024 * 1024, video: 512 * 1024 * 1024 };
const EXTENSIONS: Record<string, string> = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
    "video/mp4": ".mp4", "video/quicktime": ".mov",
};

const inaccessibleAddresses = new BlockList();
for (const [network, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
    ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) inaccessibleAddresses.addSubnet(network, bits, "ipv4");
for (const [network, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
    inaccessibleAddresses.addSubnet(network, bits, "ipv6");
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

function httpsUrl(value: string) {
    const url = URL.parse(value);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new HttpError(422, "存储地址须使用无凭据的 HTTPS");
    }
    return url;
}

/** DNS 解析和实际拨号绑定同一公网 IP，TLS 仍校验原服务域名。 */
async function publicRequest(url: URL, method: "GET" | "PUT", signal: AbortSignal, headers: Record<string, string> = {}, path?: string) {
    const host = url.hostname.replace(/^\[|\]$/gu, "");
    const ip = isIP(host);
    const addresses = ip ? [{ address: host, family: ip }] : await lookup(host, { all: true });
    signal.throwIfAborted();
    const target = addresses.sort((left, right) => left.family - right.family).find(({ address, family }) => family === 4
        ? !inaccessibleAddresses.check(address, "ipv4")
        : family === 6 && globalIPv6.check(address, "ipv6") && !inaccessibleAddresses.check(address, "ipv6"));
    if (!target) {
        throw new HttpError(422, method === "GET"
            ? "生成结果地址未解析到公网 IP，请检查服务端 DNS 或代理设置"
            : "对象存储写入地址未解析到公网 IP，请检查存储端点和服务端 DNS");
    }
    return new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = httpsRequest({
            hostname: target.address, port: url.port || 443, family: target.family,
            servername: ip ? undefined : host, method, path: url.pathname + url.search, agent: false,
            headers: { ...headers, host: url.host }, signal,
        }, resolve);
        outgoing.once("error", reject);
        if (path) {
            const input = createReadStream(path);
            input.once("error", error => outgoing.destroy(error));
            outgoing.once("close", () => input.destroy());
            input.pipe(outgoing);
        } else {
            outgoing.end();
        }
    });
}

async function downloadMedia(url: URL, signal: AbortSignal) {
    for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await publicRequest(url, "GET", signal);
        const status = response.statusCode ?? 500;
        if (status >= 200 && status < 300) return response;
        response.destroy();
        if (status < 300 || status >= 400 || !response.headers.location || redirects === 3) {
            throw new HttpError(502, `获取方舟生成结果失败（HTTP ${status}）`);
        }
        url = httpsUrl(new URL(response.headers.location, url).href);
    }
    throw new HttpError(502, "方舟生成结果重定向次数过多");
}

async function downloadFile(kind: Kind, path: string, media: { url?: string; data_url?: string }, expectedMime?: string) {
    if (media.data_url) {
        const encoded = /^data:(image\/(?:png|jpeg));base64,([a-zA-Z0-9+/]+=*)$/u.exec(media.data_url);
        if (kind !== "image" || !encoded || encoded[2].length > MEDIA_LIMIT.image * 4 / 3 + 4) throw new HttpError(502, "方舟图片数据格式无效或过大");
        const buffer = Buffer.from(encoded[2], "base64");
        if (!buffer.length || buffer.length > MEDIA_LIMIT.image) throw new HttpError(502, "方舟图片结果为空或过大");
        await writeFile(path, buffer);
        return { mime_type: encoded[1], bytes: buffer.length };
    }
    if (!media.url) throw new HttpError(502, "方舟未返回生成结果地址");
    const signal = AbortSignal.timeout(180_000);
    const response = await downloadMedia(httpsUrl(media.url), signal);
    const contentType = response.headers["content-type"]?.split(";", 1)[0].toLowerCase();
    const fromUrl = Object.keys(EXTENSIONS).find(mime => mime.startsWith(`${kind}/`) && new URL(media.url!).pathname.toLowerCase().endsWith(EXTENSIONS[mime]));
    const genericType = !contentType || contentType === "application/octet-stream" || contentType === "binary/octet-stream";
    const mime_type = genericType ? fromUrl || expectedMime : contentType === "image/jpg" ? "image/jpeg" : contentType;
    const sizeHint = Number(response.headers["content-length"]);
    if (!mime_type?.startsWith(`${kind}/`) || !(mime_type in EXTENSIONS) || sizeHint > MEDIA_LIMIT[kind]) {
        response.destroy();
        throw new HttpError(502, "方舟生成结果的媒体格式无效或文件过大");
    }
    let bytes = 0;
    await pipeline(response, new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            callback(bytes > MEDIA_LIMIT[kind] ? new HttpError(502, "方舟生成结果文件过大") : undefined, chunk);
        },
    }), createWriteStream(path), { signal });
    if (!bytes || Number.isFinite(sizeHint) && bytes !== sizeHint) throw new HttpError(502, "方舟生成结果不完整");
    return { mime_type, bytes };
}

export async function requireArkStorage(userId: number, settings: ArkSettings): Promise<StorageConfig> {
    const config = await settings.readPrivateConfig(userId, "storage");
    const { type, write_endpoint, public_base_url, region, access_key_id, secret_access_key, security_token, bucket } = config ?? {};
    if ((type !== "s3" && type !== "aliyun_oss") || typeof write_endpoint !== "string" ||
        typeof public_base_url !== "string" || typeof region !== "string" || !region.trim() ||
        typeof access_key_id !== "string" || !access_key_id || typeof secret_access_key !== "string" || !secret_access_key ||
        type === "aliyun_oss" && (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket) || !/^[a-z]{2}(?:-[a-z0-9]+)+$/u.test(region))) {
        throw new HttpError(422, "请先在存储设置中配置工作区对象存储");
    }
    const publicUrl = httpsUrl(public_base_url);
    const writeUrl = write_endpoint ? httpsUrl(write_endpoint) : undefined;
    if (publicUrl.search || writeUrl?.search || type === "s3" && !writeUrl ||
        type === "aliyun_oss" && writeUrl && writeUrl.pathname !== "/") throw new HttpError(422, "工作区对象存储地址格式无效");
    return {
        type, write_endpoint: writeUrl?.href.replace(/\/+$/u, "") ?? "",
        public_base_url: publicUrl.href.replace(/\/+$/u, ""), region, access_key_id, secret_access_key,
        security_token: typeof security_token === "string" ? security_token : undefined,
        bucket: typeof bucket === "string" ? bucket : undefined,
    };
}

function uploadSigner(config: StorageConfig) {
    if (config.type === "s3") {
        const client = new AwsClient({
            accessKeyId: config.access_key_id, secretAccessKey: config.secret_access_key,
            service: "s3", region: config.region, sessionToken: config.security_token || undefined,
        });
        return async (key: string, headers: Record<string, string>) => {
            const signed = await client.sign(`${config.write_endpoint}/${key}`, {
                method: "PUT", headers: { ...headers, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
            });
            return { url: httpsUrl(signed.url), headers: Object.fromEntries(signed.headers) };
        };
    }
    const region = `oss-${config.region}`;
    const endpoint = config.write_endpoint || `https://${region}.aliyuncs.com`;
    const host = config.write_endpoint ? new URL(config.write_endpoint).host : `${config.bucket}.${region}.aliyuncs.com`;
    const client = new OSSClient({
        bucket: config.bucket, region, endpoint, cname: Boolean(config.write_endpoint),
        secure: true, authorizationV4: true, accessKeyId: config.access_key_id,
        accessKeySecret: config.secret_access_key, stsToken: config.security_token || undefined,
    });
    return async (key: string, headers: Record<string, string>) => ({
        url: httpsUrl(await client.signatureUrlV4("PUT", 900, { headers: { ...headers, host } }, key, ["host"])),
        headers,
    });
}

async function reserveArtifact(files: Files, userId: number, config: StorageConfig, uploadId: string, kind: Kind, mime: string, bytes: number) {
    const dir = kind === "image" ? "img" : "video";
    const time = new Date().toISOString().slice(0, 19).replace(/\D/gu, "");
    const start = randomInt(1000);
    for (let attempt = 0; attempt < 12; attempt++) {
        const suffix = String((start + attempt) % 1000).padStart(3, "0");
        const object_key = `${dir}/${time}${suffix}${EXTENSIONS[mime]}`;
        try {
            return await files.reserve(userId, {
                object_key, upload_id: uploadId, kind, mime_type: mime,
                public_url: `${config.public_base_url}/${object_key}`, size_bytes: bytes,
            });
        } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 409) throw error;
        }
    }
    throw new HttpError(409, "云端对象名称暂不可用，请稍后重试保存结果");
}

function storedMedia(url: string, mime_type: string, bytes: number): StoredMedia {
    return { url, storage_key: `storage-provider:${url}`, mime_type, bytes };
}

export async function persistArkOutput(userId: number, taskId: string, result: ArkGeneratedOutput, settings: ArkSettings, files: Files): Promise<ArkTaskResult> {
    if (result.text !== undefined) return { text: result.text, reasoning: result.reasoning, tool_calls: result.tool_calls };
    const config = await requireArkStorage(userId, settings);
    const destination = config.type === "aliyun_oss"
        ? [config.type, config.region, config.bucket] : [config.type, config.write_endpoint];
    const sign = uploadSigner(config);

    async function store(kind: Kind, output: string, media: { url?: string; data_url?: string }, expectedMime?: string) {
        const operationId = `ark-result-${taskId}-${output}`;
        const uploadId = `ark-result-${createHash("sha256").update(JSON.stringify([destination, operationId])).digest("hex")}`;
        const existing = await files.getByUploadId(userId, uploadId);
        if (existing?.status === "ready") return storedMedia(existing.public_url, existing.mime_type, existing.size_bytes);
        const directory = await mkdtemp(join(tmpdir(), "canvas-ark-"));
        const path = join(directory, "result");
        try {
            const { mime_type, bytes } = await downloadFile(kind, path, media, expectedMime);
            const reserved = await reserveArtifact(files, userId, config, uploadId, kind, mime_type, bytes);
            if (reserved.status === "ready") return storedMedia(reserved.public_url, mime_type, bytes);
            const signed = await sign(reserved.object_key, { "content-type": mime_type, "content-length": String(bytes) });
            const response = await publicRequest(signed.url, "PUT", AbortSignal.timeout(180_000), signed.headers, path);
            const status = response.statusCode ?? 500;
            response.destroy();
            if (status < 200 || status >= 300) throw new HttpError(502, `对象存储写入失败（HTTP ${status}）`);
            const saved = await files.confirm(userId, reserved.id);
            return storedMedia(saved.public_url, mime_type, bytes);
        } finally {
            await unlink(path).catch(() => undefined);
            await rmdir(directory).catch(() => undefined);
        }
    }

    if (result.video) {
        const video = await store("video", "video", result.video, result.video.mime_type);
        const last_frame = result.video.last_frame_url
            ? await store("image", "last-frame", { url: result.video.last_frame_url }, "image/jpeg") : undefined;
        return { video: { ...video, duration_ms: result.video.duration_ms, last_frame } };
    }
    if (!result.images?.length) throw new HttpError(502, "方舟没有返回可保存的生成结果");
    const images: StoredImage[] = [];
    for (const [index, item] of result.images.entries()) {
        images.push({ ...await store("image", `image-${index}`, item), width: item.width, height: item.height });
    }
    return { images };
}
