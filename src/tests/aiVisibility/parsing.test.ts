// src\tests\aiVisibility\parsing.test.ts
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import test from "node:test";
import { getAdapter } from "../../agents/aiVisibility/tools/parsing/adapters";
import { extractClaims } from "../../agents/aiVisibility/tools/parsing/claims";
import { applyEscalation, buildEscalationPrompt, type EscalationOutput } from "../../agents/aiVisibility/tools/parsing/escalation";
import { classifyFraming } from "../../agents/aiVisibility/tools/parsing/framing";
import { detectMentions, nameVariants } from "../../agents/aiVisibility/tools/parsing/mentions";
import { needsEscalation, parseResponse } from "../../agents/aiVisibility/tools/parsing/parseResponse";
import { computePosition } from "../../agents/aiVisibility/tools/parsing/position";
import { config, parseCtx, raw } from "./helpers";

const mention = (text: string, subject = "Notion", extra: Partial<Parameters<typeof detectMentions>[1]> = {}) =>
    detectMentions(text, { subject, aliases: [], knownEntities: ["Coda", "Evernote"], categoryTerms: ["notes", "wiki"], windowChars: 120, ...extra });

// ---- mention detection and the name-collision guard ----

test("a name inside a longer word is not a mention (Notion vs notional)", () => {
    const result = mention("The notional amount of the contract was large, and promotional offers applied.");
    assert.equal(result.occurrences.length, 0);
    assert.equal(result.confidence >= 0.85, true);
});

test("a lower-case common noun is not the product when the name is capitalised", () => {
    const result = mention("The satellite remains in orbit around the earth.", "Orbit");
    assert.equal(result.occurrences.length, 0);
    assert.equal(result.weak_matches, 1);
});

test("a capitalised name with product context is a corroborated mention", () => {
    const result = mention("Popular note-taking apps include Notion, Coda and Evernote.");
    assert.equal(result.occurrences.length, 1);
    assert.equal(result.occurrences[0]?.corroborated, true);
    assert.equal(result.ambiguous, false);
});

test("a bare capitalised name with no identifying context is ambiguous, not a mention", () => {
    const result = mention("Orbit began the long journey toward the ridge at dawn.", "Orbit", { knownEntities: [], categoryTerms: [] });
    assert.equal(result.ambiguous, true);
    assert.equal(result.confidence < 0.6, true);
});

test("bold or quoted names and list items count as context", () => {
    assert.equal(mention("1. **Notion**: great for wikis").occurrences[0]?.corroborated, true);
    assert.equal(mention("- Notion").occurrences[0]?.corroborated, true);
});

test("a denial of knowledge is not a mention", () => {
    const result = mention("I'm not familiar with Notion as a company, and I don't have information about it.");
    assert.equal(result.denied, true);
});

test("TLD suffixes produce an extra variant, and multi-word names tolerate hyphens", () => {
    assert.deepEqual(nameVariants("Reclaim.ai", []), ["Reclaim.ai", "Reclaim"]);
    assert.equal(mention("We use Deep Work daily", "Deep Work").occurrences.length, 1);
    assert.equal(mention("We use Deep-Work daily", "Deep Work").occurrences.length, 1);
});

// ---- position ----

test("position is 1/rank inside a list", () => {
    const text = "Top tools:\n1. QuickBooks\n2. FreshBooks\n3. Ledgerly\n";
    assert.deepEqual(computePosition(text, text.indexOf("Ledgerly")), { score: 1 / 3, basis: "list_rank" });
});

test("position in prose is 1 minus the relative offset", () => {
    const text = `${"x".repeat(50)} Ledgerly ${"y".repeat(40)}`;
    const result = computePosition(text, 51);
    assert.equal(result.basis, "prose_offset");
    assert.ok(Math.abs(result.score - (1 - 51 / text.length)) < 1e-12);
});

test("separate lists rank independently", () => {
    const text = "Free:\n- A\n- B\n\nPaid:\n- C\n- Ledgerly\n";
    assert.equal(computePosition(text, text.indexOf("Ledgerly")).score, 1 / 2);
});

// ---- framing ----

test("framing labels follow the language around the mention", () => {
    assert.equal(classifyFraming("It is our top pick for freelancers.").framing, "recommended");
    assert.equal(classifyFraming("It works, however it lacks integrations.").framing, "caveated");
    assert.equal(classifyFraming("Avoid it; users report poor reliability.").framing, "negative");
    assert.equal(classifyFraming("It is a bookkeeping tool.").framing, "neutral_listing");
});

