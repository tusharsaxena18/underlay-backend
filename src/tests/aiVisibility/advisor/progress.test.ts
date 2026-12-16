// Progress reports: reading each action's verification metric from two audits and labelling the outcome honestly.
import assert from "node:assert/strict";
import test from "node:test";
import { ATTRIBUTION_NOTE, compareProgress, type ProgressInput } from "../../../agents/aiVisibility/advisor/tools/progress";
import { readVerificationMetric, watchedMentionRate } from "../../../agents/aiVisibility/advisor/tools/verificationMetric";
import type { StoredRun } from "../../../services/persistence/visibilityStore";
import { ProgressReportSchema, type ActionEvent, type AdvisorPlan, type ProgressReport } from "../../../types/aiVisibilityAdvisor";
import { parsed } from "../helpers";
import { advisorConfig, auditOutput, storedRun } from "./fixtures";
import { actionFor, baselineOutput, followupOutput, followupRun, parsedFor, plannedStores, rawFor, type FollowupChanges } from "./progressFixtures";

// ==================== Reading a verification metric ====================

test("each verification metric the planner emits resolves to a number with the right direction", () => {
    const output = auditOutput({
        discovery_mention_rate: 0.25,
        sentiment_score: 0.6,
        ground_truth_completeness: 0.5,
        findings: {
            accuracy_diff: [
                { model: "gemini", field: "pricing_model", verdict: "correct", claimed: "$19", truth: "$19", query_id: "dir_01", response_id: "r1", method: "structured" },
                { model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "$19", query_id: "dir_01", response_id: "r2", method: "structured" },
                { model: "gemini", field: "pricing_model", verdict: "not_stated", claimed: null, truth: "$19", query_id: "dir_01", response_id: "r3", method: "structured" },
            ],
            knowledge_cutoff_flags: [{ model: "gemini", field: "current_stage", stale_value: "Seed", current_value: "Series A", query_id: "dir_01", reason: "earlier_stage", surfaces_to_update_first: [] }],
            consistency_issues: [
                { surface: "g2", field: "pricing_model", value: "Free", conflicts_with: "website", conflicting_value: "$19" },
                { surface: "linkedin", field: "pricing_model", value: "Free", conflicts_with: "website", conflicting_value: "$19" },
            ],
            source_trace: [{ domain: "g2.com", competitor_citations: 4, startup_present: false, signals: [], how_to_get_listed: "x" }],
            competitive_gap: [{ competitor: "Monday.com", their_mention_rate: 0.8, our_mention_rate: 0.2, queries_they_win: ["cat_01", "cat_02"] }],
            flag_details: [
                { code: "misattribution", severity: "warning", message: "another Ledgerly" },
                { code: "run_error", severity: "warning", message: "consistency_audit: website could not be fetched (403)" },
            ],
        },
    });

    const cases: [string, number | null, "higher" | "lower"][] = [
        ["confidence_breakdown.ground_truth_completeness", 0.5, "higher"],
        ["scoring_details.component_scores.mention_rate", 0.25, "higher"],
        ["metrics.mention_rate_by_model.gemini", 0.25, "higher"],
        ["metrics.mention_rate_by_model.claude", null, "higher"],
        ["metrics.sentiment_score", 0.6, "higher"],
        ["metrics.accuracy_score", 0.9, "higher"],
        ["accuracy_diff.pricing_model", 0.5, "higher"],
        ["accuracy_diff.founding_year", null, "higher"],
        ["knowledge_cutoff_flags.current_stage", 1, "lower"],
        ["knowledge_cutoff_flags.pricing_model", 0, "lower"],
        ["consistency_issues.pricing_model", 2, "lower"],
        ["source_trace.g2.com.startup_present", 0, "higher"],
        ["source_trace.capterra.com.startup_present", null, "higher"],
        ["competitive_gap.Monday.com.queries_they_win", 2, "lower"],
        ["competitive_gap.Wave.queries_they_win", null, "lower"],
        ["findings.flag_details.misattribution", 1, "lower"],
        ["consistency_audit.website.reachable", 0, "higher"],
        ["something.the.planner.never.emits", null, "higher"],
    ];
    for (const [metric, value, better] of cases) {
        const reading = readVerificationMetric(output, metric);
        assert.equal(reading.value, value, metric);
        assert.equal(reading.better, better, metric);
    }
    assert.equal(readVerificationMetric(auditOutput(), "consistency_audit.website.reachable").value, 1, "no fetch error means reachable");
});

test("partially correct answers count half in a field's accuracy", () => {
    const output = auditOutput({ findings: { accuracy_diff: [{ model: "gemini", field: "pricing_model", verdict: "partially_correct", claimed: "$19", truth: "$19/mo", query_id: "dir_01", response_id: "r1", method: "structured" }] } });
    assert.equal(readVerificationMetric(output, "accuracy_diff.pricing_model").value, 0.5);
});

