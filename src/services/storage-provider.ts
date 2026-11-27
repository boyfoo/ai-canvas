import dayjs from "dayjs";
import { mediaFileExtension } from "@/lib/canvas/canvas-media-download";
import { createClientId } from "@/lib/client-id";
import { APP_STATE_STORE_NAME, localForageInstance } from "@/lib/localforage-storage";
import { mediaMimeTypeFromName } from "@/lib/media-metadata";
import { getActiveUserScope, scopedStorageKey } from "@/lib/user-scope";
import { createAliyunOSSStorageProvider } from "@/services/aliyun-oss-storage-provider";
import { createS3StorageProvider } from "@/services/s3-storage-provider";

type StorageProviderCredentials = {
    enabled: boolean;
    write_endpoint: string;
    public_base_url: string;
    region: string;
    access_key_id: string;
    secret_access_key: string;
};

export type S3StorageProviderConfig = StorageProviderCredentials & {
    type: "s3";
};

export type AliyunOSSStorageProviderConfig = StorageProviderCredentials & {
    type: "aliyun_oss";
    bucket: string;
    security_token: string;
};

export type StorageProviderConfig = S3StorageProviderConfig | AliyunOSSStorageProviderConfig;

export type StorageProviderRequest = {
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
};

/** 文件名由工作区分配，适配器负责写入、返回稳定的读取地址及删除指定对象。 */
export interface StorageProvider {
    upload(key: string, file: Blob, options?: StorageProviderRequest): Promise<string>;
    remove(key: string, options?: Pick<StorageProviderRequest, "signal">): Promise<void>;
}

type StoreProviderOptions = StorageProviderRequest & {
    key?: string;
    filename?: string;
    kind?: "image" | "video" | "audio" | "file";
    provider?: StorageProvider | null;
};

const CONFIG_KEY = "infinite-canvas:storage-provider";
const FILE_KEY_PREFIX = "storage-provider:";
const OBJECT_NAME_LOCK = "infinite-canvas:storage-object-names";
const objectNames = localForageInstance(APP_STATE_STORE_NAME);
const MEDIA_DIRECTORIES = new Map([
    ["image", "img"],
    ["video", "video"],
    ["audio", "audio"],
]);
let cached: { scope: string; value: string | null; provider: StorageProvider | null } | undefined;

const emptyCredentials: StorageProviderCredentials = {
    enabled: false,
    write_endpoint: "",
    public_base_url: "",
    region: "",
    access_key_id: "",
    secret_access_key: "",
};

export const emptyStorageProviderConfig: S3StorageProviderConfig = {
    ...emptyCredentials,
    type: "s3",
};

export const emptyAliyunOSSStorageProviderConfig: AliyunOSSStorageProviderConfig = {
    ...emptyCredentials,
    type: "aliyun_oss",
    bucket: "",
    security_token: "",
};

