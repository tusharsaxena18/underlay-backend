import assert from "node:assert/strict";
import test from "node:test";
import { diagnose } from "../../../agents/aiVisibility/advisor/tools/diagnose";
import { planActions, priorityScore, type PlanActionsInput } from "../../../agents/aiVisibility/advisor/tools/planActions";
import type { AdvisorAction, AdvisorInput, AdvisorPlan } from "../../../types/aiVisibilityAdvisor";
import type { AIVisibilityOutput } from "../../../types/schema";
import { advisorConfig, auditOutput, INPUT_SNAPSHOT, QUERIES } from "./fixtures";

const WRONG_PRICE: Partial<AIVisibilityOutput["findings"]> = {
    accuracy_diff: [
        { model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "Subscription, $19 per month", query_id: "dir_01", response_id: "r1", evidence_quote: "Ledgerly is free", method: "structured" },
    ],
};

function plan(output: AIVisibilityOutput, extra: Partial<Omit<PlanActionsInput, "diagnoses" | "output">> = {}) {
    const config = extra.config ?? advisorConfig();
    const diagnoses = diagnose({ output, parsed: [], queries: QUERIES, config });
    const context: AdvisorInput = extra.context ?? { run_id: output.run_id };
    return planActions({ diagnoses, output, inputSnapshot: INPUT_SNAPSHOT, queries: QUERIES, context, previousPlan: null, config, ...extra });
}
const find = (actions: AdvisorAction[], id: string) => actions.find((a) => a.action_id === id);

test("no diagnoses means no actions", () => {
    const result = plan(auditOutput());
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.schedule, { this_week: [], later: [] });
});

test("an incorrect fact becomes a fix action naming the true value, plus a structured-data action with a JSON-LD draft", () => {
    const { actions } = plan(auditOutput({ findings: WRONG_PRICE }));
    const fix = find(actions, "a_fix_facts_pricing_model");
    assert.ok(fix, `actions: ${actions.map((a) => a.action_id).join(", ")}`);
    assert.equal(fix.category, "fix_facts");
    assert.ok(fix.steps.some((s) => s.includes("Subscription, $19 per month")), "the step states the correct value");
    assert.deepEqual(fix.verification.query_ids, ["dir_01"]);
    assert.equal(fix.verification.metric, "accuracy_diff.pricing_model");
    assert.equal(fix.status, "todo");
    assert.equal(fix.measured, true);

    const structured = find(actions, "a_structured_data");
    assert.ok(structured?.draft, "JSON-LD draft attached");
    assert.equal(structured.draft.kind, "json_ld");
    assert.equal(structured.draft.generated_by, "deterministic");
    assert.equal(structured.draft.needs_review, true);
    assert.equal(structured.draft.validation.passed, true);
});

test("a stale fact becomes a refresh action ordered by the surfaces to update first, with a correction note", () => {
    const { actions } = plan(auditOutput({
        findings: {
            knowledge_cutoff_flags: [{ model: "gemini", field: "current_stage", stale_value: "Seed", current_value: "Series A", query_id: "dir_01", reason: "earlier_stage", surfaces_to_update_first: ["linkedin", "press"] }],
        },
    }));
    const refresh = find(actions, "a_refresh_stale_current_stage");
    assert.ok(refresh);
    assert.match(refresh.steps[0] ?? "", /linkedin/i, "the first surface to update comes first");
    assert.equal(refresh.draft?.kind, "correction_note");
    assert.match(refresh.draft?.content ?? "", /Series A/);
    assert.doesNotMatch(refresh.draft?.content ?? "", /undefined/);
});

test("listing advice adapts to profiles the founder already has", () => {
    const output = auditOutput({
        findings: { source_trace: [{ domain: "g2.com", competitor_citations: 5, startup_present: false, signals: [], how_to_get_listed: "Create or claim a vendor profile on G2 and collect customer reviews." }] },
    });
    const fresh = find(plan(output).actions, "a_get_listed_g2_com");
    assert.ok(fresh);
    assert.ok(fresh.steps.includes("Create or claim a vendor profile on G2 and collect customer reviews."));
    assert.equal(fresh.expected_impact, "high", "a domain citing competitors 5 times is high impact");

    const owned = find(plan(output, { context: { run_id: "run_1", surfaces_owned: { g2: "has_profile" } } }).actions, "a_get_listed_g2_com");
    assert.match(owned?.title ?? "", /^Update/);
});

test("excluded categories are left out", () => {
    const { actions } = plan(auditOutput({ findings: WRONG_PRICE }), { context: { run_id: "run_1", exclusions: ["structured_data"] } });
    assert.equal(find(actions, "a_structured_data"), undefined);
    assert.ok(find(actions, "a_fix_facts_pricing_model"));
});

