// src\tests\aiVisibility\queries.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { applyParaphrases, rejectParaphrase } from "../../agents/aiVisibility/tools/paraphrase";
import { generateBattery, inputsHash, slug } from "../../agents/aiVisibility/tools/generateQueries";
import { COMPARISON_TEMPLATES, CATEGORY_TEMPLATES, DIRECT_TEMPLATES, PROBLEM_TEMPLATES } from "../../agents/aiVisibility/tools/queryTemplates";
import type { VisibilityQuery } from "../../types/aiVisibility";
import type { AIVisibilityInput } from "../../types/schema";
import { config } from "./helpers";

const input = (overrides: Partial<AIVisibilityInput> = {}): AIVisibilityInput => ({
    startup_name: "Ledgerly",
    icp: "freelancers and solo consultants",
    problem_statement: "tracking invoices and expenses without an accountant",
    category: "bookkeeping software",
    competitors: ["QuickBooks", "FreshBooks", "Wave"],
    ground_truth: {},
    ...overrides,
});

test("templates for neutral query types never contain the startup placeholder", () => {
    for (const template of [...CATEGORY_TEMPLATES, ...PROBLEM_TEMPLATES]) assert.ok(!template.text.includes("{startup}"), template.id);
    for (const template of [...DIRECT_TEMPLATES, ...COMPARISON_TEMPLATES]) assert.ok(template.text.includes("{startup}"), template.id);
    for (const template of COMPARISON_TEMPLATES) assert.ok(template.text.includes("{competitor}"), template.id);
});

test("the battery has 40-80 queries across the four types with every competitor covered", () => {
    const { queries } = generateBattery(input(), config());
    assert.ok(queries.length >= 40 && queries.length <= 80, `size ${queries.length}`);
    const count = (type: string) => queries.filter((q) => q.query_type === type).length;
    assert.equal(count("category"), 12);
    assert.equal(count("problem"), 12);
    assert.equal(count("direct"), 6);
    assert.equal(count("comparison"), 12);
    for (const competitor of ["QuickBooks", "FreshBooks", "Wave"]) {
        assert.equal(queries.filter((q) => q.target_competitor === competitor).length, 4);
    }
});

test("category and problem queries never contain the startup's name", () => {
    const { queries } = generateBattery(input(), config());
    for (const query of queries.filter((q) => q.query_type === "category" || q.query_type === "problem")) {
        assert.ok(!query.text.toLowerCase().includes("ledgerly"), query.text);
    }
    for (const query of queries.filter((q) => q.query_type === "direct" || q.query_type === "comparison")) {
        assert.ok(query.text.includes("Ledgerly"), query.text);
    }
});

test("direct queries always include the templates that elicit description, pricing, features and founding/stage", () => {
    const direct = generateBattery(input(), config({ battery: { direct: 4 } })).queries.filter((q) => q.query_type === "direct");
    assert.deepEqual(direct.map((q) => q.template_id).sort(), ["dir_02", "dir_05", "dir_06", "dir_08"]);
});

test("ACCEPTANCE 10 (queries): identical inputs and seed give an identical query set, a different seed gives a different one", () => {
    const a = generateBattery(input(), config({ seed: "run-2026-12" }));
    const b = generateBattery(input(), config({ seed: "run-2026-12" }));
    const c = generateBattery(input(), config({ seed: "run-2027-01" }));
    assert.deepEqual(a.queries, b.queries);
    assert.notDeepEqual(a.queries.map((q) => q.query_id), c.queries.map((q) => q.query_id));
});

test("without a configured seed, the seed is derived from the inputs, so identical inputs are identical across runs", () => {
    const a = generateBattery(input(), config());
    const b = generateBattery(input(), config());
    assert.equal(a.seed, inputsHash(input()));
    assert.deepEqual(a.queries, b.queries);
    assert.notEqual(inputsHash(input()), inputsHash(input({ category: "invoicing" })));
});

