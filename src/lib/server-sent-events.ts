export type ServerSentEvent = { event: string; id?: string; data: string };

export function consumeServerSentEvents(
    parser: { buffer: string },
    chunk: string,
    emit: (event: ServerSentEvent) => void,
    flush = false,
) {
    parser.buffer += chunk;
    for (;;) {
        const boundary = parser.buffer.match(/\r?\n\r?\n/u);
        if (!boundary || boundary.index === undefined) break;
        emitFrame(parser.buffer.slice(0, boundary.index), emit);
        parser.buffer = parser.buffer.slice(boundary.index + boundary[0].length);
    }
    if (flush && parser.buffer.trim()) {
        emitFrame(parser.buffer, emit);
        parser.buffer = "";
    }
}

function emitFrame(frame: string, emit: (event: ServerSentEvent) => void) {
    let event = "message";
    let id: string | undefined;
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/u)) {
        if (!line || line.startsWith(":")) continue;
        const separator = line.indexOf(":");
        const field = separator >= 0 ? line.slice(0, separator) : line;
        const value = separator >= 0 ? line.slice(separator + 1).replace(/^ /u, "") : "";
        if (field === "event") event = value || "message";
        if (field === "id") id = value;
        if (field === "data") data.push(value);
    }
    if (data.length) emit({ event, id, data: data.join("\n") });
}
