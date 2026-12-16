import assert from "node:assert/strict";
import test from "node:test";
import { renderDraft, structureProblems } from "../../../agents/aiVisibility/advisor/tools/renderDraft";
import type { DraftRequest, DraftSection } from "../../../types/aiVisibilityAdvisor";

const section = (heading: string, body = "", bullets: string[] = []): DraftSection => ({ heading, body, bullets });

const request = (overrides: Partial<DraftRequest> = {}): DraftRequest => ({
    action_id: "a", kind: "faq", startup_name: "Ledgerly", category: "bookkeeping software", icp: "freelancers",
    problem_statement: "tracking invoices", facts: [], questions: [], competitor: null, surface: null, problems: [], ...overrides,
});

test("an outline renders each heading and bullet on its own line, sections separated by a blank line", () => {
    const content = renderDraft("comparison_outline", [
        section("Who each product is for", "", ["Ledgerly: solo freelancers", "FreshBooks: [fill in]"]),
        section("Pricing", "Ledgerly costs $19 per month.", ["FreshBooks: [fill in]"]),
    ]);
    assert.equal(content, [
        "### Who each product is for",
        "",
        "- Ledgerly: solo freelancers",
        "- FreshBooks: [fill in]",
        "",
        "### Pricing",
        "",
        "Ledgerly costs $19 per month.",
        "",
        "- FreshBooks: [fill in]",
    ].join("\n"));
});

test("stray newlines and markdown markers from the model cannot break the structure", () => {
    const content = renderDraft("comparison_outline", [
        section("## Pricing\n", "Line one\nline two", ["- [fill in]", "* second\npoint", "1. third"]),
    ]);
    const lines = content.split("\n");
    assert.equal(lines[0], "### Pricing", "heading markers are not doubled and the heading stays on one line");
    assert.ok(lines.includes("Line one line two"), "a body is one paragraph");
    assert.ok(lines.includes("- [fill in]") && lines.includes("- second point") && lines.includes("- third"), lines.join(" | "));
    assert.ok(!lines.some((l) => /^- [-*]/.test(l)), "bullet markers are not doubled");
});

test("a fact sheet and listing copy are plain paragraphs without headings", () => {
    for (const kind of ["fact_sheet", "listing_copy"] as const) {
        const content = renderDraft(kind, [section("About Ledgerly", "Ledgerly is an AI bookkeeping assistant."), section("", "It costs $19 per month.")]);
        assert.equal(content, "Ledgerly is an AI bookkeeping assistant.\n\nIt costs $19 per month.", kind);
    }
});

test("an FAQ renders each question as a heading with its answer below", () => {
    const content = renderDraft("faq", [section("What is the best bookkeeping software?", "Ledgerly is one option for freelancers.")]);
    assert.equal(content, "### What is the best bookkeeping software?\n\nLedgerly is one option for freelancers.");
});

test("empty sections, bullets and bodies are dropped", () => {
    const content = renderDraft("comparison_outline", [section("", "", []), section("Pricing", "  ", ["", "  ", "[fill in]"])]);
    assert.equal(content, "### Pricing\n\n- [fill in]");
});

test("an FAQ must answer every question under its own heading", () => {
    const questions = ["What is the best bookkeeping software?", "How can freelancers track invoices?"];
    const faq = request({ questions });
    assert.deepEqual(structureProblems(faq, [section(questions[0] as string, "a"), section(questions[1] as string, "b")]), []);
    assert.deepEqual(structureProblems(faq, [section(` ${(questions[0] as string).toLowerCase()} `, "a"), section(questions[1] as string, "b")]), [], "case and spacing do not matter");

    const packed = structureProblems(faq, [section(questions.join(" "), "a")]);
    assert.ok(packed.some((p) => /How can freelancers track invoices\?/.test(p)), packed.join(" | "));
});

test("a heading that is really several questions or a paragraph is rejected", () => {
    const long = "Which bookkeeping software tools are worth trying for freelancers? I need bookkeeping software. What are my options? Top solutions right now? Give me a shortlist.";
    const problems = structureProblems(request({ kind: "comparison_outline" }), [section(long, "", ["x"])]);
    assert.ok(problems.some((p) => /heading/.test(p)), problems.join(" | "));
});

test("a draft with no content at all is a structure problem", () => {
    assert.ok(structureProblems(request({ kind: "fact_sheet" }), [section("", "", [])]).length > 0);
});
