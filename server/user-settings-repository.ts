import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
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

function apiKey(channel: Config | undefined) {
    return typeof channel?.apiKey === "string" ? channel.apiKey.trim() : "";
}

function modelChannels(config: Config) {
    return Array.isArray(config.channels) ? config.channels.filter(isConfig) : [];
}

function currentModelChannels(config: Config) {
    const supported = new Set(["compatible", "openai", "gemini", "ark"]);
    return modelChannels(config).filter(channel => !channel.provider_id || supported.has(String(channel.provider_id)));
}

function publicModelConfig(config: Config): Config {
    const arkConnections = modelChannels(config).filter(channel => channel.provider_id === "ark" || isArkServiceUrl(channel.baseUrl));
    const redactTopLevel = isArkServiceUrl(config.baseUrl) || arkConnections.some(channel => apiKey(channel) && apiKey(channel) === config.apiKey);
    return {
        ...config,
        ...(redactTopLevel ? { apiKey: "" } : {}),
        channels: currentModelChannels(config).filter(channel => channel.provider_id === "ark" || !isArkServiceUrl(channel.baseUrl)).map(channel => channel.provider_id === "ark"
            ? { ...channel, apiKey: "", secretKey: "", headers: [], hasApiKey: Boolean(apiKey(channel)), hasSecretKey: false }
            : channel),
    };
}

function validateArkModels(channel: Config, previous: Config | undefined, endpoint: string) {
    const previousEnabled = new Set(Array.isArray(previous?.models) ? previous.models : []);
    if (channel.models !== undefined && (!Array.isArray(channel.models) || channel.models.some(model =>
        typeof model !== "string" || (!previousEnabled.has(model) && !registeredArkModel(model, endpoint))
    ))) {
        throw new HttpError(400, "只能启用当前方舟接口已登记的模型");
    }

    const previousProfiles = new Set(Array.isArray(previous?.modelProfiles) ? previous.modelProfiles.filter(isConfig).map(profile => profile.model) : []);
    if (channel.modelProfiles !== undefined && (!Array.isArray(channel.modelProfiles) || channel.modelProfiles.some(profile =>
        !isConfig(profile) || typeof profile.model !== "string" || (!previousProfiles.has(profile.model) && !registeredArkModel(profile.model, endpoint))
    ))) {
        throw new HttpError(400, "只能保存当前方舟接口已登记的模型配置");
    }
}

function privateModelConfig(config: Config, previous: Config | null): Config {
    const saved = new Map(modelChannels(previous ?? {}).filter(channel => channel.provider_id === "ark").map(channel => [channel.id, channel]));
    const usedArkIds = new Set<string>();
    return {
        ...config,
        ...(isArkServiceUrl(config.baseUrl) ? { apiKey: "" } : {}),
        channels: currentModelChannels(config).map(channel => {
            if (channel.provider_id !== "ark") {
                if (isArkServiceUrl(channel.baseUrl)) throw new HttpError(400, "请通过火山方舟提供者保存官方方舟连接");
                return channel;
            }
            if (typeof channel.id !== "string" || !/^[A-Za-z0-9_-]{1,191}$/u.test(channel.id) || usedArkIds.has(channel.id)) throw new HttpError(400, "方舟连接 ID 无效或重复");
            usedArkIds.add(channel.id);
            const endpoint = officialArkEndpoint(channel.baseUrl);
            if (!endpoint) throw new HttpError(400, "请选择官方方舟接口地址");
            const previousChannel = saved.get(channel.id);
            const old = officialArkEndpoint(previousChannel?.baseUrl) === endpoint ? previousChannel : undefined;
            validateArkModels(channel, old, endpoint);
            const credential = apiKey(channel) || apiKey(old);
            if (!/^[\x21-\x7e]{1,512}$/u.test(credential)) throw new HttpError(400, "请填写有效的方舟 API Key");
            return { ...channel, baseUrl: endpoint, apiKey: credential, secretKey: "", headers: [], hasApiKey: true, hasSecretKey: false };
        }),
    };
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
