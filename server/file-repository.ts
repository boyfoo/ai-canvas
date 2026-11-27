import { randomUUID } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { HttpError } from "./http-error";

const FILE_KIND = { image: 1, video: 2, audio: 3, file: 4 } as const;

export const FILE_STATUS = { pending: 1, ready: 2, deleting: 3, deleted: 4 } as const;

const STATUS_NAME = {
    [FILE_STATUS.pending]: "pending",
    [FILE_STATUS.ready]: "ready",
    [FILE_STATUS.deleting]: "deleting",
    [FILE_STATUS.deleted]: "deleted",
} as const;

type Reservation = {
    storage_target: string;
    object_key: string;
    public_url: string;
    upload_id: string;
    kind: keyof typeof FILE_KIND;
    mime_type: string;
    size_bytes: number;
};

interface FileRow extends RowDataPacket, Omit<Reservation, "kind" | "size_bytes" | "upload_id"> {
    id: string;
    kind: (typeof FILE_KIND)[keyof typeof FILE_KIND];
    size_bytes: number | string;
    status: keyof typeof STATUS_NAME;
}

const FILE_COLUMNS = "id, storage_target, object_key, public_url, kind, mime_type, size_bytes, status";
const OBJECT_KEY = /^(?:img|video|audio|canvas\/files)\/\d{17}(?:\.[a-z0-9]{1,10})?$/u;

function normalizePublicUrl(value: unknown) {
    if (typeof value !== "string" || value.length > 1536) throw new HttpError(400, "文件公开地址无效");
    const url = URL.parse(value);
    if (url?.protocol !== "https:" || url.username || url.password || /[?#]/u.test(url.href) || url.href.length > 1536) {
        throw new HttpError(400, "文件公开地址必须使用无凭据的 HTTPS");
    }
    return url.href;
}

function reservationInput(input: unknown): Reservation {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "文件预留请求无效");
    const { storage_target, object_key, public_url: rawPublicUrl, upload_id, kind, mime_type, size_bytes } = input as Record<string, unknown>;
    if (typeof storage_target !== "string" || !/^[a-f0-9]{64}$/u.test(storage_target)) throw new HttpError(400, "存储目标无效");
    if (typeof object_key !== "string" || !OBJECT_KEY.test(object_key)) throw new HttpError(400, "文件对象键无效");
    if (typeof upload_id !== "string" || !/^[a-zA-Z0-9_-]{1,191}$/u.test(upload_id)) throw new HttpError(400, "上传标识无效");
    if (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "file") throw new HttpError(400, "文件类型无效");
    if (typeof mime_type !== "string" || !/^[\x20-\x7e]{1,255}$/u.test(mime_type) || !mime_type.includes("/")) throw new HttpError(400, "文件媒体类型无效");
    if (typeof size_bytes !== "number" || !Number.isSafeInteger(size_bytes) || size_bytes < 0) throw new HttpError(400, "文件大小无效");
    const public_url = normalizePublicUrl(rawPublicUrl);
    if (!new URL(public_url).pathname.endsWith(`/${object_key}`)) throw new HttpError(400, "文件公开地址与对象键不一致");
    return { storage_target, object_key, public_url, upload_id, kind, mime_type, size_bytes };
}

function fileResult(file: Pick<FileRow, "id" | "object_key" | "public_url" | "status">) {
    const { id, object_key, public_url, status } = file;
    return { id, object_key, public_url, status: STATUS_NAME[status] };
}

function sameUpload(file: FileRow, input: Reservation) {
    if (file.kind !== FILE_KIND[input.kind] || file.mime_type !== input.mime_type || Number(file.size_bytes) !== input.size_bytes ||
        file.public_url.slice(0, -file.object_key.length) !== input.public_url.slice(0, -input.object_key.length)) {
        throw new HttpError(422, "此上传标识已用于另一份文件或读取地址");
    }
    if (file.status !== FILE_STATUS.pending && file.status !== FILE_STATUS.ready) throw new HttpError(422, "此上传标识对应的文件已进入删除流程");
    return fileResult(file);
}

function duplicateKey(error: unknown) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY";
}

