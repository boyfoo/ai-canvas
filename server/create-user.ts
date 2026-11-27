import { password } from "bun";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Writable } from "node:stream";
import { openDatabase } from "./database.ts";
import { findOwner, insertOwner } from "./users.ts";

function validateUsername(input: string) {
    const username = input.trim();
    if (!username || username.length > 128 || /[\x00\r\n]/.test(username)) throw new Error("用户名须填写 1 到 128 个字符");
    return username;
}

function validatePassword(secret: string) {
    if (secret.length < 8 || Buffer.byteLength(secret, "utf8") > 1024 || /[\x00\r\n]/.test(secret)) {
        throw new Error("密码至少 8 个字符，UTF-8 编码长度最多 1024 字节，且须在同一行输入");
    }
    return secret;
}

async function readPipedCredentials() {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stdin) {
        bytes += chunk.length;
        if (bytes > 2048) throw new Error("账号输入超过长度限制");
        chunks.push(chunk);
    }
    const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    if (lines.length !== 2) throw new Error("请从标准输入提供两行内容，分别填写用户名和密码");
    return { username: validateUsername(lines[0]), secret: validatePassword(lines[1]) };
}

async function readTerminalCredentials() {
    let hideInput = false;
    const output = new Writable({
        write(chunk, encoding, callback) {
            if (hideInput) callback();
            else stdout.write(chunk, encoding, callback);
        },
    });
    const terminal = createInterface({ input: stdin, output, terminal: true });
    const controller = new AbortController();
    terminal.once("close", () => controller.abort());
    terminal.once("SIGINT", () => terminal.close());
    const options = { signal: controller.signal };

    try {
        const username = validateUsername(await terminal.question("登录用户名：", options));

        hideInput = true;
        stdout.write("登录密码（输入不显示）：");
        const input = await terminal.question("", options);
        stdout.write("\n");
        const secret = validatePassword(input);

        stdout.write("再次输入密码：");
        const confirmation = await terminal.question("", options);
        stdout.write("\n");
        if (secret !== confirmation) throw new Error("两次输入的密码不一致");
        return { username, secret };
    } finally {
        terminal.close();
    }
}

async function createOwner() {
    const pool = openDatabase();
    try {
        if (await findOwner(pool)) throw new Error("工作区账号已存在");
        const { username, secret } = await (stdin.isTTY ? readTerminalCredentials() : readPipedCredentials());
        const hash = await password.hash(secret, { algorithm: "argon2id" });
        await insertOwner(pool, username, hash);
        console.log("工作区账号创建成功");
    } finally {
        await pool.end();
    }
}

try {
    await createOwner();
} catch (error) {
    const message = error instanceof Error ? error.message : "创建工作区账号失败";
    console.error(error instanceof Error && error.name === "AbortError" ? "已取消创建工作区账号" : message);
    process.exitCode = 1;
}
