import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import test from "node:test";
import {
    FileAdvisorStore,
    InMemoryAdvisorStore,
    MongoAdvisorStore,
    type AdvisorStore,
} from "../../../services/persistence/advisorStore";
import type { ActionEvent, AdvisorPlan, ProgressReport } from "../../../types/aiVisibilityAdvisor";
import type { CallLogEntry } from "../../../types/aiVisibility";
import { FakeDb } from "../fakeDb";

const plan = (id: string): AdvisorPlan => ({
    agent_name: "ai_visibility_advisor",
    advisor_version: "a1",
    plan_id: id,
    run_id: "run_1",
    startup_name: "Ledgerly",
    generated_at: "2026-12-16T00:00:00.000Z",
    status: "success",
    baseline: {
        composite_visibility_score: 0.5,
        mention_rate_by_query_type: { category: 0.2 },
        accuracy_score: 0.8,
        sentiment_score: 0.6,
        competitive_fairness_score: null,
        audit_confidence: 0.7,
        models_measured: ["gemini"],
    },
    headline: "h",
    diagnoses: [],
    actions: [],
    schedule: { this_week: [], later: [] },
    not_measured: [],
    next_check: { after_days: 75, reason: "r" },
    limitations: [],
    raw_trace_id: id,
});

const actionEvent = (id: string, planId: string, ts: string): ActionEvent => ({
    event_id: id, plan_id: planId, action_id: "a_fix_facts_pricing_model", ts, from_status: "todo", to_status: "done",
});

const report = (planId: string, followupRunId: string, summary = "s"): ProgressReport => ({
    plan_id: planId,
    baseline_run_id: "run_1",
    followup_run_id: followupRunId,
    generated_at: "2026-12-20T00:00:00.000Z",
    days_between: 19,
    comparable: true,
    model_versions: { baseline: { gemini: "v1" }, followup: { gemini: "v1" } },
    model_changed: false,
    metric_deltas: { baseline_run_id: "run_1", composite: 0.1, by_dimension: {}, by_model: {}, by_query_type: {}, large_swings: [] },
    actions: [],
    summary,
    attribution_note: "a",
    limitations: [],
});

async function runAdvisorStoreContract(store: AdvisorStore): Promise<void> {
    assert.equal(await store.getPlan("plan_a"), null, "unknown plan id resolves to null");
    await store.savePlan(plan("plan_a"));
    await store.savePlan(plan("plan_a"));
    assert.deepEqual(await store.getPlan("plan_a"), plan("plan_a"), "saved once, read back as saved");

    const entries: CallLogEntry[] = [{ ts: "2026-12-16T00:00:00.000Z", kind: "node", run_id: "plan_a", detail: { node: "diagnose" } }];
    assert.equal(await store.getTrace("plan_a"), null);
    await store.saveTrace("plan_a", entries);
    assert.deepEqual(await store.getTrace("plan_a"), entries);

    // Action events: append-only per plan, returned oldest first, idempotent by event id.
    assert.deepEqual(await store.getActionEvents("plan_a"), [], "no events yet");
    const later = actionEvent("e2", "plan_a", "2026-12-18T00:00:00.000Z");
    const earlier = { ...actionEvent("e1", "plan_a", "2026-12-17T00:00:00.000Z"), note: "done on G2", published_url: "https://www.g2.com/products/ledgerly" };
    await store.saveActionEvent(later);
    await store.saveActionEvent(earlier);
    await store.saveActionEvent(later);
    await store.saveActionEvent(actionEvent("e3", "plan_b", "2026-12-16T00:00:00.000Z"));
    assert.deepEqual(await store.getActionEvents("plan_a"), [earlier, later], "per plan, oldest first, saved once");

    // Progress reports: one per plan and follow-up run, replaced when rebuilt.
    assert.equal(await store.getProgressReport("plan_a", "run_2"), null);
    await store.saveProgressReport(report("plan_a", "run_2"));
    await store.saveProgressReport(report("plan_a", "run_3"));
    assert.deepEqual(await store.getProgressReport("plan_a", "run_2"), report("plan_a", "run_2"));
    await store.saveProgressReport(report("plan_a", "run_2", "rebuilt"));
    assert.equal((await store.getProgressReport("plan_a", "run_2"))?.summary, "rebuilt");
    assert.equal((await store.getProgressReport("plan_a", "run_3"))?.summary, "s");
    assert.equal(await store.getProgressReport("plan_b", "run_2"), null);

    // Listing, for the research export: every plan, oldest first; a plan's reports, ordered by follow-up run.
    await store.savePlan({ ...plan("plan_c"), generated_at: "2026-12-10T00:00:00.000Z" });
    assert.deepEqual((await store.listPlans()).map((p) => p.plan_id), ["plan_c", "plan_a"]);
    assert.deepEqual((await store.listProgressReports("plan_a")).map((r) => [r.followup_run_id, r.summary]), [["run_2", "rebuilt"], ["run_3", "s"]]);
    assert.deepEqual(await store.listProgressReports("plan_c"), []);
}

test("in-memory advisor store satisfies the contract", async () => runAdvisorStoreContract(new InMemoryAdvisorStore()));
test("MongoDB advisor store satisfies the contract (against an in-memory driver double)", async () => runAdvisorStoreContract(new MongoAdvisorStore(new FakeDb().asDb())));
test("file advisor store satisfies the contract and stays inside its directory", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-store-"));
    await runAdvisorStoreContract(new FileAdvisorStore(path.join(dir, "inside")));

    const store = new FileAdvisorStore(path.join(dir, "inside"));
    await store.savePlan(plan("../../escape"));
    assert.deepEqual(await fs.readdir(dir), ["inside"]);
    assert.equal((await store.getPlan("../../escape"))?.plan_id, "../../escape");
    await fs.rm(dir, { recursive: true, force: true });
});
