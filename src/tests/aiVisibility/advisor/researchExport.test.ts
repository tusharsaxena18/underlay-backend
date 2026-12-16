// The research export: one row per action and follow-up, anonymous by default, with a per-category summary.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveAdvisorConfig } from "../../../agents/aiVisibility/advisor/config";
import { parseExportArgs } from "../../../agents/aiVisibility/advisor/exportResearch";
import { createProgressReport, updateActionStatus, type TrackingDeps } from "../../../agents/aiVisibility/advisor/planTracking";
import { exportResearchData } from "../../../agents/aiVisibility/advisor/research";
import { buildResearchExport, RESEARCH_EXPORT_VERSION, toCsv, type ResearchPlanData } from "../../../agents/aiVisibility/advisor/tools/researchExport";
import type { ProgressReport, ResearchRow } from "../../../types/aiVisibilityAdvisor";
import { actionFor, followupOutput, followupRun, parsedFor, plannedStores, PLAN_ID, rawFor } from "./progressFixtures";

const NOW = "2026-12-21T00:00:00.000Z";

/** A plan with the price fix done (and published), a follow-up audit and its progress report. */
async function studied(o: { followupVersion?: string } = {}) {
    const stores = await plannedStores();
    const deps: TrackingDeps = { ...stores, config: resolveAdvisorConfig(), now: () => new Date(NOW) };
    const pricing = actionFor(stores.plan, "accuracy_diff.pricing_model").action_id;
    await updateActionStatus(PLAN_ID, pricing, { status: "done", published_url: "https://ledgerly.example.com/pricing" }, { ...deps, now: () => new Date("2026-12-05T00:00:00.000Z") });
    await deps.visibilityStore.saveRun(followupRun(followupOutput("run_2", "2026-12-20T00:00:00.000Z"), { run_timestamp: "2026-12-20T00:00:00.000Z" }));
    await deps.visibilityStore.saveParsedResults("run_2", parsedFor(["cat_01"]));
    await deps.visibilityStore.saveRawResponses("run_2", rawFor("run_2", o.followupVersion ?? "gemini-2.5-flash-lite-001"));
    const report = await createProgressReport(PLAN_ID, { followup_run_id: "run_2" }, deps);
    const plan = await stores.advisorStore.getPlan(PLAN_ID);
    assert.ok(plan);
    return { ...stores, deps, plan, report, pricing };
}

async function planData(o: { reports?: ProgressReport[]; startupId?: string; followupVersion?: string } = {}): Promise<ResearchPlanData> {
    const s = await studied(o);
    return {
        plan: s.plan,
        startupId: o.startupId ?? "ledgerly",
        events: await s.advisorStore.getActionEvents(PLAN_ID),
        reports: o.reports ?? [s.report],
        runTimestamps: { run_1: "2026-12-01T00:00:00.000Z", run_2: "2026-12-20T00:00:00.000Z" },
    };
}

const exportOf = (plans: ResearchPlanData[], anonymize = true) =>
    buildResearchExport({ plans, anonymize, groundedModels: ["gemini_grounded"], generatedAt: NOW });

const rowFor = (rows: ResearchRow[], actionId: string, followup: string | null = "run_2"): ResearchRow => {
    const row = rows.find((r) => r.action_id === actionId && r.followup_run_id === followup);
    assert.ok(row, `no row for ${actionId} / ${followup}`);
    return row;
};

test("one row per action and follow-up, carrying the before/after, outcome and timing of the work", async () => {
    const data = await planData();
    const out = exportOf([data]);
    assert.equal(out.export_version, RESEARCH_EXPORT_VERSION);
    assert.equal(out.generated_at, NOW);
    assert.equal(out.plans, 1);
    assert.equal(out.startups, 1);
    assert.equal(out.rows.length, data.plan.actions.length);

    const pricing = rowFor(out.rows, actionFor(data.plan, "accuracy_diff.pricing_model").action_id);
    assert.equal(pricing.category, "fix_facts");
    assert.equal(pricing.status, "done");
    assert.equal(pricing.completed_at, "2026-12-05T00:00:00.000Z");
    assert.equal(pricing.days_since_done, 15);
    assert.equal(pricing.days_between, 19);
    assert.deepEqual([pricing.before, pricing.after, pricing.improvement, pricing.outcome], [0, 1, 1, "improved"]);
    assert.equal(pricing.published, true);
    assert.equal(pricing.comparable, true);
    assert.equal(pricing.model_changed, false);
    assert.equal(pricing.grounded_measured, false);
    assert.equal(pricing.models_measured, "gemini");
    assert.equal(pricing.priority_rank, data.plan.actions.findIndex((a) => a.action_id === pricing.action_id) + 1);
});

test("improvement is signed so that positive always means better, whichever way the metric points", async () => {
    const data = await planData();
    const rival = rowFor(exportOf([data]).rows, actionFor(data.plan, "competitive_gap.QuickBooks.queries_they_win").action_id);
    assert.equal(rival.direction, "lower_is_better");
    assert.deepEqual([rival.before, rival.after, rival.improvement], [1, 0, 1]);
});

