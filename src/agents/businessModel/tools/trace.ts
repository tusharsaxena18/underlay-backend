import fs from "fs/promises";
import path from "path";
import type { TraceEvent } from "../../../types/businessModel";

export function traceEvent(stage: string, message: string, data?: Record<string, unknown>): TraceEvent {
    return { ts: new Date().toISOString(), stage, message, ...(data ? { data } : {}) };
}

/**
 * Persists the full extraction/derivation log behind an output's raw_trace_id.
 * Kept behind an interface so a MongoDB-backed store can replace the file store later.
 */
export interface TraceStore {
    save(traceId: string, events: TraceEvent[]): Promise<void>;
}

export class FileTraceStore implements TraceStore {
    private readonly dir: string;

    constructor(dir?: string) {
        this.dir = dir ?? process.env.TRACE_DIR ?? path.join(process.cwd(), ".traces");
    }

    async save(traceId: string, events: TraceEvent[]): Promise<void> {
        await fs.mkdir(this.dir, { recursive: true });
        await fs.writeFile(
            path.join(this.dir, `${traceId}.json`),
            JSON.stringify({ trace_id: traceId, events }, null, 2),
            "utf-8",
        );
    }
}

export class InMemoryTraceStore implements TraceStore {
    readonly traces = new Map<string, TraceEvent[]>();

    async save(traceId: string, events: TraceEvent[]): Promise<void> {
        this.traces.set(traceId, events);
    }
}
