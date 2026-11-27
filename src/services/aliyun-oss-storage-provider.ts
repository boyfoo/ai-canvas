import axios from "axios";
import type OSS from "ali-oss";
import type { AliyunOSSStorageProviderConfig, StorageProvider, StorageProviderRequest } from "@/services/storage-provider";

export function createAliyunOSSStorageProvider(config: AliyunOSSStorageProviderConfig): StorageProvider {
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(config.bucket)) throw new Error("请输入有效的阿里云 OSS Bucket 名称");
    if (!/^[a-z]{2}(?:-[a-z0-9]+)+$/u.test(config.region)) throw new Error("请输入有效的阿里云 OSS 地域 ID，例如 cn-hangzhou");

    const region = `oss-${config.region}`;
    const customEndpoint = config.write_endpoint ? URL.parse(config.write_endpoint) : null;
    if (config.write_endpoint && (!customEndpoint || customEndpoint.href !== `${customEndpoint.origin}/` || customEndpoint.protocol !== "https:")) {
        throw new Error("请输入 Bucket 绑定的 HTTPS 写入域名根地址");
    }
    const endpoint = customEndpoint?.origin || `https://${region}.aliyuncs.com`;
    const host = customEndpoint?.host || `${config.bucket}.${region}.aliyuncs.com`;
    let client: OSS | undefined;

    async function request(method: "PUT" | "DELETE", key: string, file?: Blob, options?: StorageProviderRequest) {
        const action = method === "PUT" ? "写入" : "删除";
        try {
            options?.signal?.throwIfAborted();
            const { default: OSSClient } = await import("ali-oss");
            options?.signal?.throwIfAborted();
            client ??= new OSSClient({
                bucket: config.bucket,
                region,
                endpoint,
                cname: Boolean(customEndpoint),
                secure: true,
                authorizationV4: true,
                accessKeyId: config.access_key_id,
                accessKeySecret: config.secret_access_key,
                stsToken: config.security_token || undefined,
            });
            const headers = file ? { "Content-Type": file.type || "application/octet-stream" } : {};
            // 浏览器自动发送 Host，签名绑定到实际使用的写入域名。
            const url = await client.signatureUrlV4(method, 900, { headers: { ...headers, host } }, key, ["host"]);
            options?.signal?.throwIfAborted();
            await axios.request({
                adapter: "xhr",
                method,
                url,
                headers,
                data: file,
                signal: options?.signal,
                withCredentials: false,
                withXSRFToken: false,
                onUploadProgress: options?.onProgress && file ? ({ loaded }) => options.onProgress?.(Math.min(loaded, file.size), file.size) : undefined,
            });
        } catch (error) {
            options?.signal?.throwIfAborted();
            const response = axios.isAxiosError(error) ? error.response : undefined;
            const status = response?.status;
            if (status === 400 && typeof response?.data === "string" && /<Code>\s*PublicEndpointForbidden\s*<\/Code>/u.test(response.data)) {
                throw new Error("阿里云 OSS 限制通过默认域名访问，请填写 Bucket 绑定的 HTTPS 写入域名");
            }
            if (status === 403) throw new Error(`阿里云 OSS ${action}被拒绝（HTTP 403），请检查地域、访问权限或 STS 凭证是否过期`);
            throw new Error(status ? `阿里云 OSS ${action}失败（HTTP ${status}）` : `阿里云 OSS ${action}失败，请检查网络、Bucket 地域和 CORS 设置`);
        }
    }

    return {
        async upload(key, file, options) {
            await request("PUT", key, file, options);
            return `${config.public_base_url}/${key}`;
        },
        remove: (key, options) => request("DELETE", key, undefined, options),
    };
}
