import dayjs from "dayjs";
import { mediaFileExtension } from "@/lib/canvas/canvas-media-download";
import { createClientId } from "@/lib/client-id";
import { APP_STATE_STORE_NAME, localForageInstance } from "@/lib/localforage-storage";
import { mediaMimeTypeFromName } from "@/lib/media-metadata";
import { getActiveUserScope, onStorageNamespaceChange, scopedStorageKey } from "@/lib/user-scope";
import { createAliyunOSSStorageProvider } from "@/services/aliyun-oss-storage-provider";
import { ApiError } from "@/services/api/request";
import { cloudRequest } from "@/services/canvas-cloud-client";
import { createS3StorageProvider } from "@/services/s3-storage-provider";

type StorageProviderCredentials = {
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

type StorageProviderSettings = {
    config: StorageProviderConfig | null;
    revision: number;
};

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

type CloudFile = {
    id: string;
    object_key: string;
    public_url: string;
    status: "pending" | "ready" | "deleting" | "deleted";
};

type CloudFileTarget = CloudFile & { storage_target: string };
type ProviderFileInfo = {
    kind: NonNullable<StoreProviderOptions["kind"]>;
    directory: string;
    extension: string;
    mimeType: string;
    sizeBytes: number;
};

const FILE_KEY_PREFIX = "storage-provider:";
const UPLOAD_NAMESPACE_KEY = "infinite-canvas:cloud-upload-namespace";
const objectNames = localForageInstance(APP_STATE_STORE_NAME);
const MEDIA_DIRECTORIES = new Map([
    ["image", "img"],
    ["video", "video"],
    ["audio", "audio"],
]);
let cachedSettings: (StorageProviderSettings & { scope: string; provider?: StorageProvider }) | undefined;
let scopeGeneration = 0;

onStorageNamespaceChange(() => {
    scopeGeneration += 1;
    cachedSettings = undefined;
});

const emptyCredentials: StorageProviderCredentials = {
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

function storageDestination(config: StorageProviderConfig) {
    return config.type === "aliyun_oss" ? [config.type, config.region, config.bucket] : [config.type, config.write_endpoint];
}

async function identifierDigest(value: string) {
    const bytes = new TextEncoder().encode(value);
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cloudStorageTarget(config: StorageProviderConfig) {
    const destination = storageDestination(config);
    if (config.type === "s3") destination[1] = new URL(config.write_endpoint).href.replace(/\/+$/u, "");
    return identifierDigest(JSON.stringify(destination));
}

function assertActiveStorageProvider(scope: string, provider: StorageProvider, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (scope !== getActiveUserScope() || provider !== getActiveStorageProvider()) throw new Error("工作区或存储配置已切换，请重试");
}

function normalizeConfig(config: StorageProviderConfig): StorageProviderConfig {
    if (!config || typeof config !== "object") throw new Error("存储提供者配置无效");
    const { type, write_endpoint, public_base_url, region, access_key_id, secret_access_key } = config;
    if ([write_endpoint, public_base_url, region, access_key_id, secret_access_key].some((value) => typeof value !== "string")) {
        throw new Error("存储提供者配置无效");
    }
    const credentials: StorageProviderCredentials = {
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

function assertSettingsScope(scope: string, generation: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (scope !== getActiveUserScope() || generation !== scopeGeneration) throw new Error("工作区已切换，请重新打开存储设置");
}

export function readStorageProviderSettings(scope = getActiveUserScope()): StorageProviderSettings | undefined {
    if (cachedSettings?.scope !== scope || scope !== getActiveUserScope()) return undefined;
    return { config: cachedSettings.config, revision: cachedSettings.revision };
}

function cacheStorageProviderSettings(scope: string, settings: StorageProviderSettings, provider?: StorageProvider): StorageProviderSettings {
    const current = readStorageProviderSettings(scope);
    if (current && current.revision >= settings.revision) return current;
    cachedSettings = { scope, ...settings, provider };
    return settings;
}

export async function hydrateStorageProviderConfig(scope = getActiveUserScope(), signal?: AbortSignal): Promise<StorageProviderSettings> {
    const generation = scopeGeneration;
    assertSettingsScope(scope, generation, signal);
    const settings = await cloudRequest<{ config_json: string | null; revision: number }>("/settings/storage", { signal });
    assertSettingsScope(scope, generation, signal);
    if (!settings || !Number.isSafeInteger(settings.revision) || settings.revision < 0 || (settings.config_json === null) !== (settings.revision === 0)) {
        throw new Error("无法读取存储配置的云端版本");
    }
    let config: StorageProviderConfig | null = null;
    if (settings.config_json !== null) {
        try {
            config = normalizeConfig(JSON.parse(settings.config_json) as StorageProviderConfig);
        } catch {
            throw new Error("云端存储提供者配置无效");
        }
    }
    return cacheStorageProviderSettings(scope, {
        config,
        revision: settings.revision,
    });
}

export async function saveStorageProviderConfig(config: StorageProviderConfig, scope: string, baseRevision: number, signal?: AbortSignal): Promise<StorageProviderSettings> {
    const generation = scopeGeneration;
    assertSettingsScope(scope, generation, signal);
    const normalized = normalizeConfig(config);
    const provider = createStorageProvider(normalized);
    const result = await cloudRequest<{ revision: number }>("/settings/storage", {
        method: "PUT",
        body: { config_json: JSON.stringify(normalized), base_revision: baseRevision },
        signal,
    });
    assertSettingsScope(scope, generation, signal);
    if (!result || result.revision !== baseRevision + 1) throw new Error("无法确认存储配置的保存结果");
    return cacheStorageProviderSettings(scope, { config: normalized, revision: result.revision }, provider);
}

export function getActiveStorageProvider(): StorageProvider | null {
    if (typeof window === "undefined" || !cachedSettings?.config || cachedSettings.scope !== getActiveUserScope()) return null;
    cachedSettings.provider ??= createStorageProvider(cachedSettings.config);
    return cachedSettings.provider;
}

export function storageProviderForUpload(provider = getActiveStorageProvider()) {
    if (!provider) throw new Error("请先在「设置 → 存储设置」配置存储提供者，再上传文件");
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

function* objectNameCandidates(directory: string, extension: string) {
    const timestamp = dayjs().format("YYYYMMDDHHmmss");
    const start = Math.floor(Math.random() * 1000);
    for (let offset = 0; offset < 1000; offset++) {
        const suffix = String((start + offset) % 1000).padStart(3, "0");
        yield `${directory}/${timestamp}${suffix}${extension}`;
    }
}

async function reserveCloudFile(
    config: StorageProviderConfig,
    file: ProviderFileInfo,
    storage_target: string,
    upload_id: string,
    signal?: AbortSignal,
) {
    let collisions = 0;
    for (const object_key of objectNameCandidates(file.directory, file.extension)) {
        signal?.throwIfAborted();
        const public_url = httpsURL(`${config.public_base_url}/${object_key}`)?.href;
        if (!public_url) throw new Error("存储配置未提供有效的公开地址");
        try {
            return await cloudRequest<CloudFile>("/files/reserve", {
                method: "POST",
                body: { storage_target, object_key, public_url, upload_id, kind: file.kind, mime_type: file.mimeType, size_bytes: file.sizeBytes },
                signal,
            });
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409) throw error;
            if (++collisions >= 12) break;
        }
    }
    throw new Error("云端对象名称暂不可用，请稍后重新上传");
}

async function cloudUploadId(scope: string, key: string | undefined, signal?: AbortSignal) {
    if (!key) return createClientId();
    const namespaceKey = scopedStorageKey(UPLOAD_NAMESPACE_KEY, scope);
    const namespace = await navigator.locks.request(namespaceKey, { signal }, async () => {
        const existing = await objectNames.getItem<string>(namespaceKey);
        return existing || objectNames.setItem(namespaceKey, createClientId());
    });
    return identifierDigest(JSON.stringify([namespace, key]));
}

async function storeCloudProviderFile(
    file: Blob,
    fileInfo: ProviderFileInfo,
    provider: StorageProvider,
    scope: string,
    options: StoreProviderOptions,
) {
    const config = readStorageProviderSettings(scope)?.config;
    if (!config) throw new Error("请先配置工作区的存储提供者");
    const [target, uploadId] = await Promise.all([cloudStorageTarget(config), cloudUploadId(scope, options.key, options.signal)]);
    // 重试复用本浏览器的上传标识；跨标签页只允许一个上传者写入对应对象。
    return navigator.locks.request(`${UPLOAD_NAMESPACE_KEY}:${target}:${uploadId}`, { signal: options.signal }, async () => {
        const assertCurrent = () => assertActiveStorageProvider(scope, provider, options.signal);
        assertCurrent();
        const reservation = await reserveCloudFile(config, fileInfo, target, uploadId, options.signal);
        assertCurrent();
        if (reservation.status === "ready") return { storageKey: FILE_KEY_PREFIX + reservation.public_url, url: reservation.public_url };
        if (reservation.status !== "pending") throw new Error("云端文件已进入删除流程，请重新上传");
        const result = await provider.upload(reservation.object_key, file, options);
        assertCurrent();
        const url = httpsURL(result)?.href;
        if (!url || url !== reservation.public_url) throw new Error("上传后的文件地址与云端登记不一致");
        await cloudRequest<CloudFile>(`/files/${encodeURIComponent(reservation.id)}/confirm`, { method: "POST", signal: options.signal });
        assertCurrent();
        return { storageKey: FILE_KEY_PREFIX + url, url };
    });
}

export async function storeProviderFile(file: Blob, options: StoreProviderOptions = {}) {
    const scope = getActiveUserScope();
    const provider = storageProviderForUpload(options.provider);
    assertActiveStorageProvider(scope, provider, options.signal);
    const sourceName = options.filename ?? (file instanceof File ? file.name : "");
    const filename = /^https?:\/\//iu.test(sourceName) ? URL.parse(sourceName)?.pathname ?? "" : sourceName.split(/[?#]/u, 1)[0];
    const contentType = file.type.toLowerCase().split(";", 1)[0].trim();
    const genericMime = !contentType || contentType === "application/octet-stream" || contentType === "binary/octet-stream";
    const mimeType = genericMime ? mediaMimeTypeFromName(filename) : contentType;
    const directory = MEDIA_DIRECTORIES.get(options.kind ?? "") ?? MEDIA_DIRECTORIES.get(mimeType.split("/", 1)[0]) ?? "canvas/files";
    const mimeExtension = mediaFileExtension(mimeType);
    const originalExtension = /\.[a-z0-9]{1,10}$/iu.exec(filename)?.[0].toLowerCase();
    const extension = originalExtension || (mimeExtension ? `.${mimeExtension}` : "");
    const kind = directory === "img" ? "image" : directory === "video" || directory === "audio" ? directory : "file";
    return storeCloudProviderFile(file, { kind, directory, extension, mimeType: mimeType || "application/octet-stream", sizeBytes: file.size }, provider, scope, options);
}

/** 云端文件必须先经引用检查进入删除态，才能由当前目标的客户端凭据删除原件。 */
export async function deleteCloudProviderFile(storageKey: string, signal?: AbortSignal) {
    const publicUrl = storageProviderURL(storageKey);
    if (!publicUrl) throw new Error("文件缺少可登记的存储地址");
    const scope = getActiveUserScope();
    const registered = await cloudRequest<CloudFileTarget | null>(`/files/by-url?public_url=${encodeURIComponent(publicUrl)}`, { signal });
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    if (!registered) throw new Error("当前账号没有登记此文件");
    if (registered.status === "deleted") return;
    const provider = getActiveStorageProvider();
    const config = readStorageProviderSettings(scope)?.config;
    if (!provider || !config) throw new Error("请先配置保存此文件时使用的存储目标");
    const expectedTarget = await cloudStorageTarget(config);
    if (registered.storage_target !== expectedTarget) throw new Error("请切换到保存此文件时使用的存储目标");
    assertActiveStorageProvider(scope, provider, signal);
    const path = `/files/${encodeURIComponent(registered.id)}` as const;
    const prepared = await cloudRequest<CloudFileTarget>(`${path}/prepare-delete`, { method: "POST", signal });
    if (prepared.status === "deleted") return;
    if (prepared.status !== "deleting" || prepared.storage_target !== expectedTarget || prepared.object_key !== registered.object_key) throw new Error("无法确认云端文件的删除状态");
    assertActiveStorageProvider(scope, provider, signal);
    await provider.remove(prepared.object_key, { signal });
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换", "AbortError");
    await cloudRequest<CloudFile>(`${path}/complete-delete`, { method: "POST", signal });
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
