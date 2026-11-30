import { createPool } from "mysql2/promise";
import { HttpError } from "./http-error.ts";

function isId(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function databaseId(value: unknown): number {
    if (!isId(value)) throw new Error("数据库记录 ID 超出有效范围");
    return value;
}

export function resourceId(value: unknown, label: string): number {
    if (!isId(value)) throw new HttpError(400, `${label}无效`);
    return value;
}

export function openDatabase({ initialize = false } = {}) {
    const uri = process.env.CANVAS_MYSQL_URL;
    if (!uri) throw new Error("请设置 CANVAS_MYSQL_URL");
    if (URL.parse(uri)?.protocol !== "mysql:") throw new Error("CANVAS_MYSQL_URL 必须是 mysql:// 连接地址");
    return createPool({
        uri, dateStrings: true, timezone: "Z", connectionLimit: 10, multipleStatements: initialize,
        supportBigNumbers: true, bigNumberStrings: false,
    });
}
