import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { ModelSettings, ModelSettingsChannel, PublicModelSettings } from "@/contracts/model-settings";
import { isArkServiceUrl, officialArkEndpoint } from "@/lib/ark-endpoint";
import { registeredArkModel } from "@/lib/ark-model-config";
import { HttpError } from "./http-error.ts";

const SETTING_KEY = { models: 1, storage: 2 } as const;
type SettingKey = keyof typeof SETTING_KEY;
type Config = Record<string, unknown>;

interface SettingsRow extends RowDataPacket {
    config_ciphertext: Buffer;
    revision: number | string;
}

export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,191}$/u;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const MODEL_SELECTION_KEYS = ["image_model", "video_model", "text_model", "audio_model", "assistant_model", "media_review_model"] as const;

function isConfig(value: unknown): value is Config {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHttpsUrl(value: string) {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && !/[?#]/u.test(url.href);
}

function validateStorage(config: Config) {
    const { type, write_endpoint, public_base_url, region, access_key_id, secret_access_key, bucket, security_token } = config;
    if (
        (type !== "s3" && type !== "aliyun_oss") ||
        typeof public_base_url !== "string" || !isHttpsUrl(public_base_url) ||
        typeof write_endpoint !== "string" || ((type === "s3" || write_endpoint !== "") && !isHttpsUrl(write_endpoint)) ||
        typeof region !== "string" || !region.trim() ||
        typeof access_key_id !== "string" || !access_key_id.trim() ||
        typeof secret_access_key !== "string" || !secret_access_key.trim() ||
        (type === "aliyun_oss" && (typeof bucket !== "string" || !bucket.trim() || typeof security_token !== "string"))
    ) {
        throw new HttpError(400, "存储提供者配置不完整或无效");
    }
}

function decodeConfig(value: unknown) {
    if (typeof value !== "string") throw new HttpError(400, "请提交配置 JSON 字符串");
    const plaintext = Buffer.from(value, "utf8");
    if (plaintext.length > MAX_SETTINGS_BYTES) throw new HttpError(413, "设置内容超过大小限制");
    let config: unknown;
    try {
        config = JSON.parse(value);
    } catch {
        throw new HttpError(400, "配置 JSON 无效");
    }
    if (!isConfig(config)) throw new HttpError(400, "配置必须是 JSON 对象");
    return { config, plaintext };
}

function binding(userId: number, settingKey: SettingKey) {
    return Buffer.from(JSON.stringify([userId, settingKey]), "utf8");
}

function conflict() {
    return new HttpError(409, "设置已在其他页面更新，请重新加载后再保存");
}

function optionalText(value: unknown, label: string) {
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new HttpError(400, `${label}必须是文本`);
    return value.trim() || undefined;
}

function parseModelHeaders(value: unknown): ModelSettingsChannel["headers"] {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new HttpError(400, "连接请求头必须是列表");
    const headers: NonNullable<ModelSettingsChannel["headers"]> = [];
    const names = new Set<string>();
    for (const header of value) {
        if (!isConfig(header) || typeof header.name !== "string" || typeof header.value !== "string") {
            throw new HttpError(400, "连接请求头的名称和值必须是文本");
        }
        const name = header.name.trim();
        const headerValue = header.value.trim();
        if (!name && !headerValue) continue;
        if (!HEADER_NAME.test(name) || /[\r\n\0]/u.test(headerValue)) throw new HttpError(400, "连接请求头格式无效");
        const normalizedName = name.toLowerCase();
        if (names.has(normalizedName)) throw new HttpError(400, "连接请求头名称不能重复");
        names.add(normalizedName);
        headers.push({ name, value: headerValue });
    }
    return headers.length ? headers : undefined;
}

function parseModelChannel(value: unknown): ModelSettingsChannel {
    if (!isConfig(value)) throw new HttpError(400, "模型连接格式无效");
    const { id, provider_id, models, enabled, api_format } = value;
    if (typeof id !== "string" || !CHANNEL_ID.test(id)) throw new HttpError(400, "模型连接 ID 无效");
    if (provider_id !== "compatible" && provider_id !== "openai" && provider_id !== "gemini" && provider_id !== "ark") {
        throw new HttpError(400, "模型连接提供者无效");
    }
    const name = optionalText(value.name, "连接名称");
    if (!name) throw new HttpError(400, "请填写模型连接名称");
    const base_url = optionalText(value.base_url, "连接地址")?.replace(/\/+$/u, "");
    const url = base_url ? URL.parse(base_url) : null;
    if (!base_url || !url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || /[?#]/u.test(url.href)) {
        throw new HttpError(400, "请填写不含账号、查询参数或片段的 HTTP(S) 服务地址");
    }
    if (!Array.isArray(models) || models.some(model => typeof model !== "string" || !model.trim())) {
        throw new HttpError(400, "连接模型列表无效");
    }
    const channel: ModelSettingsChannel = { id, name, provider_id, base_url, models: [...new Set(models.map(model => model.trim()))] };
    if (enabled !== undefined && typeof enabled !== "boolean") throw new HttpError(400, "连接启用状态无效");
    if (enabled === false) channel.enabled = false;
    const apiKey = optionalText(value.api_key, "API Key");
    if (apiKey) channel.api_key = apiKey;
    if (provider_id === "ark") {
        const endpoint = officialArkEndpoint(base_url);
        if (!endpoint) throw new HttpError(400, "请选择官方方舟接口地址");
        channel.base_url = endpoint;
        return channel;
    }
    if (isArkServiceUrl(base_url)) throw new HttpError(400, "请通过火山方舟提供者保存官方方舟连接");
    if (provider_id === "compatible" && api_format !== undefined) {
        if (api_format !== "openai" && api_format !== "gemini" && api_format !== "claude") {
            throw new HttpError(400, "第三方模型接口格式无效");
        }
        channel.api_format = api_format;
    }
    const secretKey = optionalText(value.secret_key, "Secret Key");
    const headers = parseModelHeaders(value.headers);
    if (secretKey) channel.secret_key = secretKey;
    if (headers) channel.headers = headers;
    return channel;
}

function parseModelConfig(config: Config): ModelSettings {
    if (!Array.isArray(config.channels)) throw new HttpError(400, "模型连接列表无效");
    const channels = config.channels.map(parseModelChannel);
    if (new Set(channels.map(channel => channel.id)).size !== channels.length) throw new HttpError(400, "模型连接 ID 不能重复");
    const parsed: ModelSettings = { channels };
    for (const key of MODEL_SELECTION_KEYS) {
        const model = optionalText(config[key], "默认模型");
        if (model) parsed[key] = model;
    }
    return parsed;
}

function publicModelConfig(config: Config): PublicModelSettings {
    const settings = parseModelConfig(config);
    return {
        ...settings,
        channels: settings.channels.map(channel => {
            if (channel.provider_id !== "ark") return channel;
            const { api_key, ...publicChannel } = channel;
            return { ...publicChannel, has_api_key: Boolean(api_key) };
        }),
    };
}

function privateModelConfig(config: Config, previous: Config | null): ModelSettings {
    const settings = parseModelConfig(config);
    const previousChannels = Array.isArray(previous?.channels) ? previous.channels.filter(isConfig) : [];
    const savedArkChannels = new Map(previousChannels.filter(channel => channel.provider_id === "ark").map(channel => [channel.id, channel]));
    for (const channel of settings.channels) {
        if (channel.provider_id !== "ark") continue;
        const saved = savedArkChannels.get(channel.id);
        const old = saved?.base_url === channel.base_url ? saved : undefined;
        const previousEnabled = new Set(Array.isArray(old?.models) ? old.models : []);
        if (channel.models.some(model => !previousEnabled.has(model) && !registeredArkModel(model, channel.base_url))) {
            throw new HttpError(400, "只能启用当前方舟接口已登记的模型");
        }
        const credential = channel.api_key ?? (typeof old?.api_key === "string" ? old.api_key : "");
        if (!/^[\x21-\x7e]{1,512}$/u.test(credential)) throw new HttpError(400, "请填写有效的方舟 API Key");
        channel.api_key = credential;
    }
    return settings;
}

export function createUserSettingsRepository(pool: Pool, secret: string) {
    const key = createHmac("sha256", secret).update("canvas/user-settings/encryption/v1").digest();

    async function read(userId: number, settingKey: SettingKey) {
        const [[row]] = await pool.execute<SettingsRow[]>(
            "SELECT config_ciphertext, revision FROM user_settings WHERE user_id = ? AND setting_key = ?",
            [userId, SETTING_KEY[settingKey]],
        );
        if (!row) return { config: null, revision: 0 };
        const data = row.config_ciphertext;
        const revision = Number(row.revision);
        if (data.length <= NONCE_BYTES + TAG_BYTES || !Number.isSafeInteger(revision) || revision < 1) {
            throw new Error("账号设置记录无效");
        }
        const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
        decipher.setAAD(binding(userId, settingKey));
        decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
        const plaintext = Buffer.concat([decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
        return { config: decodeConfig(plaintext.toString("utf8")).config, revision };
    }

    return {
        async get(userId: number, settingKey: SettingKey) {
            const { config, revision } = await read(userId, settingKey);
            return { config_json: config && JSON.stringify(settingKey === "models" ? publicModelConfig(config) : config), revision };
        },

        async readPrivateConfig(userId: number, settingKey: SettingKey) {
            return (await read(userId, settingKey)).config;
        },

        async put(userId: number, settingKey: SettingKey, input: { config_json?: unknown; base_revision?: unknown }) {
            const { config_json, base_revision } = input;
            if (typeof base_revision !== "number" || !Number.isSafeInteger(base_revision) || base_revision < 0 || base_revision === Number.MAX_SAFE_INTEGER) {
                throw new HttpError(400, "设置版本无效");
            }
            const { config, plaintext } = decodeConfig(config_json);
            let payload = plaintext;
            if (settingKey === "storage") {
                validateStorage(config);
            } else {
                const previous = await read(userId, settingKey);
                if (previous.revision !== base_revision) throw conflict();
                payload = Buffer.from(JSON.stringify(privateModelConfig(config, previous.config)), "utf8");
                if (payload.length > MAX_SETTINGS_BYTES) throw new HttpError(413, "设置内容超过大小限制");
            }
            const nonce = randomBytes(NONCE_BYTES);
            const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
            cipher.setAAD(binding(userId, settingKey));
            const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
            const data = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
            const revision = base_revision + 1;

            if (base_revision === 0) {
                try {
                    await pool.execute(
                        "INSERT INTO user_settings (user_id, setting_key, revision, config_ciphertext) VALUES (?, ?, ?, ?)",
                        [userId, SETTING_KEY[settingKey], revision, data],
                    );
                } catch (error) {
                    if (error && typeof error === "object" && "code" in error && error.code === "ER_DUP_ENTRY") throw conflict();
                    throw error;
                }
            } else {
                const [result] = await pool.execute<ResultSetHeader>(
                    "UPDATE user_settings SET revision = ?, config_ciphertext = ? WHERE user_id = ? AND setting_key = ? AND revision = ?",
                    [revision, data, userId, SETTING_KEY[settingKey], base_revision],
                );
                if (result.affectedRows !== 1) throw conflict();
            }
            return { revision };
        },
    };
}
