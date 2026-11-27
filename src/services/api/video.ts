import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { storageProviderForUpload } from "@/services/storage-provider";

import type { VideoGenerationResult } from "./video-contracts";

export type { VideoGenerationResult, VideoGenerationTask, VideoGenerationTaskState } from "./video-contracts";

export async function storeGeneratedVideo(result: VideoGenerationResult): Promise<UploadedFile> {
    if (result.blob) return uploadMediaFile(result.blob, "video");
    if (!result.url) throw new Error("视频接口没有返回可播放的视频");
    const provider = storageProviderForUpload();
    const response = await fetch(result.url, { credentials: "same-origin", referrerPolicy: "no-referrer" });
    if (!response.ok) throw new Error(`读取生成视频失败（HTTP ${response.status}）`);
    const blob = await response.blob();
    const video = blob.type.startsWith("video/") ? blob : blob.slice(0, blob.size, result.mimeType || "video/mp4");
    return uploadMediaFile(video, "video", undefined, { provider });
}
