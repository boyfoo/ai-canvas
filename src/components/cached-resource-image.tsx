import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from "react";

import { resourceIdFromStorageKey } from "@/services/api/resources";
import { resolveImageUrl } from "@/services/image-storage";

type CachedResourceImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
    storageKey?: string;
    src?: string;
    fallback?: ReactNode;
    loadingFallback?: ReactNode;
    eager?: boolean;
};

/** 通过浏览器加载资源地址和占位图。宿主资源进入视口附近后开始读取。 */
export function CachedResourceImage({ storageKey, src = "", fallback = null, loadingFallback = fallback, eager = false, onError, ...props }: CachedResourceImageProps) {
    const remoteResource = Boolean(resourceIdFromStorageKey(storageKey));
    const targetRef = useRef<HTMLSpanElement>(null);
    const [nearViewport, setNearViewport] = useState(false);
    const [resolved, setResolved] = useState<{ storageKey?: string; src: string; url: string }>();
    const [failedSource, setFailedSource] = useState<{ storageKey?: string; src: string }>();
    const shouldResolve = Boolean(storageKey) && (eager || !remoteResource || nearViewport);
    const resolvedUrl = resolved?.src === src && resolved.storageKey === storageKey ? resolved.url : undefined;
    const url = storageKey ? resolvedUrl : src;
    const failed = url === "" || (failedSource?.src === src && failedSource.storageKey === storageKey);

    useEffect(() => {
        if (!remoteResource || eager || nearViewport) return;
        const image = targetRef.current;
        if (!image || typeof IntersectionObserver === "undefined") {
            setNearViewport(true);
            return;
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setNearViewport(true);
                    observer.disconnect();
                }
            },
            { rootMargin: "240px" },
        );
        observer.observe(image);
        return () => observer.disconnect();
    }, [eager, nearViewport, remoteResource]);

    useEffect(() => {
        if (!shouldResolve) return;
        let active = true;
        void resolveImageUrl(storageKey, src).then((url) => {
            if (active) setResolved({ storageKey, src, url });
        }).catch(() => {
            if (active) setResolved({ storageKey, src, url: "" });
        });
        return () => { active = false; };
    }, [shouldResolve, src, storageKey]);

    const handleImgError = (e: React.SyntheticEvent<HTMLImageElement, Event>) => {
        setFailedSource({ storageKey, src });
        onError?.(e);
    };

    if (!storageKey) {
        if (failed && fallback) return <>{fallback}</>;
        return <img {...props} src={url || undefined} onError={handleImgError} />;
    }
    return (
        <span ref={targetRef} className="cached-resource-image-shell">
            {url && !failed ? <img {...props} src={url} onError={handleImgError} /> : failed ? fallback : loadingFallback}
        </span>
    );
}