test("the watched mention rate counts only the startup's determined answers to the listed questions", () => {
    const rows = [
        parsed({ response_id: "a", query_id: "cat_01", mentioned: true }),
        parsed({ response_id: "b", query_id: "cat_02", mentioned: false }),
        parsed({ response_id: "c", query_id: "cat_02", mentioned: null, status: "undetermined" }),
        parsed({ response_id: "d", query_id: "cat_02", subject: "QuickBooks", mentioned: true }),
        parsed({ response_id: "e", query_id: "prob_01", mentioned: true }),
        parsed({ response_id: "f", query_id: "cat_01", provider: "claude", mentioned: false }),
    ];
    assert.equal(watchedMentionRate(rows, { subject: "Ledgerly", queryIds: ["cat_01", "cat_02"] }), 1 / 3);
    assert.equal(watchedMentionRate(rows, { subject: "Ledgerly", queryIds: ["cat_01", "cat_02"], model: "gemini" }), 1 / 2);
    assert.equal(watchedMentionRate(rows, { subject: "Ledgerly", queryIds: ["dir_09"] }), null, "no answers to the watched questions");
});

// ==================== Comparing a plan's baseline with a follow-up ====================

async function scenario(o: {
    followupAt?: string;
    changes?: FollowupChanges;
    followupMentions?: string[];
    followupParsed?: boolean;
    followupVersion?: string | null;
    followup?: Partial<StoredRun>;
    events?: (plan: AdvisorPlan) => ActionEvent[];
} = {}): Promise<{ plan: AdvisorPlan; report: ProgressReport }> {
    const { plan } = await plannedStores();
    const followupAt = o.followupAt ?? "2026-12-20T00:00:00.000Z";
    const events = o.events ? o.events(plan) : [];
    // As updateActionStatus does: each event also sets the plan's current status, applied in time order.
    for (const e of [...events].sort((a, b) => a.ts.localeCompare(b.ts))) {
        plan.actions = plan.actions.map((a) => (a.action_id === e.action_id ? { ...a, status: e.to_status } : a));
    }
    const followup = followupRun(followupOutput("run_2", followupAt, o.changes), { run_timestamp: followupAt, ...o.followup });
    const input: ProgressInput = {
        plan,
        baseline: storedRun(baselineOutput()),
        followup,
        parsed: { baseline: parsedFor([]), followup: o.followupParsed === false ? null : parsedFor(o.followupMentions ?? ["cat_01"]) },
        raw: { baseline: rawFor("run_1", "gemini-2.5-flash-lite-001"), followup: o.followupVersion === null ? null : rawFor("run_2", o.followupVersion ?? "gemini-2.5-flash-lite-001") },
        events,
        config: advisorConfig(),
        generatedAt: "2026-12-21T00:00:00.000Z",
    };
    return { plan, report: ProgressReportSchema.parse(compareProgress(input)) };
}

const event = (plan: AdvisorPlan, actionId: string, ts: string, extra: Partial<ActionEvent> = {}): ActionEvent => ({
    event_id: `e_${actionId}_${ts}`, plan_id: plan.plan_id, action_id: actionId, ts, from_status: "todo", to_status: "done", ...extra,
});

const entry = (report: ProgressReport, actionId: string) => {
    const found = report.actions.find((a) => a.action_id === actionId);
    assert.ok(found, `no report entry for ${actionId}`);
    return found;
};

test("a follow-up 19 days later: fixed facts improve, a training-time fix that has not moved yet is too early", async () => {
    const { plan, report } = await scenario({
        events: (p) => [
            event(p, actionFor(p, "accuracy_diff.pricing_model").action_id, "2026-12-05T00:00:00.000Z", { published_url: "https://ledgerly.example.com/pricing" }),
            event(p, actionFor(p, "consistency_issues.pricing_model").action_id, "2026-12-05T00:00:00.000Z"),
        ],
    });

    assert.equal(report.plan_id, plan.plan_id);
    assert.equal(report.baseline_run_id, "run_1");
    assert.equal(report.followup_run_id, "run_2");
    assert.equal(report.days_between, 19);
    assert.equal(report.comparable, true);
    assert.equal(report.model_changed, false);
    assert.equal(report.attribution_note, ATTRIBUTION_NOTE);
    assert.equal(report.metric_deltas.baseline_run_id, "run_1");
    assert.equal(report.actions.length, plan.actions.length, "every plan action is reported");

    const pricing = entry(report, actionFor(plan, "accuracy_diff.pricing_model").action_id);
    assert.deepEqual([pricing.before, pricing.after, pricing.outcome], [0, 1, "improved"]);
    assert.equal(pricing.status, "done");
    assert.equal(pricing.completed_at, "2026-12-05T00:00:00.000Z");
    assert.equal(pricing.published_url, "https://ledgerly.example.com/pricing");

    const conflict = entry(report, actionFor(plan, "consistency_issues.pricing_model").action_id);
    assert.deepEqual([conflict.before, conflict.after, conflict.outcome], [1, 1, "too_early"]);
    assert.match(conflict.note, /15 days/, "days since it was marked done");

    const discovery = actionFor(plan, "scoring_details.component_scores.mention_rate");
    const watched = entry(report, discovery.action_id);
    assert.deepEqual([watched.before, watched.after, watched.outcome], [0, 1 / 3, "improved"], "measured on the questions the action targets");
    assert.match(watched.note, /3 question/);

    const rival = entry(report, actionFor(plan, "competitive_gap.QuickBooks.queries_they_win").action_id);
    assert.deepEqual([rival.before, rival.after, rival.outcome, rival.direction], [1, 0, "improved", "lower_is_better"]);
});