function httpsURL(value: string) {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && !/[?#]/u.test(url.href) ? url : undefined;
}

function normalizeConfig(config: StorageProviderConfig): StorageProviderConfig {
    if (!config || typeof config !== "object") throw new Error("存储提供者配置无效");
    const { type, enabled, write_endpoint, public_base_url, region, access_key_id, secret_access_key } = config;
    if (typeof enabled !== "boolean" || [write_endpoint, public_base_url, region, access_key_id, secret_access_key].some((value) => typeof value !== "string")) {
        throw new Error("存储提供者配置无效");
    }
    const credentials: StorageProviderCredentials = {
        enabled,
        write_endpoint: write_endpoint.trim().replace(/\/+$/u, ""),
        public_base_url: public_base_url.trim().replace(/\/+$/u, ""),
        region: region.trim(),
        access_key_id: access_key_id.trim(),
        secret_access_key: secret_access_key.trim(),
    };
    if (type === "s3") return { ...credentials, type };
    if (type === "aliyun_oss" && typeof config.bucket === "string" && typeof config.security_token === "string") {
        return {
            ...credentials,
            type,
            region: credentials.region.toLowerCase().replace(/^oss-/u, ""),
            bucket: config.bucket.trim(),
            security_token: config.security_token.trim(),
        };
    }
    throw new Error("存储提供者配置无效");
}

function createStorageProvider(config: StorageProviderConfig): StorageProvider {
    if (!window.isSecureContext) throw new Error("请通过 HTTPS 或 localhost 使用画布，以启用存储请求签名");
    if (config.type === "s3" && !httpsURL(config.write_endpoint)) throw new Error("请输入存储桶的 HTTPS 写入地址，地址不能带凭据、查询参数或片段");
    const publicBase = httpsURL(config.public_base_url);
    if (!publicBase) throw new Error("请输入存储桶的稳定 HTTPS 读取地址");
    if (publicBase.origin === window.location.origin) throw new Error("读取地址须使用独立于应用的域名，以隔离上传文件");
    if (!config.region || !config.access_key_id || !config.secret_access_key) throw new Error("请填写区域和完整的访问密钥");
    return config.type === "s3" ? createS3StorageProvider(config) : createAliyunOSSStorageProvider(config);
}

function readConfigValue(scope: string) {
    try {
        return window.localStorage.getItem(scopedStorageKey(CONFIG_KEY, scope));
    } catch {
        throw new Error("无法读取工作区的存储提供者配置");
    }
}

export function readStorageProviderConfig(): StorageProviderConfig {
    const value = readConfigValue(getActiveUserScope());
    return value === null ? { ...emptyAliyunOSSStorageProviderConfig } : normalizeConfig(JSON.parse(value));
}

export function saveStorageProviderConfig(config: StorageProviderConfig, scope: string): StorageProviderConfig {
    if (scope !== getActiveUserScope()) throw new Error("工作区已切换，请重新打开存储设置");
    const normalized = normalizeConfig(config);
    const provider = normalized.enabled ? createStorageProvider(normalized) : null;
    const value = JSON.stringify(normalized);
    if (readConfigValue(scope) !== value) {
        try {
            window.localStorage.setItem(scopedStorageKey(CONFIG_KEY, scope), value);
        } catch {
            throw new Error("无法保存工作区的存储提供者配置");
        }
    }
    if (cached?.scope !== scope || cached.value !== value) cached = { scope, value, provider };
    return normalized;
}

export function getActiveStorageProvider(): StorageProvider | null {
    if (typeof window === "undefined") return null;
    const scope = getActiveUserScope();
    const value = readConfigValue(scope);
    if (cached?.scope === scope && cached.value === value) return cached.provider;
    const config = value === null ? null : normalizeConfig(JSON.parse(value));
    const provider = config?.enabled ? createStorageProvider(config) : null;
    cached = { scope, value, provider };
    return provider;
}

export function isStorageProviderKey(key?: string): boolean {
    return key?.startsWith(FILE_KEY_PREFIX) ?? false;
}

export function storageProviderURL(key?: string): string | undefined {
    return isStorageProviderKey(key) && key ? httpsURL(key.slice(FILE_KEY_PREFIX.length))?.href : undefined;
}

export async function getStorageProviderBlob(key: string, signal?: AbortSignal): Promise<Blob | null> {
    const url = storageProviderURL(key);
    if (!url) return null;
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal });
    if (!response.ok) throw new Error(`读取存储文件失败（HTTP ${response.status}）`);
    return response.blob();
}

