import { consumeServerSentEvents } from "@/lib/server-sent-events";

export type TaskTextStreamEvent = {
    event: string;
    id?: number;
    data?: unknown;
};

export type TaskTextStreamParser = {
    buffer: string;
};

export function createTaskTextStreamParser(): TaskTextStreamParser {
    return { buffer: "" };
}

export function consumeTaskTextStream(
    parser: TaskTextStreamParser,
    chunk: string,
    onEvent: (event: TaskTextStreamEvent) => void,
    flush = false,
) {
    consumeServerSentEvents(parser, chunk, ({ event, id, data }) => {
        let parsed: unknown;
        try {
            parsed = JSON.parse(data);
        } catch {
            throw new Error("任务文本流返回了无效数据");
        }
        onEvent({ event, ...(id !== undefined && /^\d+$/u.test(id) ? { id: Number(id) } : {}), data: parsed });
    }, flush);
}