export function createFileRepository(pool: Pool) {
    async function byUpload(userId: string, input: Reservation) {
        const [rows] = await pool.execute<FileRow[]>(
            `SELECT ${FILE_COLUMNS} FROM files WHERE user_id = ? AND storage_target = ? AND upload_id = ?`,
            [userId, input.storage_target, input.upload_id],
        );
        return rows[0];
    }

    async function withLockedFile<T>(userId: string, id: string, action: (connection: PoolConnection, row: FileRow) => Promise<T>) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [rows] = await connection.execute<FileRow[]>(
                `SELECT ${FILE_COLUMNS} FROM files WHERE user_id = ? AND id = ? FOR UPDATE`, [userId, id],
            );
            if (!rows[0]) throw new HttpError(404, "文件不存在");
            const result = await action(connection, rows[0]);
            await connection.commit();
            return result;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    return {
        async reserve(userId: string, input: unknown) {
            const request = reservationInput(input);
            const existing = await byUpload(userId, request);
            if (existing) return sameUpload(existing, request);
            const id = randomUUID();
            const { storage_target, object_key, public_url, upload_id, kind, mime_type, size_bytes } = request;
            try {
                await pool.execute(
                    `INSERT INTO files (id, user_id, storage_target, object_key, public_url, upload_id, kind, mime_type, size_bytes, status, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
                    [id, userId, storage_target, object_key, public_url, upload_id, FILE_KIND[kind], mime_type, size_bytes, FILE_STATUS.pending],
                );
            } catch (error) {
                if (!duplicateKey(error)) throw error;
                const concurrentlyReserved = await byUpload(userId, request);
                if (concurrentlyReserved) return sameUpload(concurrentlyReserved, request);
                throw new HttpError(409, "此短文件名已被占用");
            }
            return fileResult({ id, object_key, public_url, status: FILE_STATUS.pending });
        },

        confirm(userId: string, id: string) {
            return withLockedFile(userId, id, async (connection, file) => {
                if (file.status === FILE_STATUS.ready) return fileResult(file);
                if (file.status !== FILE_STATUS.pending) throw new HttpError(409, "此文件已进入删除流程");
                await connection.execute("UPDATE files SET status = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?", [FILE_STATUS.ready, id]);
                return fileResult({ ...file, status: FILE_STATUS.ready });
            });
        },

        prepareDelete(userId: string, id: string) {
            return withLockedFile(userId, id, async (connection, file) => {
                if (file.status === FILE_STATUS.pending) throw new HttpError(409, "此文件尚未确认上传");
                if (file.status !== FILE_STATUS.deleted) {
                    // 引用写入也会锁住同一个全局文件 ID，保证检查与删除状态切换之间不会增加引用。
                    const [references] = await connection.execute<RowDataPacket[]>(
                        "SELECT 1 FROM file_references WHERE file_id = ? LIMIT 1 FOR UPDATE", [id],
                    );
                    if (references.length) throw new HttpError(409, "此文件仍被画布或历史版本引用");
                    if (file.status === FILE_STATUS.ready) {
                        await connection.execute("UPDATE files SET status = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?", [FILE_STATUS.deleting, id]);
                        file.status = FILE_STATUS.deleting;
                    }
                }
                return { ...fileResult(file), storage_target: file.storage_target };
            });
        },

        completeDelete(userId: string, id: string) {
            return withLockedFile(userId, id, async (connection, file) => {
                if (file.status === FILE_STATUS.deleted) return fileResult(file);
                if (file.status !== FILE_STATUS.deleting) throw new HttpError(409, "此文件尚未进入删除流程");
                // 对象键和公开地址保留占位。释放上传标识，允许重新上传同一内容。
                await connection.execute("UPDATE files SET status = ?, upload_id = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?", [FILE_STATUS.deleted, `deleted:${id}`, id]);
                return fileResult({ ...file, status: FILE_STATUS.deleted });
            });
        },

        async getByUrl(userId: string, url: unknown) {
            const [rows] = await pool.execute<FileRow[]>(
                `SELECT ${FILE_COLUMNS} FROM files WHERE user_id = ? AND public_url = ?`, [userId, normalizePublicUrl(url)],
            );
            const file = rows[0];
            return file ? { ...fileResult(file), storage_target: file.storage_target } : null;
        },
    };
}