test("template ids are stored on every query so results can be compared across runs", () => {
    const { queries } = generateBattery(input(), config());
    assert.ok(queries.every((q) => /^(cat|prob|dir|cmp)_\d{2}$/.test(q.template_id)));
    assert.equal(new Set(queries.map((q) => q.query_id)).size, queries.length, "query ids are unique");
    assert.ok(queries.filter((q) => q.target_competitor).every((q) => q.query_id.endsWith(`__${slug(q.target_competitor!)}`)));
});

test("with no competitors the battery still reaches the 40-query minimum from neutral queries", () => {
    const { queries, limitations } = generateBattery(input({ competitors: [] }), config());
    assert.ok(queries.length >= 40, `size ${queries.length}`);
    assert.equal(queries.filter((q) => q.query_type === "comparison").length, 0);
    assert.deepEqual(limitations, []);
});

test("more than three competitors are capped at three", () => {
    const { queries } = generateBattery(input({ competitors: ["A1", "B2", "C3", "D4", "E5"] }), config());
    assert.deepEqual([...new Set(queries.map((q) => q.target_competitor).filter(Boolean))], ["A1", "B2", "C3"]);
});

test("a battery that would exceed the maximum is trimmed", () => {
    const { queries } = generateBattery(input(), config({ battery: { category: 20, problem: 20, comparison_per_competitor: 10, min_total: 40, max_total: 60 } }));
    assert.ok(queries.length <= 60, `size ${queries.length}`);
});

// ---- paraphrase ----

const named = (overrides: Partial<VisibilityQuery> = {}): VisibilityQuery => ({
    query_id: "q", template_id: "cmp_01", query_type: "comparison", text: "t", template_text: "How does Ledgerly compare to Wave?",
    target_competitor: "Wave", paraphrased: false, ...overrides,
});

test("a paraphrase must keep names on named queries and must not add the startup to neutral ones", () => {
    assert.equal(rejectParaphrase(named(), "Is Ledgerly better than Wave for freelancers?", "Ledgerly"), null);
    assert.equal(rejectParaphrase(named(), "Is Ledgerly any good compared to other tools?", "Ledgerly"), "dropped the competitor name");
    assert.equal(rejectParaphrase(named(), "Which of these two tools is better for freelancers?", "Ledgerly"), "dropped the startup name");
    const neutral = named({ query_type: "category", template_id: "cat_01", target_competitor: undefined as never });
    assert.equal(rejectParaphrase(neutral, "What is the best tool? Maybe Ledgerly?", "Ledgerly"), "added the startup name to a neutral query");
    assert.equal(rejectParaphrase(neutral, "x", "Ledgerly"), "length");
    assert.equal(rejectParaphrase(neutral, "line one\nline two is long enough", "Ledgerly"), "multi-line");
});

test("accepted paraphrases are applied; rejected ones and failed chunks keep the template wording", async () => {
    const queries = [
        named({ query_id: "a" }),
        named({ query_id: "b", query_type: "category", template_id: "cat_01", template_text: "What's the best bookkeeping tool?", target_competitor: undefined as never }),
    ];
    const outcome = await applyParaphrases(queries, "Ledgerly", async () => [
        { id: "a", text: "Is Ledgerly better than Wave for freelancers?" },
        { id: "b", text: "Is Ledgerly the best bookkeeping tool?" },
    ]);
    assert.equal(outcome.queries[0]?.text, "Is Ledgerly better than Wave for freelancers?");
    assert.equal(outcome.queries[0]?.paraphrased, true);
    assert.equal(outcome.queries[1]?.text, "t", "the neutral query kept its template text field untouched");
    assert.equal(outcome.queries[1]?.paraphrased, false);
    assert.equal(outcome.rejected, 1);

    const failed = await applyParaphrases(queries, "Ledgerly", async () => { throw new Error("LLM down"); });
    assert.equal(failed.failed_chunks, 1);
    assert.deepEqual(failed.queries, queries);
});
