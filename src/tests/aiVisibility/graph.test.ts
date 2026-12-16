// src\tests\aiVisibility\graph.test.ts
// The whole audit graph, offline. Each ACCEPTANCE test maps to one criterion in the upgrade spec.
import assert from "node:assert/strict";
import test from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { createAuditDeps, createAuditGraph, resumeVisibilityAudit, runAIVisibilityAgent, runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import { InMemoryVisibilityStore } from "../../services/persistence/visibilityStore";
import { AIVisibilityOutputSchema } from "../../types/schema";
import type { EscalationOutput } from "../../agents/aiVisibility/tools/parsing/escalation";
import { alwaysDown, auditOptions, answerFor, fakeProvider, FULL_INPUT, noEscalation, silentLogger } from "./harness";

const metrics = (out: Awaited<ReturnType<typeof runVisibilityAudit>>) => out.findings.metrics;
const flagCodes = (out: Awaited<ReturnType<typeof runVisibilityAudit>>) => out.findings.flag_details.map((f) => f.code);

// ---------------------------------------------------------------- baseline behaviour

test("a full audit returns a schema-valid output with every founder-facing section and a trace that resolves", async () => {
    const options = auditOptions();
    const out = await runVisibilityAudit(FULL_INPUT, options);

    assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(out));
    assert.equal(out.agent_name, "ai_visibility");
    assert.equal(out.status, "success", `limitations: ${out.limitations.join(" | ")}; flags: ${out.findings.flags.join(" | ")}`);
    assert.ok(out.run_stats.queries_generated >= 40, `queries ${out.run_stats.queries_generated}`);
    assert.equal(out.run_stats.calls_succeeded, out.run_stats.queries_generated);

    const m = metrics(out);
    assert.ok((m.mention_rate_by_model.gemini ?? -1) > 0 && (m.mention_rate_by_model.gemini ?? 2) < 1);
    assert.equal(m.accuracy_score, 1, "every stated fact matches the ground truth");
    assert.deepEqual(m.dimensions_included, ["mention_rate", "position", "accuracy", "sentiment", "competitive_fairness"]);
    assert.equal(out.findings.competitive_gap.length, 3);
    assert.ok(out.findings.source_trace.some((s) => s.domain === "g2.com"));

    // raw_trace_id resolves to a stored log, and the raw answers and the run are stored under the same id.
    const trace = await options.store.getTrace(out.raw_trace_id);
    assert.ok(trace && trace.some((e) => e.kind === "query") && trace.some((e) => e.kind === "node"));
    assert.equal(options.store.raw.get(out.run_id)?.length, out.run_stats.queries_generated);
    assert.equal(options.store.runs.length, 1);
    const first = trace?.find((e) => e.kind === "query");
    assert.ok(first && "model_version" in first.detail && "requested_at" in first.detail && "cost_usd" in first.detail);
});

test("the legacy entry-point name still works and no tier appears in the output", async () => {
    const out = await runAIVisibilityAgent(FULL_INPUT, auditOptions());
    assert.equal(out.agent_name, "ai_visibility");
    assert.equal("tier" in out, false);
});

test("a deprecated tier input is accepted, ignored, and logged", async () => {
    const logger = silentLogger();
    const out = await runVisibilityAudit({ ...FULL_INPUT, tier: "3" }, auditOptions({ logger }));
    assert.equal(out.status, "success");
    assert.ok(logger.warnings.some((w) => w.includes("deprecated")), "a deprecation warning is logged");
});

test("invalid input fails cleanly, validly, and stores nothing", async () => {
    const options = auditOptions();
    const out = await runVisibilityAudit({ startup_name: "" }, options);
    assert.equal(out.status, "failed");
    assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(out));
    assert.match(out.limitations[0] ?? "", /invalid input/);
    assert.equal(options.store.runs.length, 0);
});

