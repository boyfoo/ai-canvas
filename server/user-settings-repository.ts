import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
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

function binding(userId: string, settingKey: SettingKey) {
    return Buffer.from(JSON.stringify([userId, settingKey]), "utf8");
}

function conflict() {
    return new HttpError(409, "设置已在其他页面更新，请重新加载后再保存");
}

export function createUserSettingsRepository(pool: Pool, secret: string) {
    const key = createHmac("sha256", secret).update("canvas/user-settings/encryption/v1").digest();

    return {
        async get(userId: string, settingKey: SettingKey) {
            const [[row]] = await pool.execute<SettingsRow[]>(
                "SELECT config_ciphertext, revision FROM user_settings WHERE user_id = ? AND setting_key = ?",
                [userId, SETTING_KEY[settingKey]],
            );
            if (!row) return { config_json: null, revision: 0 };
            const data = row.config_ciphertext;
            const revision = Number(row.revision);
            if (data.length <= NONCE_BYTES + TAG_BYTES || !Number.isSafeInteger(revision) || revision < 1) {
                throw new Error("账号设置记录无效");
            }
            const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
            decipher.setAAD(binding(userId, settingKey));
            decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
            const plaintext = Buffer.concat([decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
            return { config_json: plaintext.toString("utf8"), revision };
        },

        async put(userId: string, settingKey: SettingKey, input: { config_json?: unknown; base_revision?: unknown }) {
            const { config_json, base_revision } = input;
            if (typeof base_revision !== "number" || !Number.isSafeInteger(base_revision) || base_revision < 0 || base_revision === Number.MAX_SAFE_INTEGER) {
                throw new HttpError(400, "设置版本无效");
            }
            const { config, plaintext } = decodeConfig(config_json);
            if (settingKey === "storage") validateStorage(config);
            const nonce = randomBytes(NONCE_BYTES);
            const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
            cipher.setAAD(binding(userId, settingKey));
            const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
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
