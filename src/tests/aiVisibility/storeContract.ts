// src\tests\aiVisibility\storeContract.ts
// Behaviour every VisibilityStore backend must have.
import assert from "node:assert/strict";
import type { VisibilityStore, StoredRun } from "../../services/persistence/visibilityStore";
import type { AIVisibilityOutput } from "../../types/schema";
import type { CallLogEntry, VisibilityQuery } from "../../types/aiVisibility";
import { failedReport } from "../../agents/aiVisibility/tools/assembleReport";
import { config, parsed, raw } from "./helpers";

function run(id: string, startupId: string, timestamp: string): StoredRun {
    const output: AIVisibilityOutput = failedReport({ runId: id, runTimestamp: timestamp, startupName: "Ledgerly", reason: "fixture", config: config() });
    return {
        run_id: id, startup_id: startupId, startup_name: "Ledgerly", run_timestamp: timestamp, scoring_version: "v2", status: "partial",
        inputs_hash: "h", input_snapshot: { startup_name: "Ledgerly", icp: "i", problem_statement: "p", category: "c", competitors: [], ground_truth: {} }, output,
    };
}

export async function runStoreContract(store: VisibilityStore): Promise<void> {
    assert.equal(await store.getLatestRun("ledgerly"), null, "no run yet");

    await store.saveRun(run("run_a", "ledgerly", "2026-12-01T00:00:00.000Z"));
    await store.saveRun(run("run_b", "ledgerly", "2026-12-08T00:00:00.000Z"));
    await store.saveRun(run("run_other", "someone_else", "2026-12-20T00:00:00.000Z"));
    assert.equal((await store.getLatestRun("ledgerly"))?.run_id, "run_b", "latest by run timestamp, per startup");
    assert.equal((await store.getLatestRun("ledgerly", "run_b"))?.run_id, "run_a", "the run being written is excluded");

    await store.saveRun(run("run_a", "ledgerly", "2026-12-01T00:00:00.000Z"));
    assert.equal((await store.getLatestRun("ledgerly", "run_b"))?.run_id, "run_a", "saving a run twice is idempotent");

    const entries: CallLogEntry[] = [{ ts: "2026-12-15T00:00:00.000Z", kind: "query", run_id: "run_b", detail: { model_version: "m-1" } }];
    assert.equal(await store.getTrace("run_b"), null, "an unknown trace id resolves to null");
    await store.saveTrace("run_b", entries);
    assert.deepEqual(await store.getTrace("run_b"), entries);

    await store.saveRawResponses("run_b", [raw({ response_id: "r1", run_id: "run_b", response_text: "hello" })]);
    await store.saveRawResponses("run_b", [raw({ response_id: "r1", run_id: "run_b", response_text: "hello" })]);
    await store.saveParsedResults("run_b", [{ ...parsed({ response_id: "r1" }) }]);
    // Read-back of raw responses, used by the advisor's progress report to compare model versions between runs.
    assert.deepEqual(await store.getRawResponses("run_b"), [raw({ response_id: "r1", run_id: "run_b", response_text: "hello" })], "raw responses read back as saved, once");
    assert.equal(await store.getRawResponses("run_missing"), null, "no raw responses stored for the run");

    const queries: VisibilityQuery[] = [{ query_id: "cat_01", template_id: "cat_01", query_type: "category", text: "best tool?", template_text: "best tool?", paraphrased: false }];
    assert.equal(await store.getQuerySet("ledgerly", "k1"), null);
    await store.saveQuerySet("ledgerly", "k1", queries);
    assert.deepEqual(await store.getQuerySet("ledgerly", "k1"), queries);
    assert.equal(await store.getQuerySet("ledgerly", "k2"), null, "query sets are keyed by inputs");

    // Read-back by run id, used by the advisor to load a specific audit rather than only the latest one.
    assert.equal((await store.getRun("run_a"))?.run_id, "run_a");
    assert.equal((await store.getRun("run_a"))?.startup_id, "ledgerly");
    assert.equal(await store.getRun("run_missing"), null, "an unknown run id resolves to null");

    const parsedRow = parsed({ response_id: "r2", query_id: "cat_01" });
    assert.equal(await store.getParsedResults("run_c"), null, "no parsed results stored for the run yet");
    await store.saveParsedResults("run_c", [parsedRow]);
    await store.saveParsedResults("run_c", [parsedRow]);
    assert.deepEqual(await store.getParsedResults("run_c"), [parsedRow], "parsed results read back as saved, once");
}
