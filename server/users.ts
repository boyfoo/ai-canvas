import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { databaseId } from "./database.ts";

interface OwnerRow extends RowDataPacket {
    id: number;
    username: string;
    password_hash: string;
}

export async function findOwner(database: Pool | PoolConnection): Promise<OwnerRow | undefined> {
    const [rows] = await database.execute<OwnerRow[]>("SELECT id, username, password_hash FROM users LIMIT 2");
    if (rows.length > 1) throw new Error("当前工作区只支持一个登录账号");
    const owner = rows[0];
    if (!owner) return undefined;
    return { ...owner, id: databaseId(owner.id) };
}

const OWNER_CREATION_LOCK = "SHA2(CONCAT(DATABASE(), '/canvas/create-owner'), 256)";

interface OwnerLockRow extends RowDataPacket {
    result: number | null;
}

export async function insertOwner(pool: Pool, username: string, passwordHash: string) {
    const connection = await pool.getConnection();
    let acquired = false;
    try {
        const [[lock]] = await connection.query<OwnerLockRow[]>(`SELECT GET_LOCK(${OWNER_CREATION_LOCK}, 10) AS result`);
        if (lock?.result !== 1) throw new Error("无法锁定工作区账号创建，请稍后重试");
        acquired = true;
        if (await findOwner(connection)) throw new Error("工作区账号已存在");
        await connection.execute("INSERT INTO users (username, password_hash) VALUES (?, ?)", [username, passwordHash]);
    } finally {
        let released = false;
        if (acquired) {
            try {
                const [[lock]] = await connection.query<OwnerLockRow[]>(`SELECT RELEASE_LOCK(${OWNER_CREATION_LOCK}) AS result`);
                released = lock?.result === 1;
            } catch {
                // 关闭无法确认释放锁的连接，避免归还仍持有命名锁的会话。
            }
        }
        if (released) connection.release();
        else connection.destroy();
    }
}
