import { file } from "bun";
import { openDatabase } from "./database.ts";

const pool = openDatabase({ initialize: true });
try {
    await pool.query(await file(new URL("./schema.sql", import.meta.url)).text());
    console.log("画布数据库初始化完成");
} finally {
    await pool.end();
}
