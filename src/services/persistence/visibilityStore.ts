// src\services\persistence\visibilityStore.ts
// Longitudinal store for the AI Visibility agent: every run (keyed by startup_id + run timestamp), its raw responses,
// parsed results and call log, plus the query set that produced it. The agent depends on this interface only, so the
// backend can be files (default, no database needed), memory (tests) or MongoDB (production).
import fs from "fs/promises";
import path from "path";
import type { Db } from "mongodb";
import type { CallLogEntry, ParsedResponse, RawResponse, VisibilityQuery } from "../../types/aiVisibility";
import type { AIVisibilityInput, AIVisibilityOutput } from "../../types/schema";

export interface StoredRun {
    run_id: string;
    startup_id: string;
    startup_name: string;
    run_timestamp: string;
    scoring_version: string;
    status: AIVisibilityOutput["status"];
    inputs_hash: string;
    input_snapshot: AIVisibilityInput;
    output: AIVisibilityOutput;
}

export interface VisibilityStore {
    saveRun(run: StoredRun): Promise<void>;
    saveRawResponses(runId: string, rows: RawResponse[]): Promise<void>;
    saveParsedResults(runId: string, rows: ParsedResponse[]): Promise<void>;
    saveTrace(runId: string, entries: CallLogEntry[]): Promise<void>;
    /** Resolves a `raw_trace_id` to the full call log, or null when it is unknown. */
    getTrace(runId: string): Promise<CallLogEntry[] | null>;
    /** The most recent stored run for the startup, ignoring `excludeRunId` (the run being written). */
    getLatestRun(startupId: string, excludeRunId?: string): Promise<StoredRun | null>;
    /** One stored run by its id, or null when it is unknown. */
    getRun(runId: string): Promise<StoredRun | null>;
    /** The raw responses saved for a run, or null when none were saved. */
    getRawResponses(runId: string): Promise<RawResponse[] | null>;
    /** The parsed results saved for a run, or null when none were saved. */
    getParsedResults(runId: string): Promise<ParsedResponse[] | null>;
    getQuerySet(startupId: string, inputsHash: string): Promise<VisibilityQuery[] | null>;
    saveQuerySet(startupId: string, inputsHash: string, queries: VisibilityQuery[]): Promise<void>;
}