test("with no providers configured the run fails with a clear reason", async () => {
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [] }));
    assert.equal(out.status, "failed");
    assert.match(out.limitations.join(" "), /no AI providers/);
});

// ---------------------------------------------------------------- ACCEPTANCE 1: outdated pricing

test("ACCEPTANCE 1 (end to end): old pricing yields an 'outdated' verdict and a knowledge-cutoff flag with the evidence text", async () => {
    const input = { ...FULL_INPUT, ground_truth: { ...FULL_INPUT.ground_truth, pricing_model: "Subscription, $29 per month", field_last_updated: { pricing_model: "2026-03-01" } } };
    const provider = fakeProvider("gemini", { scenario: { price: "$19 per month" } });
    const out = await runVisibilityAudit(input, auditOptions({ providers: [provider], config: { providers: { gemini: { knowledge_cutoff: "2025-06-01" } } } }));

    const outdated = out.findings.accuracy_diff.filter((e) => e.field === "pricing_model" && e.verdict === "outdated");
    assert.ok(outdated.length > 0, "pricing is outdated");
    const flag = out.findings.knowledge_cutoff_flags.find((f) => f.field === "pricing_model");
    assert.ok(flag);
    assert.equal(flag?.model, "gemini");
    assert.match(flag?.evidence_quote ?? "", /\$19 per month/);
    assert.equal(flag?.current_value, "Subscription, $29 per month");
    assert.ok(out.findings.flags.some((f) => /outdated pricing_model/.test(f)));
});

// ---------------------------------------------------------------- ACCEPTANCE 4, 5 and migration test (a): providers

test("ACCEPTANCE 4: with one provider down the run is partial, the other metrics are filled, and coverage and confidence drop", async () => {
    const healthy = await runVisibilityAudit(FULL_INPUT, auditOptions());
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini"), fakeProvider("chatgpt", { fail: alwaysDown() })] }));

    assert.equal(out.status, "partial");
    assert.equal(out.confidence_breakdown.model_coverage, 0.5);
    assert.ok(out.confidence < healthy.confidence, `${out.confidence} < ${healthy.confidence}`);
    assert.ok(metrics(out).composite_visibility_score !== null);
    assert.ok((metrics(out).mention_rate_by_model.gemini ?? -1) >= 0);
    assert.equal(metrics(out).mention_rate_by_model.chatgpt, null);
    assert.ok(flagCodes(out).includes("provider_partial_failure"));
    assert.ok(out.run_stats.models_queried.includes("chatgpt"));
});

test("a provider branch that raises unexpectedly is contained: the graph completes as partial", async () => {
    const exploding = { id: "chatgpt", calls: [] as string[], call: async (): Promise<never> => { throw new TypeError("kaboom"); } };
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini"), exploding] }));
    assert.equal(out.status, "partial");
    assert.ok(metrics(out).composite_visibility_score !== null);
});

test("when every provider is down the run fails instead of reporting empty metrics", async () => {
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini", { fail: alwaysDown() })] }));
    assert.equal(out.status, "failed");
    assert.match(out.limitations.join(" "), /no model returned a usable answer/);
});

test("ACCEPTANCE 5: with Grok absent, the run completes on four models with no errors", async () => {
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ providerIds: ["gemini", "chatgpt", "claude", "perplexity"] }));
    assert.equal(out.status, "success", out.limitations.join(" | "));
    assert.deepEqual([...out.run_stats.models_queried].sort(), ["chatgpt", "claude", "gemini", "perplexity"]);
    assert.equal(metrics(out).mention_rate_by_model.grok, null);
    assert.ok(!flagCodes(out).includes("run_error"));
    assert.equal(out.confidence_breakdown.model_coverage, 1);
    assert.ok(out.limitations.some((l) => l.includes("grok")), "the unqueried model is reported as a limitation, not an error");
});

// ---------------------------------------------------------------- ACCEPTANCE 6: thin ground truth

