import axios from "axios";
import { AwsClient } from "aws4fetch";
import type { S3StorageProviderConfig, StorageProvider, StorageProviderRequest } from "@/services/storage-provider";

export function createS3StorageProvider(config: S3StorageProviderConfig): StorageProvider {
    const client = new AwsClient({
        accessKeyId: config.access_key_id,
        secretAccessKey: config.secret_access_key,
        service: "s3",
        region: config.region,
    });

    async function request(method: "PUT" | "DELETE", key: string, file?: Blob, options?: StorageProviderRequest) {
        const action = method === "PUT" ? "写入" : "删除";
        try {
            options?.signal?.throwIfAborted();
            const signed = await client.sign(`${config.write_endpoint}/${key}`, {
                method,
                // SigV4 使用 HTTPS 的非散列传输，无需先把大文件复制到 ArrayBuffer。
                headers: file ? { "content-type": file.type || "application/octet-stream", "x-amz-content-sha256": "UNSIGNED-PAYLOAD" } : undefined,
            });
            await axios.request({
                method,
                url: signed.url,
                data: file,
                headers: Object.fromEntries(signed.headers),
                signal: options?.signal,
                withCredentials: false,
                withXSRFToken: false,
                onUploadProgress: options?.onProgress && file ? ({ loaded }) => options.onProgress?.(Math.min(loaded, file.size), file.size) : undefined,
            });
        } catch (error) {
            options?.signal?.throwIfAborted();
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            throw new Error(status ? `对象存储${action}失败（HTTP ${status}）` : `对象存储${action}失败，请检查网络、写入地址和 CORS 配置`);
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
