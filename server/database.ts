import { createPool } from "mysql2/promise";

export function openDatabase({ initialize = false } = {}) {
    const uri = process.env.CANVAS_MYSQL_URL;
    if (!uri) throw new Error("请设置 CANVAS_MYSQL_URL");
    if (URL.parse(uri)?.protocol !== "mysql:") throw new Error("CANVAS_MYSQL_URL 必须是 mysql:// 连接地址");
    return createPool({ uri, dateStrings: true, timezone: "Z", connectionLimit: 10, multipleStatements: initialize });
}
