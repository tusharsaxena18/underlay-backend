// src\tests\aiVisibility\live\aiVisibilityAgent.live.test.ts
// Runs the full audit against REAL Gemini for a fictional startup. It spends free-tier requests and takes minutes:
// run it deliberately with `npm run test:ai-visibility-live`. Results are written to a temp directory, not the repo.
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import test from "node:test";
import { runVisibilityAudit } from "../../../agents/aiVisibility/aiVisibilityAgent";
import { FileVisibilityStore } from "../../../services/persistence/visibilityStore";
import { AIVisibilityOutputSchema } from "../../../types/schema";
import { FIXTURE_STARTUPS } from "../fixtures/fixtureStartups";

test("live Gemini audit of a fictional startup", { timeout: 20 * 60_000 }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-visibility-live-"));
    const store = new FileVisibilityStore(dir);
    const out = await runVisibilityAudit(FIXTURE_STARTUPS.full, { store });

    console.log(JSON.stringify({
        status: out.status,
        summary: out.findings.summary,
        confidence: out.confidence,
        confidence_breakdown: out.confidence_breakdown,
        metrics: out.findings.metrics,
        run_stats: out.run_stats,
        flags: out.findings.flags,
        limitations: out.limitations,
        accuracy_diff_count: out.findings.accuracy_diff.length,
        knowledge_cutoff_flags: out.findings.knowledge_cutoff_flags.length,
        source_trace: out.findings.source_trace.slice(0, 5),
        competitive_gap: out.findings.competitive_gap,
        model_recommendations: out.findings.model_recommendations,
        trace_dir: dir,
    }, null, 2));

    assert.doesNotThrow(() => AIVisibilityOutputSchema.parse(out));
    assert.notEqual(out.status, "failed", out.limitations.join(" | "));
    assert.ok(out.run_stats.calls_succeeded > 0);
    const trace = await store.getTrace(out.raw_trace_id);
    assert.ok(trace && trace.some((e) => e.kind === "query" && typeof e.detail.model_version === "string" && e.detail.model_version !== ""));
});
