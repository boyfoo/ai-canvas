/** 画布导入只接受不带账号或密码的 HTTPS 素材地址。 */
export function isReferenceHTTPSLink(value: string): boolean {
    try {
        const url = new URL(value.trim());
        return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
    } catch {
        return false;
    }
}
