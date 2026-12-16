import assert from "node:assert/strict";
import test from "node:test";
import { validateDraft } from "../../../agents/aiVisibility/advisor/tools/validateDraft";
import type { DraftRequest } from "../../../types/aiVisibilityAdvisor";
import { advisorConfig, INPUT_SNAPSHOT } from "./fixtures";

const FACTS = [
    { field: "product_description", value: "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers" },
    { field: "pricing_model", value: "Subscription, $19 per month" },
    { field: "current_stage", value: "Series A" },
    { field: "founding_year", value: "2022" },
];

const request = (overrides: Partial<DraftRequest> = {}): DraftRequest => ({
    action_id: "a_fix_facts_pricing_model",
    kind: "fact_sheet",
    startup_name: "Ledgerly",
    category: "bookkeeping software",
    icp: "freelancers and solo consultants",
    problem_statement: "tracking invoices and expenses without an accountant",
    facts: FACTS,
    questions: [],
    competitor: null,
    surface: null,
    problems: [],
    ...overrides,
});

const check = (content: string, req: DraftRequest = request(), facts_used = [{ field: "pricing_model", value: "Subscription, $19 per month" }]) =>
    validateDraft({ content, facts_used }, req, { competitors: INPUT_SNAPSHOT.competitors, config: advisorConfig() });

const CLEAN = "Ledgerly is an AI bookkeeping assistant for freelancers, founded in 2022. It costs $19 per month on a subscription and has raised a Series A round.";

test("a draft that states only profile facts passes", () => {
    assert.deepEqual(check(CLEAN), []);
});

test("numbers that are not in the profile are rejected", () => {
    const problems = check(`${CLEAN} Over 10,000 freelancers use it.`);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /10000/);
    assert.ok(check(CLEAN.replace("$19", "$29")).some((p) => /29/.test(p)), "a wrong price is a number not in the profile");
    assert.ok(check(CLEAN.replace("2022", "2019")).some((p) => /2019/.test(p)));
});

test("markdown list numbers are not treated as claims", () => {
    assert.deepEqual(check(`${CLEAN}\n\n1. Expense categorization\n2. Invoice reminders\n3) Built for freelancers`), []);
});

test("a funding stage other than the current one is rejected", () => {
    assert.ok(check(CLEAN.replace("Series A", "Series B")).some((p) => /stage/i.test(p)));
    assert.ok(check(`${CLEAN} It started as a pre-seed project.`).some((p) => /stage/i.test(p)));
});

test("unverifiable superlatives are rejected, unless they are part of a question being answered", () => {
    assert.ok(check(`${CLEAN} It is the best tool for freelancers.`).some((p) => /best/.test(p)));
    assert.ok(check(`${CLEAN} Rated #1 by users.`).some((p) => /#1/.test(p)));
    assert.ok(check(`${CLEAN} An industry-leading product.`).some((p) => /leading/.test(p)));

    const question = "What is the best bookkeeping software for freelancers?";
    const faq = request({ kind: "faq", questions: [question] });
    assert.deepEqual(check(`${question}\n${CLEAN}`, faq), [], "quoting the question itself is fine");
});

test("words that merely contain a banned phrase are fine", () => {
    assert.deepEqual(check(`${CLEAN} Clear reports are bestowed on every client, and it highlights misleading entries.`), []);
});

test("naming a competitor the draft is not about is rejected; the compared competitor is allowed", () => {
    assert.ok(check(`${CLEAN} Unlike Wave, it chases invoices.`).some((p) => /Wave/.test(p)));
    const comparison = request({ kind: "comparison_outline", competitor: "Wave" });
    assert.deepEqual(check(`Ledgerly vs Wave\n${CLEAN} Wave is a free accounting tool.`, comparison), []);
    assert.ok(check(`Ledgerly vs Wave\n${CLEAN} QuickBooks is bigger.`, comparison).some((p) => /QuickBooks/.test(p)));
});

test("facts the draft claims to use must come from the profile", () => {
    assert.ok(check(CLEAN, request(), [{ field: "customer_count", value: "10,000" }]).some((p) => /customer_count/.test(p)));
    assert.ok(check(CLEAN, request(), [{ field: "pricing_model", value: "$99 per year" }]).some((p) => /pricing_model/.test(p)));
    assert.deepEqual(check(CLEAN, request(), [{ field: "pricing_model", value: "$19 per month" }]), [], "a quoted part of a profile value is fine");
});

test("empty and oversized drafts are rejected", () => {
    assert.ok(check("Ledgerly.").some((p) => /short/.test(p)));
    const max = advisorConfig().drafts.max_chars;
    assert.ok(check(`${CLEAN} ${"Freelancers keep books. ".repeat(Math.ceil(max / 20))}`).some((p) => /long/.test(p)));
});