test("ACCEPTANCE 6: thin ground truth lowers confidence on its own and leaves missing-field checks out; nothing crashes", async () => {
    const full = await runVisibilityAudit(FULL_INPUT, auditOptions());
    const thinInput = { ...FULL_INPUT, ground_truth: { product_description: FULL_INPUT.ground_truth.product_description, current_stage: "Series A" } };
    const thin = await runVisibilityAudit(thinInput, auditOptions());

    assert.equal(thin.confidence_breakdown.ground_truth_completeness, 0.4);
    assert.ok(thin.confidence < full.confidence, `${thin.confidence} < ${full.confidence}`);
    assert.ok(thin.findings.accuracy_diff.every((e) => e.field === "product_description" || e.field === "current_stage"), "no verdicts for fields with no ground truth");
    assert.ok(thin.limitations.some((l) => l.includes("pricing_model")));
    assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(thin));
});

test("ACCEPTANCE 6: with no ground truth at all, accuracy is not evaluable and is left out of the composite", async () => {
    const out = await runVisibilityAudit({ ...FULL_INPUT, ground_truth: {} }, auditOptions());
    assert.equal(metrics(out).accuracy_score, null);
    assert.ok(!metrics(out).dimensions_included.includes("accuracy"));
    assert.ok(metrics(out).composite_visibility_score !== null, "the remaining dimensions still score");
    assert.equal(out.confidence, 0, "completeness 0 means confidence 0");
    assert.equal(out.status, "partial");
    assert.deepEqual(out.findings.accuracy_diff, []);
});

// ---------------------------------------------------------------- ACCEPTANCE 7: ambiguous parse escalation

const hedged = (text: string, name = "Ledgerly"): string | null =>
    text.includes(name) && !["QuickBooks", "FreshBooks", "Wave"].some((c) => text.includes(c))
        ? `If you're referring to ${name}, there are several products with that name and I only know a little about one of them. ${name} is also used by other companies.`
        : null;

test("ACCEPTANCE 7: each ambiguous answer triggers exactly one re-read, then is resolved or undetermined, never guessed", async () => {
    let calls = 0;
    const requests: string[] = [];
    const escalate = async (request: { responseText: string }): Promise<EscalationOutput> => {
        requests.push(request.responseText);
        calls += 1;
        // Every other re-read stays ambiguous.
        return calls % 2 === 1 ? { ...noEscalation, about_subject: "ambiguous" } : noEscalation;
    };
    const provider = fakeProvider("gemini", { respond: (text) => hedged(text) ?? answerFor(text) });
    const options = auditOptions({ providers: [provider], escalate });
    const out = await runVisibilityAudit(FULL_INPUT, options);

    const directQueries = 6;
    assert.equal(calls, directQueries, "exactly one re-read per ambiguous answer");
    assert.equal(out.run_stats.escalations, directQueries);
    assert.equal(out.run_stats.undetermined_responses, directQueries / 2);

    const stored = options.store.parsed.get(out.run_id) ?? [];
    const ambiguous = stored.filter((p) => p.query_type === "direct");
    assert.equal(ambiguous.length, directQueries);
    for (const response of ambiguous) {
        assert.equal(response.escalations, 1);
        if (response.status === "undetermined") assert.equal(response.mentioned, null, "an unresolved answer is not guessed");
        else assert.equal(response.mentioned, false);
    }
    assert.ok(stored.every((p) => !(p.status === "parsed" && p.parse_confidence < 0.6)), "no low-confidence answer is left unresolved");
});

test("without a model to re-read ambiguous answers they are excluded rather than guessed", async () => {
    const provider = fakeProvider("gemini", { respond: (text) => hedged(text) ?? answerFor(text) });
    const options = auditOptions({ providers: [provider], escalate: null });
    const out = await runVisibilityAudit(FULL_INPUT, options);
    assert.equal(out.run_stats.escalations, 0);
    assert.equal(out.run_stats.undetermined_responses, 6);
});