test("actions not marked done are compared but never credited, and the summary counts only done actions", async () => {
    const { plan, report } = await scenario({
        events: (p) => [event(p, actionFor(p, "accuracy_diff.pricing_model").action_id, "2026-12-05T00:00:00.000Z")],
    });
    const rival = entry(report, actionFor(plan, "competitive_gap.QuickBooks.queries_they_win").action_id);
    assert.equal(rival.status, "todo");
    assert.equal(rival.outcome, "improved");
    assert.equal(rival.completed_at, undefined);
    assert.match(rival.note, /not marked done/i);
    assert.match(report.summary, /1 action marked done/);
    assert.match(report.summary, /1 improved/);
});

test("a later status change wins: an action marked done and then reopened is not done", async () => {
    const { plan, report } = await scenario({
        events: (p) => {
            const id = actionFor(p, "accuracy_diff.pricing_model").action_id;
            return [
                event(p, id, "2026-12-06T00:00:00.000Z", { from_status: "done", to_status: "todo" }),
                event(p, id, "2026-12-05T00:00:00.000Z"),
            ];
        },
    });
    const pricing = entry(report, actionFor(plan, "accuracy_diff.pricing_model").action_id);
    assert.equal(pricing.status, "todo");
    assert.equal(pricing.completed_at, undefined);
});

test("after the training wait, no change is 'unchanged' and a step back is 'worse'", async () => {
    const { plan, report } = await scenario({
        followupAt: "2027-03-01T00:00:00.000Z",
        changes: { quickbooksWins: ["cat_01", "cat_02"] },
    });
    assert.equal(entry(report, actionFor(plan, "consistency_issues.pricing_model").action_id).outcome, "unchanged");
    const rival = entry(report, actionFor(plan, "competitive_gap.QuickBooks.queries_they_win").action_id);
    assert.deepEqual([rival.before, rival.after, rival.outcome], [1, 2, "worse"]);
});

test("an early follow-up still reports a regression as too early, not as proof the action failed", async () => {
    const { plan, report } = await scenario({ changes: { quickbooksWins: ["cat_01", "cat_02"] } });
    assert.equal(entry(report, actionFor(plan, "competitive_gap.QuickBooks.queries_they_win").action_id).outcome, "too_early");
});

test("a metric missing from the follow-up cannot be evaluated", async () => {
    const { plan, report } = await scenario({ changes: { quickbooksWins: null } });
    const rival = entry(report, actionFor(plan, "competitive_gap.QuickBooks.queries_they_win").action_id);
    assert.deepEqual([rival.before, rival.after, rival.outcome], [1, null, "not_evaluable"]);
});

test("without the follow-up's parsed answers, the targeted-questions measure falls back to the audit metric on both sides", async () => {
    const { plan, report } = await scenario({ followupParsed: false });
    const watched = entry(report, actionFor(plan, "scoring_details.component_scores.mention_rate").action_id);
    assert.deepEqual([watched.before, watched.after, watched.outcome], [0.1, 0.3, "improved"]);
});

test("a changed model version is flagged, because it can move every number on its own", async () => {
    const { report } = await scenario({ followupVersion: "gemini-3.0-flash-lite-001" });
    assert.equal(report.model_changed, true);
    assert.deepEqual(report.model_versions, { baseline: { gemini: "gemini-2.5-flash-lite-001" }, followup: { gemini: "gemini-3.0-flash-lite-001" } });
    assert.match(report.summary, /model version changed/i);
});

test("missing raw responses: the model version cannot be checked and the report says so", async () => {
    const { report } = await scenario({ followupVersion: null });
    assert.equal(report.model_changed, false);
    assert.match(report.limitations.join(" "), /run_2/);
});

test("a follow-up with a different query set or scoring version is reported, but no action is judged", async () => {
    for (const followup of [{ inputs_hash: "hash_2" }, { scoring_version: "v1" }]) {
        const { report } = await scenario({ followup });
        assert.equal(report.comparable, false, JSON.stringify(followup));
        assert.ok(report.actions.every((a) => a.outcome === "not_evaluable"), JSON.stringify(followup));
        assert.match(report.summary, /not comparable/i);
    }
});

test("composite and per-dimension deltas reuse the audit's longitudinal comparison", async () => {
    const { report } = await scenario();
    assert.equal(report.metric_deltas.by_dimension.mention_rate, 0.2);
    assert.equal(report.metric_deltas.by_query_type.category, 0.2);
});
