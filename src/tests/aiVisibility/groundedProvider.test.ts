// The optional grounded Gemini provider: Google Search answers, measured next to the ungrounded model. Offline: the
// chat model is a stand-in, so these tests spend no quota and do not depend on free-tier grounding being available.
import assert from "node:assert/strict";
import test from "node:test";
import { runVisibilityAdvisor } from "../../agents/aiVisibility/advisor/advisorAgent";
import { DEFAULT_ADVISOR_CONFIG } from "../../agents/aiVisibility/advisor/config";
import { runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import { resolveConfig } from "../../agents/aiVisibility/config";
import { createAuditDeps } from "../../agents/aiVisibility/graph/deps";
import { createGeminiProviderClient, GROUNDED_PROVIDER_ID, groundedCitationsOf, type GeminiChat } from "../../agents/aiVisibility/providers/gemini";
import { getAdapter } from "../../agents/aiVisibility/tools/parsing/adapters";
import { InMemoryAdvisorStore } from "../../services/persistence/advisorStore";
import { auditOptions, fakeProvider, FULL_INPUT } from "./harness";

const REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC123";

const grounding = (chunks: { uri?: string; title?: string }[]) => ({ groundingMetadata: { groundingChunks: chunks.map((web) => ({ web })) } });

/** A stand-in chat model that records how it was called. */
function fakeChat(metadata: Record<string, unknown>) {
    const log: { boundTools: unknown[] | null; inputs: string[] } = { boundTools: null, inputs: [] };
    const answer = async (input: string) => {
        log.inputs.push(input);
        return { content: "Ledgerly and QuickBooks are options.", response_metadata: { ...metadata, model_version: "gemini-test-002" }, usage_metadata: { input_tokens: 10, output_tokens: 20 } };
    };
    const chat: GeminiChat = {
        invoke: answer,
        bindTools(tools) {
            log.boundTools = tools;
            return { invoke: answer };
        },
    };
    return { chat, log };
}

test("grounding citations: redirect URLs are replaced by the source domain Gemini names in the chunk title", () => {
    const metadata = grounding([
        { uri: REDIRECT, title: "g2.com" },
        { uri: "https://www.capterra.com/p/ledgerly", title: "Capterra" },
        { uri: REDIRECT, title: "Ledgerly pricing and reviews" },
        { uri: REDIRECT, title: "G2.com" },
        { title: "no uri" },
    ]);
    assert.deepEqual(groundedCitationsOf(metadata), ["https://g2.com/", "https://www.capterra.com/p/ledgerly"],
        "a title that is not a domain says nothing about the source, so that citation is dropped; duplicates collapse");
    assert.deepEqual(groundedCitationsOf(undefined), []);
});

test("the grounded client binds Google Search, reports its own id and resolves citations", async () => {
    const { chat, log } = fakeChat(grounding([{ uri: REDIRECT, title: "g2.com" }]));
    const client = createGeminiProviderClient("gemini-test", { grounded: true, model: chat });
    assert.equal(client.id, GROUNDED_PROVIDER_ID);
    assert.equal(GROUNDED_PROVIDER_ID, "gemini_grounded");

    const result = await client.call("best bookkeeping software for freelancers?", { timeoutMs: 1_000 });
    assert.deepEqual(log.boundTools, [{ googleSearch: {} }]);
    assert.deepEqual(log.inputs, ["best bookkeeping software for freelancers?"]);
    assert.deepEqual(result.citations, ["https://g2.com/"]);
    assert.equal(result.model, "gemini-test");
    assert.equal(result.model_version, "gemini-test-002");
    assert.equal(result.text, "Ledgerly and QuickBooks are options.");
});

test("the ungrounded client is unchanged: no tools bound, id 'gemini'", async () => {
    const { chat, log } = fakeChat({});
    const client = createGeminiProviderClient("gemini-test", { model: chat });
    assert.equal(client.id, "gemini");
    await client.call("q", { timeoutMs: 1_000 });
    assert.equal(log.boundTools, null);
});

test("the grounded provider is off by default and switched on only by AI_VISIBILITY_GROUNDED=true", () => {
    const saved = { key: process.env.GEMINI_KEY_1, flag: process.env.AI_VISIBILITY_GROUNDED };
    process.env.GEMINI_KEY_1 = "test-key-not-real";
    try {
        delete process.env.AI_VISIBILITY_GROUNDED;
        assert.deepEqual(createAuditDeps({ serp: null }).providers.map((p) => p.id), ["gemini"]);
        process.env.AI_VISIBILITY_GROUNDED = "yes";
        assert.deepEqual(createAuditDeps({ serp: null }).providers.map((p) => p.id), ["gemini"], "only the exact value 'true' turns it on");
        process.env.AI_VISIBILITY_GROUNDED = "true";
        assert.deepEqual(createAuditDeps({ serp: null }).providers.map((p) => p.id), ["gemini", "gemini_grounded"]);
    } finally {
        for (const [key, value] of [["GEMINI_KEY_1", saved.key], ["AI_VISIBILITY_GROUNDED", saved.flag]] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test("the grounded provider has its own conservative limits and reuses Gemini's answer parsing", () => {
    const providers = resolveConfig().providers;
    const grounded = providers.gemini_grounded;
    assert.ok(grounded, "a default config entry, so calls are not refused as unconfigured");
    assert.equal(grounded.concurrency, 1);
    assert.ok(grounded.requests_per_minute < (providers.gemini?.requests_per_minute ?? 0), "grounded quota is tighter than plain generation");
    assert.equal(getAdapter("gemini_grounded"), getAdapter("gemini"));
    assert.ok(DEFAULT_ADVISOR_CONFIG.grounded_models.includes("gemini_grounded"), "the advisor treats it as a live-search model");
});

test("an audit measuring both providers reports them separately, and the advisor re-checks in weeks, not months", async () => {
    const options = auditOptions({ providers: [fakeProvider("gemini"), fakeProvider("gemini_grounded")] });
    const output = await runVisibilityAudit(FULL_INPUT, options);
    assert.notEqual(output.status, "failed");
    assert.deepEqual([...output.run_stats.models_queried].sort(), ["gemini", "gemini_grounded"]);
    assert.equal(typeof output.findings.metrics.mention_rate_by_model.gemini_grounded, "number");
    assert.equal(typeof output.findings.metrics.mention_rate_by_model.gemini, "number");

    const plan = await runVisibilityAdvisor({ run_id: output.run_id }, { visibilityStore: options.store, advisorStore: new InMemoryAdvisorStore(), draft: null, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    assert.equal(plan.next_check.after_days, DEFAULT_ADVISOR_CONFIG.recheck_days.grounded);
    assert.ok(!plan.not_measured.some((n) => n.model === "gemini_grounded"), "a measured provider is never listed as unmeasured");
});
