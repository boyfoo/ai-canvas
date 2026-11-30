import { consumeServerSentEvents, type ServerSentEvent } from "@/lib/server-sent-events";
import { readArkFunctionCalls, record } from "./ark-generation-request.ts";
import { HttpError } from "./http-error.ts";

const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_LENGTH = 1_000_000;

export class ArkTextStreamError extends Error {
    constructor(readonly details: unknown) {
        super("方舟文本流返回了错误");
    }
}

type ToolCallDraft = { id: string; name: string; arguments: string };

class ArkTextDraft {
    text = "";
    reasoning = "";
    calls = new Map<number, ToolCallDraft>();
    private done = false;
    private finishReason?: string;

    get ended() {
        return this.done;
    }

    consume = ({ event, data }: ServerSentEvent) => {
        if (this.done) return;
        if (data.trim() === "[DONE]") {
            this.done = true;
            return;
        }
        let payload: Record<string, unknown>;
        try {
            payload = record(JSON.parse(data));
        } catch {
            throw new HttpError(502, "方舟文本流返回了无效的数据");
        }
        if (event === "error" || payload.type === "error" || payload.error) {
            throw new ArkTextStreamError(payload.error ?? payload);
        }
        const first = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
        const choice = record(first);
        if (typeof choice.finish_reason === "string" && choice.finish_reason) this.finishReason = choice.finish_reason;
        const delta = record(choice.delta);
        if (typeof delta.content === "string") this.text += delta.content;
        const reasoning = [delta.reasoning_content, delta.reasoning, delta.reasoning_text].find(value => typeof value === "string" && value);
        if (typeof reasoning === "string") this.reasoning += reasoning;
        if (this.text.length + this.reasoning.length > MAX_TEXT_LENGTH) throw new HttpError(502, "方舟文本流超过可保存的长度");
        if (Array.isArray(delta.tool_calls)) this.readToolDeltas(delta.tool_calls);
    };

    private readToolDeltas(chunks: unknown[]) {
        for (const [position, item] of chunks.entries()) {
            const call = record(item);
            const index = call.index ?? position;
            if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 32 ||
                (call.type != null && call.type !== "function")) {
                throw new HttpError(502, "方舟文本流的工具调用格式无效");
            }
            const draft = this.calls.get(index) ?? { id: "", name: "", arguments: "" };
            const definition = record(call.function);
            if (typeof call.id === "string" && call.id) draft.id = call.id;
            if (typeof definition.name === "string" && definition.name) draft.name = definition.name;
            if (typeof definition.arguments === "string") draft.arguments += definition.arguments;
            if (draft.id.length > 191 || draft.name.length > 64 || draft.arguments.length > 100_000) {
                throw new HttpError(502, "方舟文本流的工具调用超出长度限制");
            }
            this.calls.set(index, draft);
        }
    }

    result() {
        if (!this.done && !this.finishReason) throw new HttpError(502, "方舟文本流在完整结果返回前中断");
        if (this.finishReason === "content_filter") throw new HttpError(502, "方舟在文本输出过程中触发了内容过滤");
        if (this.finishReason === "length" && this.calls.size) throw new HttpError(502, "方舟工具调用因输出达到长度上限而中断");
        const orderedCalls = [...this.calls.entries()].sort(([first], [second]) => first - second);
        const toolCalls = readArkFunctionCalls(orderedCalls.map(([, call]) => ({
            id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" },
        })));
        if (this.finishReason === "tool_calls" && !toolCalls.length) throw new HttpError(502, "方舟文本流未返回完整的工具调用");
        if (!this.text.trim() && !toolCalls.length) throw new HttpError(502, "方舟未返回有效的文本结果");
        return { text: this.text, reasoning: this.reasoning || undefined, tool_calls: toolCalls.length ? toolCalls : undefined };
    }
}

export async function readArkTextStream(body: ReadableStream<Uint8Array>, onDraft?: (text: string) => Promise<void>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = { buffer: "" };
    const draft = new ArkTextDraft();
    let total = 0;

    async function consume(chunk: string, flush = false) {
        const lengthBefore = draft.text.length;
        try {
            consumeServerSentEvents(parser, chunk, draft.consume, flush);
        } finally {
            if (draft.text.length > lengthBefore && draft.text.length <= MAX_TEXT_LENGTH) await onDraft?.(draft.text);
        }
    }

    try {
        while (!draft.ended) {
            const { done, value } = await reader.read();
            if (done) {
                await consume(decoder.decode(), true);
                break;
            }
            total += value.byteLength;
            if (total > MAX_STREAM_BYTES) throw new HttpError(502, "方舟文本流超过可读取的大小");
            await consume(decoder.decode(value, { stream: true }));
        }
        return draft.result();
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
