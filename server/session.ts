import { createHmac } from "node:crypto";
import { errors, jwtVerify, SignJWT } from "jose";
import type { Pool } from "mysql2/promise";
import { HttpError } from "./http-error.ts";
import { findOwner } from "./users.ts";

const ISSUER = "canvas";
const AUDIENCE = "canvas-workspace";
const ALGORITHM = "HS256";
type Owner = NonNullable<Awaited<ReturnType<typeof findOwner>>>;

export function createSessionAuth(pool: Pool, systemSecret: string) {
    const origin = URL.parse(process.env.CANVAS_SYNC_ORIGIN || "");
    if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
        throw new Error("请将 CANVAS_SYNC_ORIGIN 设置为画布网页的来源地址");
    }
    if (origin.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) {
        throw new Error("跨设备访问画布时须通过 HTTPS 提供服务");
    }
    let attempts = 0;
    let retryAfter = 0;

    function signingKey(owner: Owner) {
        // 与账号设置使用的加密密钥分开派生，凭证变更后已有 JWT 会失效。
        return createHmac("sha256", systemSecret)
            .update(JSON.stringify(["canvas/auth/jwt-signing/v1", owner.id, owner.username, owner.password_hash]))
            .digest();
    }

    return {
        checkOrigin(request: Request) {
            if (!["GET", "HEAD"].includes(request.method) && request.headers.get("origin") !== origin.origin) {
                throw new HttpError(403, "请求来源与画布配置不一致");
            }
        },
        async read(request: Request) {
            const authorization = request.headers.get("authorization");
            const token = authorization && authorization.length <= 4096
                ? /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization)?.[1]
                : undefined;
            if (!token) throw new HttpError(401, "请登录云端画布");
            const owner = await findOwner(pool);
            if (!owner) throw new HttpError(401, "请登录云端画布");
            try {
                await jwtVerify(token, signingKey(owner), {
                    algorithms: [ALGORITHM],
                    issuer: ISSUER,
                    audience: AUDIENCE,
                    subject: String(owner.id),
                    typ: "JWT",
                    requiredClaims: ["iat", "exp"],
                });
            } catch (error) {
                if (!(error instanceof errors.JOSEError)) throw error;
                throw new HttpError(401, "请重新登录云端画布");
            }
            return { id: owner.id, username: owner.username };
        },
        async login(input: { username?: unknown; password?: unknown }) {
            const { username, password } = input;
            if (typeof username !== "string" || !username.trim() || username.length > 128 || typeof password !== "string" || !password || Buffer.byteLength(password, "utf8") > 1024) {
                throw new HttpError(400, "请填写有效的账号和密码");
            }
            const now = Date.now();
            if (now >= retryAfter) {
                attempts = 0;
                retryAfter = now + 60_000;
            }
            if (attempts >= 10) throw new HttpError(429, "登录尝试过多，请稍后再试");
            attempts += 1;
            const attemptWindow = retryAfter;
            const owner = await findOwner(pool);
            if (!owner || !await Bun.password.verify(password, owner.password_hash) || username.trim() !== owner.username) {
                throw new HttpError(401, "账号或密码不正确");
            }
            if (retryAfter === attemptWindow) attempts = 0;
            const access_token = await new SignJWT({})
                .setProtectedHeader({ alg: ALGORITHM, typ: "JWT" })
                .setIssuer(ISSUER)
                .setAudience(AUDIENCE)
                .setSubject(String(owner.id))
                .setIssuedAt()
                .setExpirationTime("7d")
                .sign(signingKey(owner));
            return {
                user: { id: owner.id, username: owner.username },
                access_token,
            };
        },
    };
}
