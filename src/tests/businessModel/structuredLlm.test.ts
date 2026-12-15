// src\tests\businessModel\structuredLlm.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { invokeStructured, toGeminiSchema } from "../../agents/businessModel/tools/structuredLlm";
import {
    FieldMapperResponseSchema,
    MoatClassifierResponseSchema,
    NarrativeResponseSchema,
    VisionExtractionSchema,
} from "../../types/businessModel";

/** Collects JSON paths whose nullability Gemini's response_schema would reject. */
function geminiIncompatible(node: unknown, path = "$"): string[] {
    if (Array.isArray(node)) return node.flatMap((n, i) => geminiIncompatible(n, `${path}[${i}]`));
    if (typeof node !== "object" || node === null) return [];
    const obj = node as Record<string, unknown>;
    const problems: string[] = [];
    if (Array.isArray(obj.type)) problems.push(`${path}.type is a list`);
    if (Array.isArray(obj.anyOf) && obj.anyOf.some((s) => (s as { type?: unknown })?.type === "null")) problems.push(`${path}.anyOf has null`);
    for (const [k, v] of Object.entries(obj)) problems.push(...geminiIncompatible(v, `${path}.${k}`));
    return problems;
}

test("nullable list types become a single type plus nullable", () => {
    assert.deepEqual(toGeminiSchema({ type: ["number", "null"] }), { type: "number", nullable: true });
});

test("anyOf with a null branch collapses into the other branch", () => {
    assert.deepEqual(
        toGeminiSchema({ anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }], description: "d" }),
        { type: "string", enum: ["a"], description: "d", nullable: true },
    );
});

test("a property literally named 'type' is left alone", () => {
    const schema = { type: "object", properties: { type: { type: "string" } } };
    assert.deepEqual(toGeminiSchema(schema), schema);
});

for (const [name, schema] of Object.entries({
    VisionExtractionSchema,
    FieldMapperResponseSchema,
    MoatClassifierResponseSchema,
    NarrativeResponseSchema,
})) {
    test(`${name} converts to a Gemini-compatible response schema`, () => {
        assert.deepEqual(geminiIncompatible(toGeminiSchema(toJsonSchema(schema))), []);
    });
}

test("a failing primary model hands over to the fallback model", async () => {
    const primary = new FakeListChatModel({ responses: ["quota exhausted, not JSON"] });
    const fallback = new FakeListChatModel({ responses: [JSON.stringify({ moats: [], thin_wrapper_risk: "low" })] });
    const result = await invokeStructured([primary, fallback], MoatClassifierResponseSchema, "moat", "doc", { attempts: 1 });
    assert.deepEqual(result, { moats: [], thin_wrapper_risk: "low" });
});

test("output that fails the zod schema is rejected, not passed through", async () => {
    const model = new FakeListChatModel({ responses: [JSON.stringify({ moats: [{ type: "vibes" }], thin_wrapper_risk: "low" })] });
    await assert.rejects(invokeStructured(model, MoatClassifierResponseSchema, "moat", "doc", { attempts: 1 }));
});

test("each model gets its own timeout, so a slow primary still leaves time for the fallback", async () => {
    const ok = JSON.stringify({ moats: [], thin_wrapper_risk: "low" });
    const slowPrimary = new FakeListChatModel({ responses: [ok], sleep: 1_000 });
    const fallback = new FakeListChatModel({ responses: [JSON.stringify({ moats: [], thin_wrapper_risk: "medium" })], sleep: 150 });
    const result = await invokeStructured([slowPrimary, fallback], MoatClassifierResponseSchema, "moat", "doc", { attempts: 1, timeoutMs: 300 });
    assert.equal(result.thin_wrapper_risk, "medium");
});