// ---- claims ----

const DIRECT = `Ledgerly is an AI bookkeeping assistant for freelancers. It was founded in 2022 and has raised a Series A round.
Pricing is a subscription at $19 per month.
Key features:
- Automatic expense categorization
- Automated invoice reminders
`;

test("claims are extracted from a direct answer, each with an exact quote", () => {
    const names = nameVariants("Ledgerly", []);
    const occurrences = [{ index: 0, length: 8, text: "Ledgerly", corroborated: true }];
    const claims = extractClaims(DIRECT, occurrences, "direct", names);
    assert.equal(claims.founding_year?.value, 2022);
    assert.equal(claims.current_stage?.value, "series a");
    assert.equal(claims.pricing_model?.value.model_type, "subscription");
    assert.deepEqual(claims.pricing_model?.value.prices, [{ amount: 19, period: "month" }]);
    assert.match(claims.product_description?.value ?? "", /AI bookkeeping assistant/);
    assert.deepEqual(claims.key_differentiators?.value, ["Automatic expense categorization", "Automated invoice reminders"]);
    for (const claim of Object.values(claims)) assert.ok(DIRECT.includes(claim.quote), `quote not in text: ${claim.quote}`);
});

test("in a comparison, facts about the competitor are not attributed to the startup", () => {
    const text = "Ledgerly is a bookkeeping tool for freelancers.\n\nQuickBooks was founded in 1983 and costs $30 per month.";
    const names = nameVariants("Ledgerly", []);
    const claims = extractClaims(text, [{ index: 0, length: 8, text: "Ledgerly", corroborated: true }], "comparison", names);
    assert.equal(claims.founding_year, undefined);
    assert.equal(claims.pricing_model, undefined);
});

// ---- adapters ----

