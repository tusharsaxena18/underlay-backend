import assert from "node:assert/strict";
import test from "node:test";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { buildDraftPrompt, createDrafter, draftActions, type DraftActionsInput } from "../../../agents/aiVisibility/advisor/tools/drafts";
import { diagnose } from "../../../agents/aiVisibility/advisor/tools/diagnose";
import { planActions } from "../../../agents/aiVisibility/advisor/tools/planActions";
import type { AdvisorConfig } from "../../../agents/aiVisibility/advisor/config";
import type { AdvisorAction, DraftFn, DraftRequest, DraftResponse, DraftSection } from "../../../types/aiVisibilityAdvisor";
import { parsed } from "../helpers";
import { advisorConfig, auditOutput, INPUT_SNAPSHOT, QUERIES } from "./fixtures";

/** An audit with one problem for each kind of LLM draft: wrong price, missed discovery, a winning competitor, a citing source. */
function plannedActions(config: AdvisorConfig = advisorConfig()): AdvisorAction[] {
    const output = auditOutput({
        discovery_mention_rate: 0.2,
        accuracy_score: 0.4,
        findings: {
            accuracy_diff: [{ model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "Subscription, $19 per month", query_id: "dir_01", response_id: "r1", method: "structured" }],
            competitive_gap: [{ competitor: "QuickBooks", their_mention_rate: 0.9, our_mention_rate: 0.2, queries_they_win: ["cat_01"] }],
            source_trace: [{ domain: "g2.com", competitor_citations: 5, startup_present: false, signals: [], how_to_get_listed: "Create or claim a vendor profile on G2." }],
        },
    });
    const rows = [parsed({ response_id: "p1", query_id: "cat_01", query_type: "category", mentioned: false })];
    const diagnoses = diagnose({ output, parsed: rows, queries: QUERIES, config });
    return planActions({ diagnoses, output, inputSnapshot: INPUT_SNAPSHOT, queries: QUERIES, context: { run_id: "run_1" }, previousPlan: null, config }).actions;
}

/** Writes only from the facts it is given, one section per question, so its drafts always pass validation. */
function honestDraft(request: DraftRequest): DraftResponse {
    const facts = request.facts.map((f) => `${f.field.replace(/_/g, " ")}: ${f.value}.`).join(" ");
    const heading = request.competitor ? `${request.startup_name} vs ${request.competitor}` : "Overview";
    const answers = request.questions.map((q) => ({ heading: q, body: `${request.startup_name} is a ${request.category} option for ${request.icp}.`, bullets: [] }));
    return { sections: [{ heading, body: facts, bullets: [] }, ...answers], facts_used: request.facts.slice(0, 2) };
}

/** The honest draft with one extra sentence appended to its first section. */
function withExtra(request: DraftRequest, sentence: string): DraftResponse {
    const honest = honestDraft(request);
    const [first, ...rest] = honest.sections;
    return { ...honest, sections: [{ ...(first as DraftSection), body: `${first?.body ?? ""} ${sentence}` }, ...rest] };
}

function recordingDrafter(respond: (request: DraftRequest, call: number) => DraftResponse | Promise<DraftResponse> = honestDraft) {
    const requests: DraftRequest[] = [];
    const draft: DraftFn = async (request) => {
        requests.push(request);
        return respond(request, requests.length);
    };
    return { draft, requests };
}

const run = (draft: DraftFn, overrides: Partial<DraftActionsInput> = {}) => {
    const config = overrides.config ?? advisorConfig();
    return draftActions({ actions: plannedActions(config), inputSnapshot: INPUT_SNAPSHOT, queries: QUERIES, draft, config, ...overrides });
};
const byId = (actions: AdvisorAction[], id: string) => actions.find((a) => a.action_id === id);

