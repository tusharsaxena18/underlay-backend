// Founders working through a plan: status updates are stored as events, and progress reports compare stored audits.
import assert from "node:assert/strict";
import test from "node:test";
import { runVisibilityAdvisor } from "../../../agents/aiVisibility/advisor/advisorAgent";
import { resolveAdvisorConfig } from "../../../agents/aiVisibility/advisor/config";
import { AdvisorRequestError, createProgressReport, updateActionStatus, type TrackingDeps } from "../../../agents/aiVisibility/advisor/planTracking";
import { AdvisorPlanSchema, ProgressReportSchema, type AdvisorErrorCode } from "../../../types/aiVisibilityAdvisor";
import { auditOutput, storedRun } from "./fixtures";
import { actionFor, followupOutput, followupRun, parsedFor, plannedStores, PLAN_ID, quiet, rawFor } from "./progressFixtures";

const NOW = "2026-12-21T00:00:00.000Z";

async function setup() {
    const stores = await plannedStores();
    const deps: TrackingDeps = { ...stores, config: resolveAdvisorConfig(), now: () => new Date(NOW) };
    return { ...stores, deps };
}

async function rejectsWith(promise: Promise<unknown>, code: AdvisorErrorCode, pattern?: RegExp): Promise<void> {
    await assert.rejects(promise, (error: unknown) => {
        assert.ok(error instanceof AdvisorRequestError, `expected an AdvisorRequestError, got ${String(error)}`);
        assert.equal(error.code, code, error.message);
        if (pattern) assert.match(error.message, pattern);
        return true;
    });
}

// ==================== Status updates ====================

test("marking an action done updates the stored plan and records an event", async () => {
    const { deps, plan, advisorStore } = await setup();
    const action = actionFor(plan, "accuracy_diff.pricing_model");

    const updated = AdvisorPlanSchema.parse(await updateActionStatus(PLAN_ID, action.action_id, { status: "done", note: "Fixed on G2", published_url: "https://www.g2.com/products/ledgerly" }, deps));

    assert.equal(updated.actions.find((a) => a.action_id === action.action_id)?.status, "done");
    assert.deepEqual(await advisorStore.getPlan(PLAN_ID), updated, "the stored plan carries the new status");
    const others = (a: typeof plan.actions[number]) => a.action_id !== action.action_id;
    assert.deepEqual(updated.actions.filter(others), plan.actions.filter(others), "other actions are untouched");

    const events = await advisorStore.getActionEvents(PLAN_ID);
    assert.equal(events.length, 1);
    assert.deepEqual(
        { ...events[0], event_id: "x" },
        { event_id: "x", plan_id: PLAN_ID, action_id: action.action_id, ts: NOW, from_status: "todo", to_status: "done", note: "Fixed on G2", published_url: "https://www.g2.com/products/ledgerly" },
    );
    assert.ok(events[0]?.event_id);
});

test("invalid updates are rejected and change nothing", async () => {
    const { deps, plan, advisorStore } = await setup();
    const id = actionFor(plan, "accuracy_diff.pricing_model").action_id;
    for (const body of [{ status: "finished" }, {}, { status: "done", published_url: "not a url" }, { status: "done", extra: 1 }, null, "done"]) {
        await rejectsWith(updateActionStatus(PLAN_ID, id, body, deps), "invalid_input");
    }
    assert.deepEqual(await advisorStore.getPlan(PLAN_ID), plan);
    assert.deepEqual(await advisorStore.getActionEvents(PLAN_ID), []);
});

test("unknown plans and actions are not found", async () => {
    const { deps, plan } = await setup();
    await rejectsWith(updateActionStatus("plan_nope", plan.actions[0]?.action_id ?? "a", { status: "done" }, deps), "not_found", /plan_nope/);
    await rejectsWith(updateActionStatus(PLAN_ID, "a_nope", { status: "done" }, deps), "not_found", /a_nope/);
});

test("a status set through tracking feeds the next plan: a 'done' fix whose problem persists is reopened", async () => {
    const { deps, plan, visibilityStore, advisorStore } = await setup();
    const id = actionFor(plan, "accuracy_diff.pricing_model").action_id;
    await updateActionStatus(PLAN_ID, id, { status: "done" }, deps);

    const next = await runVisibilityAdvisor({ run_id: "run_1", previous_plan_id: PLAN_ID }, { visibilityStore, advisorStore, logger: quiet, draft: null, planId: "plan_next" });
    const carried = next.actions.find((a) => a.action_id === id);
    assert.equal(carried?.status, "todo");
    assert.ok(carried?.history_note);
});