// ---------------------------------------------------------------- ACCEPTANCE 8: cost cap

test("ACCEPTANCE 8 (end to end): a low cap stops dispatch, sets cost_cap_hit, and still returns the partial results", async () => {
    const out = await runVisibilityAudit(FULL_INPUT, auditOptions({ config: { budget: { max_calls: 15 } } }));
    assert.equal(out.run_stats.cost_cap_hit, true);
    assert.equal(out.status, "partial");
    assert.ok(out.run_stats.calls_succeeded <= 15, `succeeded ${out.run_stats.calls_succeeded}`);
    assert.ok(out.run_stats.calls_skipped_by_cap > 0);
    assert.ok(flagCodes(out).includes("cost_cap_hit"));
    assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(out));
});

// ---------------------------------------------------------------- ACCEPTANCE 9: name collision

test("ACCEPTANCE 9: a common-word startup name does not create false-positive mentions", async () => {
    const orbitInput = {
        startup_name: "Orbit", icp: "busy professionals", problem_statement: "scheduling meetings across time zones", category: "AI scheduling assistant",
        competitors: ["Calendly", "Motion"],
        ground_truth: { product_description: "AI scheduling assistant that finds meeting times across time zones", current_stage: "Series A", founding_year: 2021 },
    };
    const respond = (text: string): string => text.includes("Orbit")
        ? "Orbit is a very common name, so it is hard to say which one you mean; I would need more detail about the specific Orbit."
        : "Good scheduling tools include **Calendly** and **Motion**. A satellite stays in orbit around the earth, and promotional offers vary; the notional value of a plan differs by vendor.";
    const out = await runVisibilityAudit(orbitInput, auditOptions({ providers: [fakeProvider("gemini", { respond })] }));

    assert.equal(metrics(out).mention_rate_by_model.gemini, 0);
    assert.equal(metrics(out).mention_rate_by_query_type.category, 0);
    assert.equal(metrics(out).mention_rate_by_query_type.problem, 0);
    assert.ok(flagCodes(out).includes("zero_mentions"));
});

// ---------------------------------------------------------------- ACCEPTANCE 10: longitudinal and deterministic queries

test("ACCEPTANCE 10: two runs give correct deltas, and identical inputs give identical query sets", async () => {
    const store = new InMemoryVisibilityStore();
    const first = fakeProvider("gemini");
    const run1 = await runVisibilityAudit(FULL_INPUT, auditOptions({ store, providers: [first] }));
    assert.equal(run1.findings.deltas_vs_previous_run.baseline_run_id, null);

    const second = fakeProvider("gemini", { scenario: { mention: () => false } });
    const run2 = await runVisibilityAudit(FULL_INPUT, auditOptions({ store, providers: [second] }));

    const deltas = run2.findings.deltas_vs_previous_run;
    assert.equal(deltas.baseline_run_id, run1.run_id);
    const expected = (metrics(run2).mention_rate_by_model.gemini as number) - (metrics(run1).mention_rate_by_model.gemini as number);
    assert.ok(Math.abs((deltas.by_model.gemini as number) - expected) < 1e-6, "deltas are rounded to 6 decimals");
    assert.ok((deltas.by_model.gemini as number) < 0);
    assert.ok((deltas.composite as number) < 0);
    assert.ok(deltas.large_swings.some((s) => s.scope === "model" && s.name === "gemini"));

    // Same inputs => same queries, within a store (reused) and across fresh stores (seeded from the inputs).
    assert.deepEqual([...new Set(first.calls)].sort(), [...new Set(second.calls)].sort());
    const fresh = fakeProvider("gemini");
    await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fresh] }));
    assert.deepEqual([...new Set(first.calls)].sort(), [...new Set(fresh.calls)].sort());
});