test("the Gemini adapter drops opaque grounding redirects and keeps real citations", () => {
    const result = getAdapter("gemini").normalize({
        response_text: "Ledger​ly helps.",
        citations: ["https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "https://www.g2.com/products/ledgerly"],
    });
    assert.equal(result.text, "Ledgerly helps.");
    assert.deepEqual(result.citations, [{ url: "https://www.g2.com/products/ledgerly", domain: "g2.com" }]);
    assert.equal(result.notes.length, 1);
});

test("the generic adapter keeps link labels and turns inline links into citations", () => {
    const result = getAdapter("some-new-model").normalize({
        response_text: "Try [Ledgerly](https://ledgerly.example/home) or see https://news.example.org/review.",
        citations: [],
    });
    assert.match(result.text, /Try Ledgerly or see/);
    assert.deepEqual(result.citations.map((c) => c.domain), ["ledgerly.example", "news.example.org"]);
});

// ---- parseResponse ----

test("a confident non-mention is parsed without escalation", () => {
    const result = parseResponse(raw({ response_text: "The best bookkeeping tools for freelancers are QuickBooks, FreshBooks and Wave, each with strong invoicing." }), parseCtx());
    assert.equal(result.mentioned, false);
    assert.equal(result.framing, null);
    assert.equal(needsEscalation(result, config().parse.escalation_threshold), false);
});

test("a list mention gets a rank-based position and a framing label", () => {
    const text = "Top bookkeeping software:\n1. QuickBooks\n2. FreshBooks\n3. **Ledgerly**: a highly recommended option for solo freelancers.\n";
    const result = parseResponse(raw({ response_text: text }), parseCtx());
    assert.equal(result.mentioned, true);
    assert.equal(result.position_basis, "list_rank");
    assert.equal(result.position_score, 1 / 3);
    assert.equal(result.framing, "recommended");
});

test("an ambiguous name is held for escalation and never counted as a mention", () => {
    const result = parseResponse(
        raw({ response_text: "Orbit began the long journey toward the ridge at dawn, and nobody spoke until noon." }),
        parseCtx({ subject: "Orbit", knownEntities: [], categoryTerms: [] }),
    );
    assert.equal(result.mentioned, null);
    assert.equal(needsEscalation(result, config().parse.escalation_threshold), true);
});

test("an empty or failed response is undetermined", () => {
    assert.equal(parseResponse(raw({ status: "error" }), parseCtx()).status, "undetermined");
    assert.equal(parseResponse(raw({ response_text: "   " }), parseCtx()).status, "undetermined");
});

test("a description that shares nothing with the ground truth is flagged misattributed at low confidence", () => {
    const text = "Ledgerly is a gaming peripherals company that sells mechanical keyboards to esports players worldwide.";
    const result = parseResponse(raw({ query_type: "direct", response_text: text }), parseCtx());
    assert.equal(result.framing, "misattributed");
    assert.equal(needsEscalation(result, config().parse.escalation_threshold), true);
});

test("competitor subjects skip claim extraction and escalation-driven checks", () => {
    const result = parseResponse(
        raw({ query_type: "direct", response_text: "QuickBooks is an accounting product founded in 1983 and priced at $30 per month." }),
        parseCtx({ subject: "QuickBooks", isStartup: false }),
    );
    assert.deepEqual(result.claims, {});
});

// ---- escalation ----

const AMBIGUOUS = () => parseResponse(
    raw({ response_text: "Orbit began the long journey toward the ridge at dawn, and nobody spoke until noon." }),
    parseCtx({ subject: "Orbit", knownEntities: [], categoryTerms: [] }),
);
const EMPTY_CLAIMS: EscalationOutput["claims"] = { founding_year: null, current_stage: null, pricing: null, product_description: null, key_differentiators: null };
const text = "Orbit began the long journey toward the ridge at dawn, and nobody spoke until noon.";
const ctx = parseCtx({ subject: "Orbit", knownEntities: [], categoryTerms: [] });

test("escalation: 'no' resolves to a confident non-mention and counts as the one allowed re-read", () => {
    const result = applyEscalation(AMBIGUOUS(), raw({ response_text: text }), { about_subject: "no", framing: "not_applicable", claims: EMPTY_CLAIMS }, ctx, config());
    assert.equal(result.mentioned, false);
    assert.equal(result.status, "escalated_resolved");
    assert.equal(result.escalations, 1);
    assert.equal(needsEscalation(result, config().parse.escalation_threshold), false);
});

test("escalation: 'ambiguous' becomes undetermined, never a guess", () => {
    const result = applyEscalation(AMBIGUOUS(), raw({ response_text: text }), { about_subject: "ambiguous", framing: "not_applicable", claims: EMPTY_CLAIMS }, ctx, config());
    assert.equal(result.mentioned, null);
    assert.equal(result.status, "undetermined");
    assert.equal(result.parse_confidence, 0);
});

test("escalation: 'yes' keeps only claims whose quote really is in the response", () => {
    const body = "Orbit is a scheduling tool. It was founded in 2021.";
    const first = parseResponse(raw({ query_type: "direct", response_text: body }), parseCtx({ subject: "Orbit", knownEntities: [], categoryTerms: [] }));
    const result = applyEscalation(
        { ...first, escalations: 0 },
        raw({ query_type: "direct", response_text: body }),
        {
            about_subject: "yes",
            framing: "neutral_listing",
            claims: { ...EMPTY_CLAIMS, founding_year: { value: 1999, quote: "founded in 1999" }, product_description: { value: "scheduling tool", quote: "Orbit is a scheduling tool." } },
        },
        parseCtx({ subject: "Orbit" }),
        config(),
    );
    assert.equal(result.mentioned, true);
    assert.equal(result.claims.founding_year?.value, 2021, "the rule-extracted year wins and the invented quote is dropped");
    assert.ok(result.notes.some((n) => n.includes("quote is not in the response")) || result.claims.founding_year?.quote.includes("2021"));
    assert.equal(result.parse_confidence, config().parse.escalated_confidence);
});

test("the escalation prompt demands exact quotes and forbids outside knowledge", () => {
    const prompt = buildEscalationPrompt({ subject: "Orbit", responseText: "x", category: "scheduling", productDescription: "AI scheduling" });
    assert.match(prompt, /EXACTLY/);
    assert.match(prompt, /do not use outside knowledge/);
    assert.match(prompt, /AI scheduling/);
});

// ---- real recorded Gemini responses ----

const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "baseline", `${name}.json`), "utf-8")) as {
    input: { startup_name: string; competitors: string[]; category: string };
    queries: { query_id: string; query_type: string }[];
    raw: { results: { response_id: string; query_id: string; provider: string; status: "success"; response_text: string; captured_at: string }[] };
};

const TYPE: Record<string, "category" | "problem" | "comparison" | "direct"> = {
    category_discovery: "category", problem_solution: "problem", competitive: "comparison", direct: "direct",
};