test("each eligible action gets the right kind of LLM draft, built only from profile facts", async () => {
    const { draft, requests } = recordingDrafter();
    const result = await run(draft);

    assert.equal(byId(result.actions, "a_fix_facts_pricing_model")?.draft?.kind, "fact_sheet");
    assert.equal(byId(result.actions, "a_create_content_discovery")?.draft?.kind, "faq");
    assert.equal(byId(result.actions, "a_competitive_content_quickbooks")?.draft?.kind, "comparison_outline");
    assert.equal(byId(result.actions, "a_get_listed_g2_com")?.draft?.kind, "listing_copy");
    for (const action of result.actions.filter((a) => a.draft?.generated_by === "llm")) {
        assert.equal(action.draft?.needs_review, true);
        assert.equal(action.draft?.validation.passed, true);
    }

    const structured = byId(result.actions, "a_structured_data");
    assert.equal(structured?.draft?.generated_by, "deterministic", "deterministic drafts are kept, not redrafted");
    assert.ok(!requests.some((r) => r.action_id === "a_structured_data"));

    const allowed = new Set(["product_description", "key_differentiators", "pricing_model", "current_stage", "founding_year", "website"]);
    for (const r of requests) assert.ok(r.facts.every((f) => allowed.has(f.field)), `only ground-truth facts are sent: ${r.facts.map((f) => f.field).join(", ")}`);

    const faq = requests.find((r) => r.kind === "faq");
    assert.deepEqual(faq?.questions, ["What is the best bookkeeping software for freelancers?"], "the FAQ answers the questions where the startup was missing");
    assert.equal(requests.find((r) => r.kind === "comparison_outline")?.competitor, "QuickBooks");
    assert.equal(requests.find((r) => r.kind === "listing_copy")?.surface, "g2.com");
    assert.equal(result.calls, requests.length);
    assert.deepEqual(result.errors, []);
});

test("only one fact sheet is drafted per plan, however many facts are wrong", async () => {
    const { draft, requests } = recordingDrafter();
    const config = advisorConfig();
    const actions = plannedActions(config);
    const extra: AdvisorAction = { ...(byId(actions, "a_fix_facts_pricing_model") as AdvisorAction), action_id: "a_fix_facts_founding_year" };
    await draftActions({ actions: [...actions, extra], inputSnapshot: INPUT_SNAPSHOT, queries: QUERIES, draft, config });
    assert.equal(requests.filter((r) => r.kind === "fact_sheet").length, 1);
});

test("drafts stop at the per-plan budget, highest-ranked actions first, and the cut is reported", async () => {
    const { draft, requests } = recordingDrafter();
    const config = advisorConfig({ drafts: { max_llm_drafts: 2 } });
    const actions = plannedActions(config);
    const result = await run(draft, { config });
    const eligibleInOrder = actions.filter((a) => ["a_fix_facts_pricing_model", "a_create_content_discovery", "a_competitive_content_quickbooks", "a_get_listed_g2_com"].includes(a.action_id)).map((a) => a.action_id);
    assert.deepEqual(requests.map((r) => r.action_id), eligibleInOrder.slice(0, 2));
    assert.match(result.limitations.join(" "), /2 more/);
});

test("a draft that fails the fact check is regenerated once with the problems listed", async () => {
    const { draft, requests } = recordingDrafter((request, call) =>
        call === 1 ? withExtra(request, "Trusted by 10,000 freelancers.") : honestDraft(request));
    const config = advisorConfig({ drafts: { max_llm_drafts: 1 } });
    const result = await run(draft, { config });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]?.problems, []);
    assert.ok(requests[1]?.problems.some((p) => /10000/.test(p)), "the retry is told what was wrong");
    const drafted = result.actions.find((a) => a.draft?.generated_by === "llm");
    assert.ok(drafted, "the corrected draft is kept");
    assert.doesNotMatch(drafted.draft?.content ?? "", /10,000/);
});

test("a draft that fails twice is dropped, the action stays, and the reason is reported", async () => {
    const { draft, requests } = recordingDrafter((request) => withExtra(request, "The best tool, rated #1."));
    const config = advisorConfig({ drafts: { max_llm_drafts: 1 } });
    const before = plannedActions(config);
    const result = await run(draft, { config });
    assert.equal(requests.length, 2);
    const target = requests[0]?.action_id ?? "";
    assert.equal(byId(result.actions, target)?.draft, undefined);
    assert.deepEqual(byId(result.actions, target)?.steps, byId(before, target)?.steps);
    assert.match(result.limitations.join(" "), new RegExp(`${target}.*best`));
    assert.deepEqual(result.errors, [], "a rejected draft is a limitation, not an error");
});

test("a model error loses only that draft and is reported as an error", async () => {
    const { draft } = recordingDrafter((request) => {
        if (request.kind === "faq") throw new Error("quota exhausted");
        return honestDraft(request);
    });
    const result = await run(draft);
    assert.equal(byId(result.actions, "a_create_content_discovery")?.draft, undefined);
    assert.equal(byId(result.actions, "a_fix_facts_pricing_model")?.draft?.kind, "fact_sheet");
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]?.message ?? "", /quota exhausted/);
});