// ==================== Progress reports ====================

async function withFollowup(deps: TrackingDeps, overrides: Parameters<typeof followupRun>[1] = {}, runId = "run_2", at = "2026-12-20T00:00:00.000Z") {
    await deps.visibilityStore.saveRun(followupRun(followupOutput(runId, at), { run_timestamp: at, ...overrides }));
    await deps.visibilityStore.saveParsedResults(runId, parsedFor(["cat_01"]));
    await deps.visibilityStore.saveRawResponses(runId, rawFor(runId, "gemini-2.5-flash-lite-001"));
}

test("a progress report is built from the stored runs and events, stored, and rebuilt on request", async () => {
    const { deps, plan, advisorStore } = await setup();
    await withFollowup(deps);
    const id = actionFor(plan, "accuracy_diff.pricing_model").action_id;
    await updateActionStatus(PLAN_ID, id, { status: "done", published_url: "https://ledgerly.example.com/pricing" }, deps);

    const report = ProgressReportSchema.parse(await createProgressReport(PLAN_ID, { followup_run_id: "run_2" }, deps));
    assert.equal(report.generated_at, NOW);
    assert.equal(report.model_changed, false);
    const pricing = report.actions.find((a) => a.action_id === id);
    assert.deepEqual([pricing?.status, pricing?.completed_at, pricing?.outcome, pricing?.published_url], ["done", NOW, "improved", "https://ledgerly.example.com/pricing"]);
    assert.deepEqual(await advisorStore.getProgressReport(PLAN_ID, "run_2"), report);

    await updateActionStatus(PLAN_ID, id, { status: "skipped" }, deps);
    const again = await createProgressReport(PLAN_ID, { followup_run_id: "run_2" }, deps);
    assert.equal(again.actions.find((a) => a.action_id === id)?.status, "skipped");
    assert.deepEqual(await advisorStore.getProgressReport(PLAN_ID, "run_2"), again, "the stored report is replaced");
});

test("progress requests that cannot be honoured say why", async () => {
    const { deps, advisorStore } = await setup();
    await withFollowup(deps);
    await withFollowup(deps, { startup_id: "someone_else" }, "run_other");
    await withFollowup(deps, {}, "run_older", "2026-11-20T00:00:00.000Z");
    await withFollowup(deps, { status: "failed" }, "run_failed");

    for (const body of [{}, { followup_run_id: "" }, { followup_run_id: 7 }, null]) await rejectsWith(createProgressReport(PLAN_ID, body, deps), "invalid_input");
    await rejectsWith(createProgressReport("plan_nope", { followup_run_id: "run_2" }, deps), "not_found", /plan_nope/);
    await rejectsWith(createProgressReport(PLAN_ID, { followup_run_id: "run_nope" }, deps), "not_found", /run_nope/);
    await rejectsWith(createProgressReport(PLAN_ID, { followup_run_id: "run_1" }, deps), "invalid_input", /baseline/);
    await rejectsWith(createProgressReport(PLAN_ID, { followup_run_id: "run_other" }, deps), "conflict", /startup/);
    await rejectsWith(createProgressReport(PLAN_ID, { followup_run_id: "run_older" }, deps), "conflict", /after/);
    await rejectsWith(createProgressReport(PLAN_ID, { followup_run_id: "run_failed" }, deps), "conflict", /failed/);
    assert.equal(await advisorStore.getProgressReport(PLAN_ID, "run_other"), null, "nothing is stored for a rejected request");
});

test("a failed plan has no baseline to compare against", async () => {
    const { deps } = await setup();
    await deps.visibilityStore.saveRun({ ...storedRun({ ...auditOutput({ status: "failed" }), run_id: "run_bad" }), run_id: "run_bad" });
    const failed = await runVisibilityAdvisor({ run_id: "run_bad" }, { ...deps, logger: quiet, draft: null, planId: "plan_failed" });
    assert.equal(failed.status, "failed");
    await withFollowup(deps);
    await rejectsWith(createProgressReport("plan_failed", { followup_run_id: "run_2" }, deps), "conflict", /failed/);
});
