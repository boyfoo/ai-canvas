import { file } from "bun";
import type { RowDataPacket } from "mysql2/promise";
import { openDatabase } from "./database.ts";

const pool = openDatabase({ initialize: true });
try {
    const [columns] = await pool.query<Array<RowDataPacket & { data_type: string }>>(
        `SELECT DATA_TYPE AS data_type FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('users', 'canvases') AND COLUMN_NAME = 'id'`,
    );
    if (columns.some(column => column.data_type !== "bigint")) {
        throw new Error("此数据库使用旧版字符串主键，请配置已采用数字主键的数据库或新建空库");
    }
    await pool.query(await file(new URL("./schema.sql", import.meta.url)).text());
    console.log("画布数据库初始化完成");
} finally {
    await pool.end();
}