test("a failed run is not stored in the longitudinal series, so it cannot become the next baseline", async () => {
    const store = new InMemoryVisibilityStore();
    await runVisibilityAudit(FULL_INPUT, auditOptions({ store, providers: [fakeProvider("gemini", { fail: alwaysDown() })] }));
    assert.equal(store.runs.length, 0);
    assert.equal(store.traces.size, 1, "the trace of the failed run is still kept");
});

// ---------------------------------------------------------------- ACCEPTANCE 11: schema; ACCEPTANCE 12: benchmark isolation

test("ACCEPTANCE 12: if competitive benchmarking fails, every earlier finding is still returned", async () => {
    const clean = await runVisibilityAudit(FULL_INPUT, auditOptions());
    const options = auditOptions({ overrides: { benchmarkCompetitors: () => { throw new Error("benchmark exploded"); } } });
    const out = await runVisibilityAudit(FULL_INPUT, options);

    assert.equal(out.status, "partial");
    assert.ok(metrics(out).composite_visibility_score !== null, "core scores survive");
    assert.deepEqual(metrics(out).mention_rate_by_model, metrics(clean).mention_rate_by_model);
    assert.equal(metrics(out).avg_position_score, metrics(clean).avg_position_score);
    assert.equal(metrics(out).accuracy_score, metrics(clean).accuracy_score);
    assert.ok(out.findings.flags.some((f) => f.includes("competitive_benchmark") && f.includes("benchmark exploded")));
    assert.equal(out.scoring_details.fairness_basis, "comparison_only", "fairness falls back to the comparison answers and says so");
    assert.deepEqual(out.findings.competitive_gap, []);
    assert.equal(options.store.runs.length, 1, "the partial run is still persisted");
});

// ---------------------------------------------------------------- migration test (c): resume

test("a crash in source_trace can be resumed from the checkpoint without repeating any model call", async () => {
    const checkpointer = new MemorySaver();
    const store = new InMemoryVisibilityStore();
    const provider = fakeProvider("gemini");
    let escalations = 0;
    const base = { store, providers: [provider], checkpointer, runId: "run_resume_1", escalate: async () => { escalations += 1; return noEscalation; } };

    const crashed = await runVisibilityAudit(FULL_INPUT, auditOptions({ ...base, overrides: { buildSourceTrace: async () => { throw new Error("simulated crash in source_trace"); } } }));
    assert.equal(crashed.status, "failed");
    assert.match(crashed.limitations.join(" "), /resumeVisibilityAudit\("run_resume_1"\)/);
    const callsBeforeResume = provider.calls.length;
    assert.ok(callsBeforeResume > 0);
    assert.equal(store.runs.length, 0);

    const resumed = await resumeVisibilityAudit("run_resume_1", auditOptions(base));
    assert.notEqual(resumed.status, "failed", resumed.limitations.join(" | "));
    assert.equal(resumed.run_id, "run_resume_1");
    assert.equal(provider.calls.length, callsBeforeResume, "no new model calls for queries that were already answered");
    assert.equal(escalations, 0);
    assert.equal(store.runs.length, 1);
    assert.equal(resumed.run_stats.calls_succeeded, callsBeforeResume);
});

test("resuming needs a checkpointer", async () => {
    await assert.rejects(resumeVisibilityAudit("run_x", auditOptions()), /needs a checkpointer/);
});

// ---------------------------------------------------------------- the graph itself

test("the compiled graph has the spec's nodes and renders as a diagram", () => {
    const mermaid = createAuditGraph(createAuditDeps(auditOptions())).getGraph().drawMermaid();
    for (const node of ["validate_input", "load_config", "generate_queries", "consistency_audit", "dispatch_provider", "parse_responses", "escalate_parse",
        "cross_reference", "knowledge_cutoff", "source_trace", "score_core", "competitive_benchmark", "rescore_fairness", "recommend", "build_output", "persist_longitudinal"]) {
        assert.ok(mermaid.includes(node), `missing node ${node}`);
    }
});