test("priority score follows the documented formula", () => {
    const config = advisorConfig();
    // critical (3) x high (3) x reach (1 + 1/40 queries, one model) x measured (1) / effort S (1)
    const score = priorityScore({ severity: "critical", impact: "high", effort: "S", queryShare: 1 / 40, modelCount: 1, measured: true }, config);
    assert.equal(Number(score.toFixed(4)), Number((3 * 3 * (1 + 1 / 40)).toFixed(4)));
    const unmeasured = priorityScore({ severity: "critical", impact: "high", effort: "S", queryShare: 0, modelCount: 3, measured: false }, config);
    assert.equal(Number(unmeasured.toFixed(4)), Number((3 * 3 * (1 + 0.5) * 0.5).toFixed(4)));
});

test("actions are ranked by priority score, best first", () => {
    const { actions } = plan(auditOutput({
        discovery_mention_rate: 0.2,
        accuracy_score: 0.3,
        findings: {
            ...WRONG_PRICE,
            consistency_issues: [{ surface: "g2", field: "tagline", value: "Accounting for all", conflicts_with: "website", conflicting_value: "Bookkeeping for freelancers" }],
        },
    }));
    assert.ok(actions.length >= 3);
    for (let i = 1; i < actions.length; i += 1) {
        assert.ok((actions[i - 1] as AdvisorAction).priority_score >= (actions[i] as AdvisorAction).priority_score, "sorted by score");
    }
    assert.equal(new Set(actions.map((a) => a.action_id)).size, actions.length, "ids are unique");
});

test("a critically weak measurement pins the measurement action first and lists what is missing", () => {
    const thinInput = { ...INPUT_SNAPSHOT, ground_truth: { product_description: "AI bookkeeping assistant" } };
    const { public_surfaces: _surfaces, ...noSurfaces } = thinInput;
    const output = auditOutput({ ground_truth_completeness: 0.2, findings: WRONG_PRICE });
    const { actions } = plan(output, { inputSnapshot: noSurfaces });
    assert.equal(actions[0]?.category, "improve_measurement");
    assert.equal(actions[0]?.time_to_effect, "measurement_only");
    const steps = actions[0]?.steps.join(" ") ?? "";
    assert.match(steps, /pricing/i);
    assert.match(steps, /public surfaces/i);
});

test("time to effect depends on whether the measured models are search-grounded", () => {
    const output = auditOutput({ findings: WRONG_PRICE });
    assert.equal(find(plan(output).actions, "a_fix_facts_pricing_model")?.time_to_effect, "training_months");
    const grounded = plan(output, { config: advisorConfig({ grounded_models: ["gemini"] }) });
    assert.equal(find(grounded.actions, "a_fix_facts_pricing_model")?.time_to_effect, "retrieval_days_to_weeks");
});

test("the weekly capacity splits actions into this week and later, covering every open action once", () => {
    const output = auditOutput({
        discovery_mention_rate: 0.2,
        accuracy_score: 0.3,
        findings: {
            ...WRONG_PRICE,
            source_trace: [{ domain: "g2.com", competitor_citations: 5, startup_present: false, signals: [], how_to_get_listed: "x" }],
        },
    });
    const { actions, schedule } = plan(output, { context: { run_id: "run_1", capacity_hours_per_week: 2 } });
    const hours = advisorConfig().effort_hours;
    const thisWeekHours = schedule.this_week.reduce((sum, id) => sum + hours[(find(actions, id) as AdvisorAction).effort], 0);
    assert.ok(thisWeekHours <= 2, `this week holds ${thisWeekHours}h`);
    assert.ok(schedule.this_week.length >= 1);
    const open = actions.filter((a) => a.status === "todo").map((a) => a.action_id).sort();
    assert.deepEqual([...schedule.this_week, ...schedule.later].sort(), open);
});

test("a previous plan's statuses carry over; a done action whose problem persists is reopened with a note", () => {
    const output = auditOutput({
        findings: {
            ...WRONG_PRICE,
            source_trace: [{ domain: "g2.com", competitor_citations: 5, startup_present: false, signals: [], how_to_get_listed: "x" }],
        },
    });
    const first = plan(output);
    const previous = {
        plan_id: "plan_0",
        startup_name: "Ledgerly",
        actions: first.actions.map((a) => ({
            ...a,
            status: a.action_id === "a_get_listed_g2_com" ? "skipped" : a.action_id === "a_fix_facts_pricing_model" ? "done" : a.status,
        })),
    } as unknown as AdvisorPlan;

    const second = plan(output, { previousPlan: previous });
    assert.equal(find(second.actions, "a_get_listed_g2_com")?.status, "skipped");
    const reopened = find(second.actions, "a_fix_facts_pricing_model");
    assert.equal(reopened?.status, "todo");
    assert.match(reopened?.history_note ?? "", /still/i);
    assert.ok(!second.schedule.this_week.includes("a_get_listed_g2_com") && !second.schedule.later.includes("a_get_listed_g2_com"), "skipped actions are not scheduled");
});