test("no more drafts are in flight than the configured concurrency, and output order does not depend on timing", async () => {
    let inFlight = 0;
    let peak = 0;
    const draft: DraftFn = async (request) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, request.kind === "fact_sheet" ? 30 : 5));
        inFlight -= 1;
        return honestDraft(request);
    };
    const config = advisorConfig({ drafts: { concurrency: 2 } });
    const result = await run(draft, { config });
    assert.ok(peak <= 2, `peak ${peak}`);
    assert.deepEqual(result.actions.map((a) => a.action_id), plannedActions(config).map((a) => a.action_id));
});

test("actions not marked todo are not drafted", async () => {
    const { draft, requests } = recordingDrafter();
    const config = advisorConfig();
    const actions = plannedActions(config).map((a) => ({ ...a, status: "skipped" as const }));
    await draftActions({ actions, inputSnapshot: INPUT_SNAPSHOT, queries: QUERIES, draft, config });
    assert.equal(requests.length, 0);
});

test("the prompt carries the facts, the questions, the rules and any problems from the last attempt", () => {
    const prompt = buildDraftPrompt({
        action_id: "a_create_content_discovery",
        kind: "faq",
        startup_name: "Ledgerly",
        category: "bookkeeping software",
        icp: "freelancers",
        problem_statement: "tracking invoices",
        facts: [{ field: "pricing_model", value: "Subscription, $19 per month" }],
        questions: ["What is the best bookkeeping software for freelancers?"],
        competitor: null,
        surface: null,
        problems: ["states numbers not in your profile: 10000"],
    });
    assert.match(prompt, /Subscription, \$19 per month/);
    assert.match(prompt, /What is the best bookkeeping software for freelancers\?/);
    assert.match(prompt, /only the facts/i);
    assert.match(prompt, /10000/);
});

test("createDrafter returns the model's structured draft through the shared LLM helper", async () => {
    const sections = [{ heading: "", body: "Ledgerly costs $19 per month.", bullets: [] }];
    const model = new FakeListChatModel({ responses: [JSON.stringify({ sections, facts_used: [{ field: "pricing_model", value: "$19 per month" }] })] });
    const drafter = createDrafter(model);
    const out = await drafter({ action_id: "a", kind: "fact_sheet", startup_name: "Ledgerly", category: "c", icp: "i", problem_statement: "p", facts: [], questions: [], competitor: null, surface: null, problems: [] });
    assert.deepEqual(out.sections, sections);
    assert.deepEqual(out.facts_used, [{ field: "pricing_model", value: "$19 per month" }]);
});

test("stored drafts are rendered markdown: one heading or bullet per line, never run together", async () => {
    const { draft } = recordingDrafter();
    const result = await run(draft);
    const outline = byId(result.actions, "a_competitive_content_quickbooks")?.draft?.content ?? "";
    assert.match(outline, /^### Ledgerly vs QuickBooks$/m);
    assert.ok(outline.split("\n").every((line) => (line.match(/#{2,}/g) ?? []).length <= 1), outline);
    const faq = byId(result.actions, "a_create_content_discovery")?.draft?.content ?? "";
    assert.match(faq, /^### What is the best bookkeeping software for freelancers\?$/m, "each FAQ question is its own heading");
});

test("a draft that packs the FAQ questions into one heading is regenerated with the structure problem listed", async () => {
    const { draft, requests } = recordingDrafter((request, call) => {
        if (request.kind !== "faq" || call > 1 && request.problems.length > 0) return honestDraft(request);
        return { sections: [{ heading: `${request.questions.join(" ")} Also: how do I start?`, body: "Ledgerly helps freelancers.", bullets: [] }], facts_used: [] };
    });
    const config = advisorConfig();
    const result = await run(draft, { config });
    const faqCalls = requests.filter((r) => r.kind === "faq");
    assert.equal(faqCalls.length, 2);
    assert.ok(faqCalls[1]?.problems.some((p) => /heading/i.test(p)), faqCalls[1]?.problems.join(" | "));
    assert.ok(byId(result.actions, "a_create_content_discovery")?.draft, "the regenerated FAQ is kept");
});
