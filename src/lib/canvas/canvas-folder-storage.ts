import { getActiveUserScope } from "@/lib/user-scope";
import { storeProviderFile } from "@/services/storage-provider";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

export async function createCanvasLibraryFolder(name = "未命名文件夹") {
    return useCanvasStore.getState().createFolder(name);
}

export async function renameCanvasLibraryFolder(id: string, name: string) {
    useCanvasStore.getState().renameFolder(id, name.trim() || "未命名文件夹");
}

export async function deleteCanvasLibraryFolder(id: string) {
    useCanvasStore.getState().deleteFolder(id);
}

export async function persistCanvasFolderCover(id: string, cover: string | Blob) {
    const scope = getActiveUserScope();
    let blob: Blob;
    if (typeof cover === "string") {
        const response = await fetch(cover);
        if (!response.ok) throw new Error("无法读取文件夹封面");
        blob = await response.blob();
    } else {
        blob = cover;
    }
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const stored = await storeProviderFile(blob, { kind: "image", key: "canvas-folder-cover:sha256:" + digest, filename: "folder-cover" });
    if (scope !== getActiveUserScope()) throw new Error("工作区已切换");
    const store = useCanvasStore.getState();
    if (!store.folders.some((folder) => folder.id === id)) throw new Error("文件夹已不存在");
    store.setFolderCover(id, stored.url);
}