test("a plan without a follow-up still exports its actions, with the follow-up columns empty", async () => {
    const data = await planData({ reports: [] });
    const out = exportOf([data]);
    assert.equal(out.rows.length, data.plan.actions.length);
    const pricing = rowFor(out.rows, actionFor(data.plan, "accuracy_diff.pricing_model").action_id, null);
    assert.equal(pricing.status, "done");
    assert.equal(pricing.completed_at, "2026-12-05T00:00:00.000Z", "from the events, as no report holds it");
    assert.deepEqual([pricing.days_between, pricing.days_since_done, pricing.before, pricing.after, pricing.improvement, pricing.outcome, pricing.comparable, pricing.model_changed],
        [null, null, null, null, null, null, null, null]);
});

test("anonymous by default: startups become stable pseudonyms and nothing identifying is exported", async () => {
    const a = await planData();
    const b = { ...(await planData({ startupId: "acme" })), plan: { ...a.plan, plan_id: "plan_second", startup_name: "Acme Books" } };
    const out = exportOf([a, b]);
    assert.equal(out.anonymized, true);
    assert.deepEqual([...new Set(out.rows.map((r) => r.startup))], ["S001", "S002"], "numbered by startup id, so stable across exports");
    assert.ok(out.rows.filter((r) => r.plan_id === "plan_second").every((r) => r.startup === "S001"), "acme sorts before ledgerly");
    assert.ok(out.rows.every((r) => r.published_url === null));
    const text = JSON.stringify(out);
    for (const secret of ["Ledgerly", "ledgerly", "Acme", "acme"]) assert.ok(!text.includes(secret), `"${secret}" leaked into the anonymous export`);
});

test("a named export keeps startup ids and published URLs", async () => {
    const data = await planData();
    const out = exportOf([data], false);
    assert.equal(out.anonymized, false);
    const pricing = rowFor(out.rows, actionFor(data.plan, "accuracy_diff.pricing_model").action_id);
    assert.equal(pricing.startup, "ledgerly");
    assert.equal(pricing.published_url, "https://ledgerly.example.com/pricing");
});

test("the summary counts done actions with a follow-up per category and grounding, and sets aside model-changed pairs", async () => {
    const same = exportOf([await planData()]);
    const fixFacts = same.summary.find((s) => s.category === "fix_facts" && !s.grounded_measured);
    assert.ok(fixFacts);
    assert.equal(fixFacts.done_with_followup, 1);
    assert.equal(fixFacts.improved, 1);
    assert.equal(fixFacts.improved_share, 1);
    assert.equal(fixFacts.excluded_model_changed, 0);
    const rival = same.summary.find((s) => s.category === "competitive_content");
    assert.equal(rival?.done, 0);
    assert.equal(rival?.improved, 0, "an improvement on an action nobody did is not counted");
    assert.equal(rival?.improved_share, null);

    const changed = exportOf([await planData({ followupVersion: "gemini-3.0-flash-lite-001" })]);
    const fixFactsChanged = changed.summary.find((s) => s.category === "fix_facts");
    assert.equal(fixFactsChanged?.done_with_followup, 0);
    assert.equal(fixFactsChanged?.excluded_model_changed, 1);
    assert.match(changed.notes.join(" "), /model version changed/i);
    assert.match(same.notes.join(" "), /self-select/i);
});

test("CSV: one header, values escaped, spreadsheet formulas neutralised, numbers left alone", async () => {
    const data = await planData();
    const rows = exportOf([data]).rows;
    const tricky: ResearchRow = { ...rows[0]!, action_id: '=HYPERLINK("x")', verification_metric: 'a,"b"\nc', before: -0.25, after: null };
    const lines = toCsv([tricky]).trimEnd().split("\r\n");
    assert.equal(lines[0], Object.keys(rows[0]!).join(","));
    const csv = toCsv([tricky]);
    assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), "a leading = is prefixed so spreadsheets show text, not run a formula");
    assert.ok(csv.includes('"a,""b""\nc"'), "commas, quotes and newlines are quoted");
    assert.ok(csv.includes(",-0.25,,"), "a negative number is data, not a formula, and null is empty");
    assert.equal(toCsv([]), `${Object.keys(rows[0]!).join(",")}\r\n`, "an empty export still has its header");
});

test("exportResearchData reads the stores, filters by startup and skips failed plans", async () => {
    const s = await studied();
    const deps = s.deps;
    await s.advisorStore.savePlan({ ...s.plan, plan_id: "plan_failed", status: "failed", actions: [] });
    const all = await exportResearchData({}, deps);
    assert.equal(all.plans, 1);
    assert.equal(all.anonymized, true);
    const pricing = rowFor(all.rows, s.pricing);
    assert.equal(pricing.outcome, "improved");
    assert.equal(pricing.days_since_done, 15);

    assert.equal((await exportResearchData({ startupId: "ledgerly" }, deps)).plans, 1);
    const none = await exportResearchData({ startupId: "someone_else" }, deps);
    assert.deepEqual([none.plans, none.rows.length], [0, 0]);
    assert.equal((await exportResearchData({ anonymize: false }, deps)).rows[0]?.startup, "ledgerly");
});

test("CLI arguments: defaults, every flag, and unknown input refused", () => {
    assert.deepEqual(parseExportArgs([]), { format: "csv", anonymize: true });
    assert.deepEqual(parseExportArgs(["--startup", "ledgerly", "--format", "json", "--out", "out.json", "--named"]),
        { startupId: "ledgerly", format: "json", out: "out.json", anonymize: false });
    assert.throws(() => parseExportArgs(["--format", "xml"]), /format/);
    assert.throws(() => parseExportArgs(["--startup"]), /startup/);
    assert.throws(() => parseExportArgs(["--bogus"]), /--bogus/);
});
