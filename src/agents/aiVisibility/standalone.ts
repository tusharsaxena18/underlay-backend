// src\agents\aiVisibility\standalone.ts
// Runs audits without the orchestrator, for scheduled monitoring: `npm run audit:ai-visibility -- input.json [more.json]`.
// Point cron (or any scheduler) at that command. Persistence is MongoDB when MONGO_URI is set, otherwise JSON files, and
// runs are checkpointed so one that crashes can be resumed.
import dotenv from "dotenv";
dotenv.config();

import fs from "fs/promises";
import { MongoCheckpointSaver } from "../../services/persistence/mongoCheckpointSaver";
import { FileVisibilityStore, MongoVisibilityStore, type VisibilityStore } from "../../services/persistence/visibilityStore";
import { closeDb, getDb } from "../../config/dbConn";
import { runVisibilityAudit, type AuditOptions } from "./aiVisibilityAgent";
import type { AIVisibilityOutput } from "../../types/schema";

/** Runs the given inputs one after another and returns every output; one failure never stops the rest. */
export async function runScheduledAudits(inputs: unknown[], options: AuditOptions = {}): Promise<AIVisibilityOutput[]> {
    const outputs: AIVisibilityOutput[] = [];
    for (const input of inputs) outputs.push(await runVisibilityAudit(input, options));
    return outputs;
}

async function main(): Promise<void> {
    const files = process.argv.slice(2);
    if (files.length === 0) {
        console.error("Usage: npm run audit:ai-visibility -- <input.json> [more.json ...]");
        process.exit(2);
    }

    const inputs = await Promise.all(files.map(async (file) => JSON.parse(await fs.readFile(file, "utf-8")) as unknown));
    const options: AuditOptions = {};
    let store: VisibilityStore = new FileVisibilityStore();

    if (process.env.MONGO_URI) {
        // The application's own connection helper; this entry point is the "application" when run standalone.
        const db = await getDb();
        const mongoStore = new MongoVisibilityStore(db);
        const checkpointer = new MongoCheckpointSaver(db);
        await Promise.all([mongoStore.ensureIndexes(), checkpointer.ensureIndexes()]);
        store = mongoStore;
        options.checkpointer = checkpointer;
    }
    options.store = store;

    for (const output of await runScheduledAudits(inputs, options)) {
        console.log(`${output.startup_name}: ${output.status} | composite ${output.findings.metrics.composite_visibility_score ?? "n/a"} | confidence ${output.confidence} | trace ${output.raw_trace_id}`);
    }
    await closeDb();
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch((error: unknown) => {
        console.error("Scheduled audit failed:", error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