for (const name of ["full", "collision"]) {
    test(`recorded real answers (${name}): neutral queries never produce a false-positive mention`, () => {
        const data = fixture(name);
        const ctx2 = parseCtx({ subject: data.input.startup_name, knownEntities: data.input.competitors });
        for (const row of data.raw.results) {
            const type = TYPE[data.queries.find((q) => q.query_id === row.query_id)!.query_type]!;
            if (type !== "category" && type !== "problem") continue;
            const result = parseResponse(raw({ ...row, query_type: type, citations: [] }), ctx2);
            assert.equal(result.mentioned, false, `${row.query_id} should not mention ${data.input.startup_name}`);
        }
    });

    test(`recorded real answers (${name}): answers that invent or confuse the product are held for re-read, not scored`, () => {
        const data = fixture(name);
        const ctx2 = parseCtx({ subject: data.input.startup_name, knownEntities: data.input.competitors });
        const direct = data.raw.results.filter((r) => r.query_id.startsWith("q_direct"));
        assert.ok(direct.length > 0);
        for (const row of direct) {
            const result = parseResponse(raw({ ...row, query_type: "direct", citations: [] }), ctx2);
            assert.equal(needsEscalation(result, config().parse.escalation_threshold), true, `${row.query_id} should need a re-read`);
        }
    });
}

// ---- Gemini-style numbered headings (found by reading the recorded real answers) ----

const HEADINGS = `Here are the leading bookkeeping tools:

### 1. The Industry Standard: QuickBooks
QuickBooks is the most widely used accounting software.
*   **Best for:** growing businesses.

### 2. The Simple Option: FreshBooks
FreshBooks keeps invoicing easy.

### 3. The New Contender: Ledgerly
Ledgerly is an AI bookkeeping tool for freelancers, highly recommended for solo work.
*   **Best for:** solo freelancers.
`;

test("numbered headings with prose between them rank by their number, not as separate lists", () => {
    assert.equal(computePosition(HEADINGS, HEADINGS.indexOf("Ledgerly")).score, 1 / 3);
    assert.equal(computePosition(HEADINGS, HEADINGS.indexOf("FreshBooks")).score, 1 / 2);
    assert.equal(computePosition(HEADINGS, HEADINGS.indexOf("QuickBooks")).score, 1);
});

test("a mention in a heading takes the text under that heading as its context for framing", () => {
    const result = parseResponse(raw({ response_text: HEADINGS }), parseCtx());
    assert.equal(result.mentioned, true);
    assert.equal(result.position_score, 1 / 3);
    assert.equal(result.framing, "recommended", "the recommendation sits in the paragraph under the heading");
});

test("a heading's section stops at the next heading, so another entry's wording does not leak in", () => {
    const text = "### 1. Ledgerly\nA simple bookkeeping tool.\n\n### 2. Wave\nAvoid Wave: poor support and unreliable syncing.\n";
    const result = parseResponse(raw({ response_text: text }), parseCtx());
    assert.equal(result.framing, "neutral_listing");
});

// ---- description extraction: only sentences that describe the product (real Canva answers, 2026-12-16) ----

const occurrencesOf = (text: string, name: string) =>
    [...text.matchAll(new RegExp(name, "g"))].map((m) => ({ index: m.index ?? 0, length: name.length, text: name, corroborated: true }));

test("pricing, founding and funding sentences and 'Name:' labels are never taken as the product description", () => {
    const text = [
        "Canva offers a tiered pricing structure that ranges from a free version to paid subscriptions for individuals and teams.",
        "Canva was founded in 2013 by Melanie Perkins, Cliff Obrecht, and Cameron Adams.",
        "Canva has raised funding at a high valuation.",
        'Canva: The "All-in-One" Content Machine',
        "Canva is a graphic design platform that helps non-designers create visual content.",
    ].join("\n");
    const claims = extractClaims(text, occurrencesOf(text, "Canva"), "direct", nameVariants("Canva", []));
    assert.equal(claims.product_description?.value, "Canva is a graphic design platform that helps non-designers create visual content.");
    assert.equal(claims.founding_year?.value, 2013, "the founding sentence still feeds its own field");
});

test("when every sentence about the product is pricing or history, no description is claimed", () => {
    const text = "Canva offers a free plan and a Pro plan at $15 per month. Canva was founded in 2013.";
    const claims = extractClaims(text, occurrencesOf(text, "Canva"), "direct", nameVariants("Canva", []));
    assert.equal(claims.product_description, undefined);
});
