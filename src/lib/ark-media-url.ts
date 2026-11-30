/** 生成 API 只接受可由方舟读取的素材地址，浏览器本地地址需先转存。 */
export function publicArkMediaUrl(value: unknown, allowArkAsset = false) {
    if (typeof value !== "string" || value.length > 8192) return undefined;
    if (allowArkAsset && /^asset:\/\/[A-Za-z0-9_-]{1,255}$/u.test(value)) return value;
    const url = URL.parse(value);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash ||
        /^(?:localhost$|.+\.localhost$|.+\.local$|.+\.internal$|127\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[::|\[fc|\[fd|\[fe[89ab])/iu.test(url.hostname)) return undefined;
    return url.href;
}
