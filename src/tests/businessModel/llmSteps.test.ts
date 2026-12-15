// src\tests\businessModel\llmSteps.test.ts
// Post-processing of LLM responses: the parts of each LLM step that run in code.
import assert from "node:assert/strict";
import test from "node:test";
import { buildFieldMapperPrompt, toMappedFields } from "../../agents/businessModel/tools/fieldMapper";
import { toMoatResult } from "../../agents/businessModel/tools/moatClassifier";
import { toNarrative } from "../../agents/businessModel/tools/narrative";
import { NARRATIVE, STATED_MAPPER, baseInput } from "./fixtures/sampleDecks";

test("field mapper prefers a text/table read over a chart read of the same field", () => {
    const mapped = toMappedFields({
        ...STATED_MAPPER,
        fields: [
            { field: "cac", value: 1100, unit: "USD", slide: 4, read_from: "chart", evidence: "chart", low: 1000, high: 1200 },
            { field: "cac", value: 1200, unit: "USD", slide: 8, read_from: "text", evidence: "CAC $1,200", low: null, high: null },
        ],
    });
    assert.equal(mapped.fields.cac?.value, 1200);
    assert.equal(mapped.fields.cac?.readFrom, "text");
});

test("field mapper ignores low/high on non-chart reads", () => {
    const mapped = toMappedFields({
        ...STATED_MAPPER,
        fields: [{ field: "ltv", value: 7200, unit: "USD", slide: 8, read_from: "table", evidence: "LTV", low: 1, high: 2 }],
    });
    assert.equal(mapped.fields.ltv?.range, null);
});

test("field mapper prompt forbids derivation and includes the document", () => {
    const prompt = buildFieldMapperPrompt("DOC BODY", baseInput("x"));
    assert.match(prompt, /Never derive/);
    assert.match(prompt, /DOC BODY/);
});

test("moat result is extracted only when every moat is stated in the deck", () => {
    const stated = toMoatResult({ moats: [{ type: "brand", stated: true, slide: 3, evidence: "Known brand" }], thin_wrapper_risk: "low" });
    assert.equal(stated.provenance, "extracted");
    assert.equal(stated.confidence, 0.9);
    assert.equal(stated.source, "moat classifier (Slide 3)");

    const mixed = toMoatResult({
        moats: [
            { type: "brand", stated: true, slide: 3, evidence: "Known brand" },
            { type: "switching_costs", stated: false, slide: null, evidence: "Deep ERP integration" },
        ],
        thin_wrapper_risk: "medium",
    });
    assert.equal(mixed.provenance, "inferred");
    assert.equal(mixed.confidence, 0.6);
});

test("moat result drops duplicates, empty evidence and caps at three types", () => {
    const result = toMoatResult({
        moats: [
            { type: "brand", stated: true, slide: 1, evidence: "a" },
            { type: "brand", stated: true, slide: 2, evidence: "dup" },
            { type: "network_effects", stated: true, slide: 3, evidence: " " },
            { type: "switching_costs", stated: true, slide: 4, evidence: "b" },
            { type: "economies_of_scale", stated: true, slide: 5, evidence: "c" },
            { type: "proprietary_ip_data", stated: true, slide: 6, evidence: "d" },
        ],
        thin_wrapper_risk: "low",
    });
    assert.deepEqual(result.types, ["brand", "switching_costs", "economies_of_scale"]);
});

test("no supported moat means no provenance and zero confidence", () => {
    const result = toMoatResult({ moats: [], thin_wrapper_risk: "high" });
    assert.equal(result.provenance, null);
    assert.equal(result.confidence, 0);
    assert.equal(result.thinWrapperRisk, "high");
});

test("narrative drops LLM flags that duplicate rule-flag topics", () => {
    const { summary, extraFlags } = toNarrative(NARRATIVE, ["CAC Provenance"]);
    assert.ok(summary.length > 0);
    assert.deepEqual(extraFlags.map((f) => f.category), ["Customer Concentration"]);
});

test("narrative never flags code-owned topics, and keeps pricing flags unless pricing is already flagged", () => {
    const response = {
        summary: "s",
        extra_flags: [
            { severity: "HIGH" as const, category: "LTV Overstated", issue: "i", recommendation: "r" },
            { severity: "MEDIUM" as const, category: "Pricing Model Risk", issue: "Usage pricing is volatile.", recommendation: "r" },
            { severity: "LOW" as const, category: "Missing Customer Data", issue: "No logos named.", recommendation: "r" },
        ],
    };
    assert.deepEqual(toNarrative(response, []).extraFlags.map((f) => f.category), ["Pricing Model Risk", "Missing Customer Data"]);
    assert.deepEqual(toNarrative(response, ["Pricing Missing"]).extraFlags.map((f) => f.category), ["Missing Customer Data"]);
});
