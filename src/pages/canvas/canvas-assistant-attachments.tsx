import { Button, InputNumber, Select } from "antd";
import { X } from "lucide-react";
import { useState } from "react";
import { hasCanvasBackend } from "@/lib/canvas-host-config";
import { resourceFileUrl, resourceStorageKey } from "@/services/api/resources";
import { useResourceVideoPlayback } from "@/hooks/use-resource-video-playback";
import { ASSISTANT_ATTACHMENT_PURPOSES, assistantAttachmentPurposes, attachmentRangeError } from "@/services/assistant-attachments";
import type { AssistantAttachment } from "@/services/api/agent-assistant";

function AttachmentPreview({ attachment }: { attachment: AssistantAttachment }) {
    const hasResource = hasCanvasBackend() && Boolean(attachment.resourceId);
    const isVideo = attachment.kind === "video";
    const video = useResourceVideoPlayback(resourceStorageKey(attachment.resourceId), "", hasResource && isVideo);
    const [retry, setRetry] = useState(0);
    const [preview, setPreview] = useState<{ identity: string; status: "ready" | "error" }>();
    const identity = `${attachment.kind}:${attachment.resourceId}:${retry}`;
    const status = preview?.identity === identity ? preview.status : "loading";
    if (!hasResource) return <span className="canvas-assistant-meta" role="status">预览暂时无法显示</span>;
    if (isVideo ? video.error : status === "error") return <span className="canvas-assistant-meta" role="status">预览暂时无法显示<Button size="small" onClick={() => isVideo ? video.retry() : setRetry(value => value + 1)}>重读预览</Button></span>;

    const loading = <span className="canvas-assistant-meta" role="status">正在读取预览…</span>;
    if (isVideo) {
        return video.url ? <video src={video.url} aria-label={attachment.name} controls preload="metadata" onError={() => { if (!video.requestCompatible()) video.fail(); }} /> : loading;
    }

    const url = resourceFileUrl(attachment.resourceId);
    const onReady = () => setPreview({ identity, status: "ready" });
    const onError = () => setPreview({ identity, status: "error" });
    return <>
        {status === "loading" && loading}
        {attachment.kind === "image" ? <img key={identity} src={url} alt={attachment.name} loading="lazy" onLoad={onReady} onError={onError} />
            : <audio key={identity} src={url} aria-label={attachment.name} controls preload="metadata" onLoadedMetadata={onReady} onError={onError} />}
    </>;
}

export function CanvasAssistantAttachments({ attachments, onChange, onRemove }: {
    attachments: AssistantAttachment[];
    onChange?: (index: number, attachment: AssistantAttachment) => void;
    onRemove?: (index: number) => void;
}) {
    return <div className="canvas-assistant-attachments">{attachments.map((attachment, index) => {
        const error = attachmentRangeError(attachment);
        return <div className="canvas-assistant-attachment" key={`${attachment.resourceId}:${index}`}>
            <div className="canvas-assistant-attachment-heading"><span title={attachment.name}>{attachment.name}</span>
                {onRemove ? <Button type="text" size="small" aria-label={`移除 ${attachment.name}`} icon={<X size={14} />} onClick={() => onRemove(index)} /> : null}</div>
            <AttachmentPreview attachment={attachment} />
            <span className="canvas-assistant-meta">{attachment.bytes > 0 ? `${(attachment.bytes / 1024).toFixed(0)} KB` : "已保存素材"}{attachment.durationMs ? ` · ${(attachment.durationMs / 1000).toFixed(1)} 秒` : ""}</span>
            {onChange ? <Select size="small" aria-label={`${attachment.name} 的用途`} value={attachment.purpose} options={assistantAttachmentPurposes(attachment.kind)}
                labelRender={({ value }) => ASSISTANT_ATTACHMENT_PURPOSES.find(item => item.value === value)?.label || value}
                onChange={purpose => onChange(index, { ...attachment, purpose })} /> : <span className="canvas-assistant-meta">{ASSISTANT_ATTACHMENT_PURPOSES.find(item => item.value === attachment.purpose)?.label || "仅分析"}</span>}
            {attachment.kind !== "image" && onChange ? <div className="canvas-assistant-attachment-range">
                <InputNumber size="small" min={0} changeOnBlur={false} aria-label={`${attachment.name} 起始秒`} placeholder="起始秒" value={attachment.start} onChange={start => onChange(index, { ...attachment, start: start ?? undefined })} />
                <span>—</span><InputNumber size="small" min={0} changeOnBlur={false} aria-label={`${attachment.name} 结束秒`} placeholder="结束秒" value={attachment.end} onChange={end => onChange(index, { ...attachment, end: end ?? undefined })} />
            </div> : attachment.start !== undefined || attachment.end !== undefined ? <span className="canvas-assistant-meta">{attachment.start ?? 0} — {attachment.end} 秒</span> : null}
            {error ? <span className="canvas-assistant-meta" role="status">{error}</span> : null}
        </div>;
    })}</div>;
}