async function reserveObjectName(directory: string, extension: string, uploadId: string | undefined, scope: string, signal?: AbortSignal) {
    let uploadNameKey: string | undefined;
    if (uploadId) {
        const config = readStorageProviderConfig();
        const destination = config.type === "aliyun_oss" ? [config.type, config.region, config.bucket] : [config.type, config.write_endpoint];
        uploadNameKey = scopedStorageKey(`${OBJECT_NAME_LOCK}:upload:${JSON.stringify([destination, uploadId])}`, scope);
    }
    return navigator.locks.request(OBJECT_NAME_LOCK, { signal }, async () => {
        if (uploadNameKey) {
            const existing = await objectNames.getItem<string>(uploadNameKey);
            if (existing) return existing;
        }
        const timestamp = dayjs().format("YYYYMMDDHHmmss");
        const start = Math.floor(Math.random() * 1000);
        for (let offset = 0; offset < 1000; offset++) {
            signal?.throwIfAborted();
            const suffix = String((start + offset) % 1000).padStart(3, "0");
            const key = `${directory}/${timestamp}${suffix}${extension}`;
            const claimKey = `${OBJECT_NAME_LOCK}:claimed:${key}`;
            if (await objectNames.getItem<boolean>(claimKey)) continue;
            // 先占用名字，再保存重试使用的路径。两个写入都成功后才开始上传。
            await objectNames.setItem(claimKey, true);
            if (uploadNameKey) await objectNames.setItem(uploadNameKey, key);
            return key;
        }
        throw new Error("当前秒的文件名已用完，请重试上传");
    });
}

export async function storeProviderFile(file: Blob, options: StoreProviderOptions = {}) {
    const scope = getActiveUserScope();
    const provider = options.provider === undefined ? getActiveStorageProvider() : options.provider;
    if (!provider) throw new Error("尚未启用工作区存储提供者");
    const assertCurrent = () => {
        options.signal?.throwIfAborted();
        if (scope !== getActiveUserScope() || provider !== getActiveStorageProvider()) throw new Error("工作区或存储配置已切换，请重新上传");
    };
    assertCurrent();
    const sourceName = options.filename ?? (file instanceof File ? file.name : "");
    const filename = /^https?:\/\//iu.test(sourceName) ? URL.parse(sourceName)?.pathname ?? "" : sourceName.split(/[?#]/u, 1)[0];
    const contentType = file.type.toLowerCase().split(";", 1)[0].trim();
    const genericMime = !contentType || contentType === "application/octet-stream" || contentType === "binary/octet-stream";
    const mimeType = genericMime ? mediaMimeTypeFromName(filename) : contentType;
    const directory = MEDIA_DIRECTORIES.get(options.kind ?? "") ?? MEDIA_DIRECTORIES.get(mimeType.split("/", 1)[0]) ?? "canvas/files";
    const mimeExtension = mediaFileExtension(mimeType);
    const originalExtension = /\.[a-z0-9]{1,10}$/iu.exec(filename)?.[0].toLowerCase();
    const extension = originalExtension || (mimeExtension ? `.${mimeExtension}` : "");
    const key = await reserveObjectName(directory, extension, options.key, scope, options.signal);
    assertCurrent();
    const result = await provider.upload(key, file, options);
    assertCurrent();
    const url = httpsURL(result)?.href;
    if (!url) throw new Error("存储提供者没有返回有效的 HTTPS 文件地址");
    return { storageKey: FILE_KEY_PREFIX + url, url };
}

export async function checkStorageProvider(config: StorageProviderConfig, signal?: AbortSignal): Promise<void> {
    const provider = createStorageProvider(normalizeConfig(config));
    const marker = createClientId();
    const key = `canvas/checks/${marker}.txt`;
    let failure: unknown;
    signal?.throwIfAborted();
    try {
        const url = await provider.upload(key, new Blob([marker], { type: "text/plain" }), { signal });
        const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal });
        if (!response.ok || (await response.text()) !== marker) throw new Error("文件已写入，读取地址未返回写入的内容，请核对公开访问地址和 CORS 设置");
    } catch (error) {
        failure = signal?.aborted ? signal.reason : error instanceof TypeError ? new Error("浏览器无法读取已写入的文件，请核对读取地址和 CORS 设置") : error;
    }
    try {
        // 写入响应丢失时对象也可能已经创建，使用独立的清理期限。
        await provider.remove(key, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
        if (!failure) throw error;
    }
    if (failure) throw failure;
}
