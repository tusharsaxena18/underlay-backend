// src\tests\aiVisibility\realAnswers.test.ts
// The whole audit graph over REAL Gemini answers recorded before the rewrite (fixtures/baseline). The recorded answers
// were given to the old query battery, so the replay provider picks a recorded answer of the right kind for each new
// query. This keeps real formatting, real hallucinations and real name collisions in every offline run.
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import test from "node:test";
import { runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import type { EscalationOutput } from "../../agents/aiVisibility/tools/parsing/escalation";
import type { ProviderClient } from "../../agents/aiVisibility/providers/types";
import { AIVisibilityOutputSchema } from "../../types/schema";
import { auditOptions } from "./harness";

interface Recorded {
    input: { startup_name: string; competitors: string[]; ground_truth: Record<string, unknown> } & Record<string, unknown>;
    queries: { query_id: string; query_type: string }[];
    raw: { results: { query_id: string; response_text: string }[] };
}

const load = (name: string): Recorded => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "baseline", `${name}.json`), "utf-8")) as Recorded;

function replayProvider(data: Recorded): ProviderClient & { calls: string[] } {
    const kind = (queryId: string) => data.queries.find((q) => q.query_id === queryId)?.query_type;
    const answers = data.raw.results.map((r) => ({ kind: kind(r.query_id), id: r.query_id, text: r.response_text }));
    const discovery = answers.filter((a) => a.kind === "category_discovery" || a.kind === "problem_solution");
    const direct = answers.filter((a) => a.kind === "direct");
    const hash = (text: string): number => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
    const calls: string[] = [];

    return {
        id: "gemini",
        calls,
        async call(text) {
            calls.push(text);
            const competitor = data.input.competitors.find((c) => text.includes(c));
            let pool = discovery;
            if (text.includes(data.input.startup_name)) {
                pool = competitor
                    ? answers.filter((a) => a.kind === "competitive" && a.id.includes(competitor.toLowerCase().replace(/[^a-z0-9]+/g, "_")))
                    : direct;
            }
            const pick = pool[hash(text) % pool.length];
            if (!pick) throw new Error("no recorded answer to replay");
            return { text: pick.text, citations: [], model: "gemini-recorded", model_version: "gemini-recorded", latency_ms: 1, input_tokens: 10, output_tokens: 10 };
        },
    };
}

// A re-read model that does what a careful reader would for an invented description: it cannot tell if the answer is about
// the startup, so it says so. The audit must then exclude those answers rather than guess.
const cautiousReader = async (): Promise<EscalationOutput> => ({
    about_subject: "ambiguous", framing: "not_applicable",
    claims: { founding_year: null, current_stage: null, pricing: null, product_description: null, key_differentiators: null },
});

for (const name of ["full", "collision"]) {
    test(`real recorded answers (${name}): the full audit runs end to end without false-positive mentions`, async () => {
        const data = load(name);
        const provider = replayProvider(data);
        const input = { ...data.input, public_surfaces: undefined };
        const out = await runVisibilityAudit(input, auditOptions({ providers: [provider], escalate: cautiousReader }));

        assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(out));
        assert.notEqual(out.status, "failed", out.limitations.join(" | "));
        assert.equal(out.run_stats.calls_succeeded, out.run_stats.queries_generated);

        // The startups are fictional (or, for Orbit, a different product), so unprompted discovery must find nothing.
        assert.equal(out.findings.metrics.mention_rate_by_query_type.category, 0);
        assert.equal(out.findings.metrics.mention_rate_by_query_type.problem, 0);
        assert.ok(out.findings.flag_details.some((f) => f.code === "zero_mentions"));

        // Real discovery answers do list the real competitors, with positions in (0, 1].
        const withMentions = out.findings.competitive_gap.filter((c) => (c.their_mention_rate ?? 0) > 0);
        assert.ok(withMentions.length > 0, "at least one real competitor is named in the discovery answers");
        assert.ok(withMentions.every((c) => (c.their_mention_rate as number) <= 1 && c.our_mention_rate === 0));

        // Answers that invent or confuse the product were held for a re-read; the unresolved ones are excluded, not scored.
        assert.ok(out.run_stats.escalations > 0, "invented or confused descriptions trigger a re-read");
        assert.equal(out.run_stats.undetermined_responses, out.run_stats.escalations);
        assert.ok(out.confidence_breakdown.mean_parse_confidence >= 0.6);
    });
}