export function deriveStartupId(startupName: string): string {
    return startupName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

const latest = (runs: StoredRun[], excludeRunId?: string): StoredRun | null =>
    runs
        .filter((run) => run.run_id !== excludeRunId)
        .sort((a, b) => Date.parse(b.run_timestamp) - Date.parse(a.run_timestamp))[0] ?? null;

// ==================== In memory ====================

export class InMemoryVisibilityStore implements VisibilityStore {
    readonly runs: StoredRun[] = [];
    readonly raw = new Map<string, RawResponse[]>();
    readonly parsed = new Map<string, ParsedResponse[]>();
    readonly traces = new Map<string, CallLogEntry[]>();
    private readonly querySets = new Map<string, VisibilityQuery[]>();

    async saveRun(run: StoredRun): Promise<void> {
        const index = this.runs.findIndex((r) => r.run_id === run.run_id);
        if (index >= 0) this.runs[index] = run;
        else this.runs.push(run);
    }
    async saveRawResponses(runId: string, rows: RawResponse[]): Promise<void> { this.raw.set(runId, rows); }
    async saveParsedResults(runId: string, rows: ParsedResponse[]): Promise<void> { this.parsed.set(runId, rows); }
    async saveTrace(runId: string, entries: CallLogEntry[]): Promise<void> { this.traces.set(runId, entries); }
    async getTrace(runId: string): Promise<CallLogEntry[] | null> { return this.traces.get(runId) ?? null; }
    async getLatestRun(startupId: string, excludeRunId?: string): Promise<StoredRun | null> {
        return latest(this.runs.filter((r) => r.startup_id === startupId), excludeRunId);
    }
    async getRun(runId: string): Promise<StoredRun | null> { return this.runs.find((r) => r.run_id === runId) ?? null; }
    async getRawResponses(runId: string): Promise<RawResponse[] | null> { return this.raw.get(runId) ?? null; }
    async getParsedResults(runId: string): Promise<ParsedResponse[] | null> { return this.parsed.get(runId) ?? null; }
    async getQuerySet(startupId: string, inputsHash: string): Promise<VisibilityQuery[] | null> {
        return this.querySets.get(`${startupId}|${inputsHash}`) ?? null;
    }
    async saveQuerySet(startupId: string, inputsHash: string, queries: VisibilityQuery[]): Promise<void> {
        this.querySets.set(`${startupId}|${inputsHash}`, queries);
    }
}

// ==================== Files ====================

export const safeName = (value: string): string => value.replace(/[^a-zA-Z0-9_.-]+/g, "_").replace(/^\.+/, "_");

export async function readJson<T>(file: string): Promise<T | null> {
    try {
        return JSON.parse(await fs.readFile(file, "utf-8")) as T;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

/** JSON files under one directory: works with no database, which suits scheduled runs and local use. */
export class FileVisibilityStore implements VisibilityStore {
    constructor(private readonly dir: string = process.env.AI_VISIBILITY_DIR ?? path.join(process.cwd(), ".traces", "ai-visibility")) {}

    private async write(relative: string, value: unknown): Promise<void> {
        const file = path.join(this.dir, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(value), "utf-8");
    }

    async saveRun(run: StoredRun): Promise<void> {
        await this.write(path.join("runs", safeName(run.startup_id), `${safeName(run.run_timestamp)}_${safeName(run.run_id)}.json`), run);
    }
    async saveRawResponses(runId: string, rows: RawResponse[]): Promise<void> { await this.write(path.join("raw", `${safeName(runId)}.json`), rows); }
    async saveParsedResults(runId: string, rows: ParsedResponse[]): Promise<void> { await this.write(path.join("parsed", `${safeName(runId)}.json`), rows); }
    async saveTrace(runId: string, entries: CallLogEntry[]): Promise<void> { await this.write(path.join("traces", `${safeName(runId)}.json`), entries); }
    async getTrace(runId: string): Promise<CallLogEntry[] | null> { return readJson<CallLogEntry[]>(path.join(this.dir, "traces", `${safeName(runId)}.json`)); }

    async getLatestRun(startupId: string, excludeRunId?: string): Promise<StoredRun | null> {
        const folder = path.join(this.dir, "runs", safeName(startupId));
        let names: string[];
        try {
            names = await fs.readdir(folder);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
        const runs: StoredRun[] = [];
        for (const name of names.filter((n) => n.endsWith(".json"))) {
            const run = await readJson<StoredRun>(path.join(folder, name));
            if (run) runs.push(run);
        }
        return latest(runs, excludeRunId);
    }

    /** Runs are filed by startup, so a lookup by id scans the startup folders for the file ending in that id. */
    async getRun(runId: string): Promise<StoredRun | null> {
        const root = path.join(this.dir, "runs");
        let folders: string[];
        try {
            folders = await fs.readdir(root);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
        const suffix = `_${safeName(runId)}.json`;
        for (const folder of folders) {
            const names = await fs.readdir(path.join(root, folder));
            for (const name of names.filter((n) => n.endsWith(suffix))) {
                const run = await readJson<StoredRun>(path.join(root, folder, name));
                if (run?.run_id === runId) return run;
            }
        }
        return null;
    }

    async getRawResponses(runId: string): Promise<RawResponse[] | null> {
        return readJson<RawResponse[]>(path.join(this.dir, "raw", `${safeName(runId)}.json`));
    }

    async getParsedResults(runId: string): Promise<ParsedResponse[] | null> {
        return readJson<ParsedResponse[]>(path.join(this.dir, "parsed", `${safeName(runId)}.json`));
    }

    async getQuerySet(startupId: string, inputsHash: string): Promise<VisibilityQuery[] | null> {
        return readJson<VisibilityQuery[]>(path.join(this.dir, "query_sets", `${safeName(startupId)}_${safeName(inputsHash)}.json`));
    }
    async saveQuerySet(startupId: string, inputsHash: string, queries: VisibilityQuery[]): Promise<void> {
        await this.write(path.join("query_sets", `${safeName(startupId)}_${safeName(inputsHash)}.json`), queries);
    }
}

// ==================== MongoDB ====================

export interface VisibilityCollectionNames {
    runs: string;
    raw: string;
    parsed: string;
    traces: string;
    querySets: string;
}

const DEFAULT_COLLECTIONS: VisibilityCollectionNames = {
    runs: "ai_visibility_runs",
    raw: "ai_visibility_raw_responses",
    parsed: "ai_visibility_parsed_results",
    traces: "ai_visibility_traces",
    querySets: "ai_visibility_query_sets",
};

/** MongoDB backend. It uses the application's existing `Db` (see config/dbConn.ts) and never connects on its own. */
export class MongoVisibilityStore implements VisibilityStore {
    private readonly names: VisibilityCollectionNames;

    constructor(private readonly db: Db, names: Partial<VisibilityCollectionNames> = {}) {
        this.names = { ...DEFAULT_COLLECTIONS, ...names };
    }

    async ensureIndexes(): Promise<void> {
        await this.db.collection(this.names.runs).createIndex({ run_id: 1 }, { unique: true });
        await this.db.collection(this.names.runs).createIndex({ startup_id: 1, run_timestamp: -1 });
        await this.db.collection(this.names.raw).createIndex({ run_id: 1 });
        await this.db.collection(this.names.parsed).createIndex({ run_id: 1 });
        await this.db.collection(this.names.traces).createIndex({ run_id: 1 }, { unique: true });
        await this.db.collection(this.names.querySets).createIndex({ startup_id: 1, inputs_hash: 1 }, { unique: true });
    }

    async saveRun(run: StoredRun): Promise<void> {
        await this.db.collection(this.names.runs).updateOne({ run_id: run.run_id }, { $set: run }, { upsert: true });
    }

    async saveRawResponses(runId: string, rows: RawResponse[]): Promise<void> {
        const collection = this.db.collection(this.names.raw);
        await Promise.all(rows.map((row) => collection.updateOne({ response_id: row.response_id }, { $set: { ...row, run_id: runId } }, { upsert: true })));
    }

    async saveParsedResults(runId: string, rows: ParsedResponse[]): Promise<void> {
        const collection = this.db.collection(this.names.parsed);
        await Promise.all(rows.map((row) => collection.updateOne(
            { response_id: row.response_id, subject: row.subject },
            { $set: { ...row, run_id: runId } },
            { upsert: true },
        )));
    }

    async saveTrace(runId: string, entries: CallLogEntry[]): Promise<void> {
        await this.db.collection(this.names.traces).updateOne({ run_id: runId }, { $set: { run_id: runId, entries } }, { upsert: true });
    }

    async getTrace(runId: string): Promise<CallLogEntry[] | null> {
        const doc = await this.db.collection(this.names.traces).findOne({ run_id: runId });
        return doc ? (doc.entries as CallLogEntry[]) : null;
    }

    async getLatestRun(startupId: string, excludeRunId?: string): Promise<StoredRun | null> {
        const docs = await this.db.collection(this.names.runs).find({ startup_id: startupId }).toArray();
        const runs = docs.map(({ _id, ...rest }) => rest as unknown as StoredRun);
        return latest(runs, excludeRunId);
    }

    async getRun(runId: string): Promise<StoredRun | null> {
        const doc = await this.db.collection(this.names.runs).findOne({ run_id: runId });
        if (!doc) return null;
        const { _id, ...rest } = doc;
        return rest as unknown as StoredRun;
    }

    async getRawResponses(runId: string): Promise<RawResponse[] | null> {
        const docs = await this.db.collection(this.names.raw).find({ run_id: runId }).toArray();
        return docs.length === 0 ? null : docs.map(({ _id, ...rest }) => rest as unknown as RawResponse);
    }

    async getParsedResults(runId: string): Promise<ParsedResponse[] | null> {
        const docs = await this.db.collection(this.names.parsed).find({ run_id: runId }).toArray();
        // run_id is added on save for the index; it is not part of a ParsedResponse.
        return docs.length === 0 ? null : docs.map(({ _id, run_id: _runId, ...rest }) => rest as unknown as ParsedResponse);
    }

    async getQuerySet(startupId: string, inputsHash: string): Promise<VisibilityQuery[] | null> {
        const doc = await this.db.collection(this.names.querySets).findOne({ startup_id: startupId, inputs_hash: inputsHash });
        return doc ? (doc.queries as VisibilityQuery[]) : null;
    }

    async saveQuerySet(startupId: string, inputsHash: string, queries: VisibilityQuery[]): Promise<void> {
        await this.db.collection(this.names.querySets).updateOne(
            { startup_id: startupId, inputs_hash: inputsHash },
            { $set: { startup_id: startupId, inputs_hash: inputsHash, queries } },
            { upsert: true },
        );
    }
}