test("the audit's own recommendations are linked to the matching action", () => {
    const { actions } = plan(auditOutput({
        findings: {
            ...WRONG_PRICE,
            model_recommendations: [{ model: "gemini", action: "Make pricing_model explicit", triggered_by: "accuracy_diff[gemini] accuracy=0.40", priority: "medium" }],
        },
    }));
    assert.equal(find(actions, "a_fix_facts_pricing_model")?.source_recommendation, "accuracy_diff[gemini] accuracy=0.40");
});

test("comparison actions are limited to the competitors that win the most answers, and the cut is reported", () => {
    const config = advisorConfig({ max_competitor_actions: 2 });
    const result = plan(auditOutput({
        findings: {
            competitive_gap: [
                { competitor: "QuickBooks", their_mention_rate: 0.9, our_mention_rate: 0.5, queries_they_win: ["cat_01", "cat_02", "prob_01"] },
                { competitor: "FreshBooks", their_mention_rate: 0.8, our_mention_rate: 0.5, queries_they_win: ["cat_01"] },
                { competitor: "Wave", their_mention_rate: 0.7, our_mention_rate: 0.5, queries_they_win: ["cat_01", "cat_02"] },
            ],
        },
    }), { config });
    const comparisons = result.actions.filter((a) => a.category === "competitive_content").map((a) => a.action_id).sort();
    assert.deepEqual(comparisons, ["a_competitive_content_quickbooks", "a_competitive_content_wave"]);
    assert.match(result.limitations.join(" "), /FreshBooks/);
});

test("the number of actions is capped", () => {
    const config = advisorConfig({ max_actions: 2 });
    const { actions } = plan(auditOutput({ discovery_mention_rate: 0.2, accuracy_score: 0.3, findings: WRONG_PRICE }), { config });
    assert.equal(actions.length, 2);
});

test("planning is deterministic", () => {
    const output = auditOutput({ discovery_mention_rate: 0.2, accuracy_score: 0.3, findings: WRONG_PRICE });
    assert.deepEqual(plan(output), plan(output));
});

// ==================== Real-company follow-up (Canva run, 2026-12-16) ====================

const LEXICAL_DESCRIPTION: Partial<AIVisibilityOutput["findings"]> = {
    accuracy_diff: [
        { model: "gemini", field: "product_description", verdict: "incorrect", claimed: "an online tool with thousands of templates", truth: "AI bookkeeping assistant", query_id: "dir_01", response_id: "r1", method: "lexical" },
        { model: "gemini", field: "key_differentiators", verdict: "partially_correct", claimed: "huge template library", truth: "automatic expense categorization", query_id: "dir_01", response_id: "r2", method: "lexical" },
    ],
};

test("facts flagged only by word overlap get no fix action and no structured-data action of their own", () => {
    const { actions } = plan(auditOutput({ findings: LEXICAL_DESCRIPTION }));
    assert.equal(actions.filter((a) => a.category === "fix_facts").length, 0, "a paraphrase is not a fact to correct");
    assert.equal(find(actions, "a_structured_data"), undefined);
});

test("a lexical finding next to a structured one: only the structured field is fixed, structured data still helps it", () => {
    const { actions } = plan(auditOutput({ findings: { accuracy_diff: [...(WRONG_PRICE.accuracy_diff ?? []), ...(LEXICAL_DESCRIPTION.accuracy_diff ?? [])] } }));
    assert.deepEqual(actions.filter((a) => a.category === "fix_facts").map((a) => a.action_id), ["a_fix_facts_pricing_model"]);
    assert.deepEqual(find(actions, "a_structured_data")?.diagnosis_ids, ["d_wrong_facts_pricing_model"]);
});

test("a refused fetch asks the founder to check crawler access; a real outage asks them to fix it", () => {
    const low = { discovery_mention_rate: 0.1, mention_rate_by_query_type: { category: 0.1, problem: 0.1, comparison: 0.2, direct: 0.3 } };
    const flag = (message: string): Partial<AIVisibilityOutput["findings"]> => ({ flag_details: [{ code: "run_error", severity: "warning", message: `consistency_audit: website could not be fetched (${message})` }] });

    const refused = find(plan(auditOutput({ ...low, findings: flag("HTTP 403") })).actions, "a_technical_access_website");
    assert.equal(refused?.title, "Check that AI crawlers can read your website");
    assert.match(refused?.steps.join(" ") ?? "", /robots\.txt/);

    const down = find(plan(auditOutput({ ...low, findings: flag("HTTP 503") })).actions, "a_technical_access_website");
    assert.equal(down?.title, "Make your website readable by crawlers");
});
