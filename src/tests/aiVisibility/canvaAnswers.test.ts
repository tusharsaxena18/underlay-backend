// Free-text accuracy against REAL Gemini answers about a well-known company (Canva, recorded 2026-12-16). The first
// version of the check called 14 of 16 of these descriptions "incorrect": paraphrases, pricing and founding sentences
// and section labels were all compared word-by-word with the ground-truth description.
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import test from "node:test";
import { runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import { diffResponse } from "../../agents/aiVisibility/tools/accuracy";
import { parseResponse } from "../../agents/aiVisibility/tools/parsing/parseResponse";
import { normalizeGroundTruth } from "../../agents/aiVisibility/tools/validateStartupInput";
import type { QueryType } from "../../types/aiVisibility";
import { AIVisibilityOutputSchema, type AIVisibilityInput } from "../../types/schema";
import { auditOptions, fakeProvider, FULL_INPUT, noEscalation } from "./harness";
import { config, parseCtx, raw } from "./helpers";

interface Recorded {
    input: AIVisibilityInput;
    answers: { query_id: string; query_type: QueryType; response_text: string }[];
}
const data = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "canva", "canva_2026-12-16.json"), "utf-8")) as Recorded;
const groundTruth = normalizeGroundTruth(data.input);
const ctx = parseCtx({
    subject: "Canva",
    knownEntities: data.input.competitors,
    categoryTerms: ["design", "graphic"],
    groundTruth,
    category: data.input.category,
});

const freeTextDiffs = data.answers.flatMap((answer, i) => {
    const parsed = parseResponse(raw({ response_id: `r${i}`, query_id: answer.query_id, query_type: answer.query_type, response_text: answer.response_text }), ctx);
    if (parsed.mentioned !== true) return [];
    return diffResponse(parsed, { groundTruth, config: config() })
        .filter((d) => (d.field === "product_description" || d.field === "key_differentiators") && d.diff.verdict !== "not_stated")
        .map((d) => ({ ...d, query: answer.query_id }));
});

test("real answers: free-text claims are never judged incorrect by word overlap", () => {
    assert.ok(freeTextDiffs.length >= 5, `the fixture still yields free-text claims (${freeTextDiffs.length})`);
    const incorrect = freeTextDiffs.filter((d) => d.diff.verdict === "incorrect");
    assert.deepEqual(incorrect.map((d) => `${d.query}: ${d.diff.claimed}`), []);
});

test("real answers: no pricing, founding or label sentence is compared as the product description", () => {
    const descriptions = freeTextDiffs.filter((d) => d.field === "product_description").map((d) => d.diff.claimed ?? "");
    assert.ok(descriptions.length > 0);
    for (const text of descriptions) {
        assert.doesNotMatch(text, /\b(founded|pricing|price|\$\d|subscription)/i, text);
        assert.doesNotMatch(text, /^Canva\s*:/, text);
    }
});

test("a whole audit reports a low-overlap description as unverified: in the output, out of the score, no inaccuracy flag", async () => {
    // In-category (so the name-collision guard accepts it as the startup) but sharing almost no words with the ground truth.
    const options = auditOptions({
        providers: [fakeProvider("gemini", { respond: (text) => (text.includes("Ledgerly")
            ? "Ledgerly is a popular bookkeeping app with a vibrant community of users."
            : "Popular options include QuickBooks and FreshBooks.") })],
        // The low overlap triggers the LLM re-read; a real one confirms the answer is about Ledgerly and returns the claim.
        escalate: async () => ({
            ...noEscalation,
            about_subject: "yes",
            framing: "neutral_listing",
            claims: { ...noEscalation.claims, product_description: { value: "a popular bookkeeping app", quote: "Ledgerly is a popular bookkeeping app with a vibrant community of users." } },
        }),
    });
    const output = AIVisibilityOutputSchema.parse(await runVisibilityAudit(FULL_INPUT, options));
    const descriptions = output.findings.accuracy_diff.filter((e) => e.field === "product_description");
    assert.ok(descriptions.length > 0, "the description was compared");
    assert.ok(descriptions.every((e) => e.verdict === "unverified"), descriptions.map((e) => e.verdict).join(", "));
    assert.ok(!output.findings.flag_details.some((f) => f.code === "inaccurate_claims" && /product_description/.test(f.message)));
    assert.equal(output.findings.metrics.accuracy_score, null, "no verifiable claim, so accuracy is not evaluable rather than 0");
});
