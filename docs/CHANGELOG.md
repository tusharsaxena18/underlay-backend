# Changelog: AI Visibility agent upgrade

Branch `yuvika/AIenhanced`. The audit in [AUDIT.md](AUDIT.md) found the original agent was a hard-coded sequential pipeline on one
provider (Gemini) with tier logic throughout, an LLM-judged accuracy field, no per-provider resilience, no-op persistence stubs and
four of the five founder outputs missing. This upgrade replaces it with a LangGraph audit ([graph diagram](aiVisibilityGraph.md)).

## What changed, in the spec's priority order

| # | Group | Change |
|---|---|---|
| 0 | Framework | `createAgent` wrapper and the sequential `runAIVisibilityAgent` are replaced by a deterministic `StateGraph` with typed state, a per-provider `Send` fan-out, one conditional re-read edge, a join, and a checkpointer. No LLM chooses a next step and there are no cycles. |
| 1 | Accuracy + cutoff | Accuracy is a structured field-by-field diff with the five verdicts. Year, stage and pricing are compared as structured values; description and differentiators by word overlap with configurable thresholds. No LLM judges a verdict. Cutoff flags carry the stale value, the current value, the evidence quote and a ranked list of surfaces to update first. |
| 2 | Scoring | Five dimensions with the spec's formulas, configurable weights (0.30 / 0.25 / 0.15 / 0.15 / 0.15), renormalised over evaluable dimensions, with `dimensions_included` and `weights_used` reported. Confidence = ground-truth completeness × model coverage × mean parse confidence. Mention rate uses category and problem queries only. |
| 3 | Parsing | Per-model adapters (Gemini, plus a generic one for any provider without its own), word-boundary mention detection with a name-collision guard, list-rank or prose-offset position, five framing labels, structured claims with exact quotes, a computed parse confidence, and one LLM re-read per ambiguous answer that ends `undetermined` rather than guessed. |
| 4 | Dispatch | Per-provider rate limiter, retries with exponential backoff, timeouts and circuit breaker; a shared run budget (USD and call count) enforced across parallel branches; within-run de-duplication and a TTL cache for neutral queries; model name and version, request and response timestamps and cost recorded on every call. |
| 5 | Output | Adds `accuracy_diff`, `knowledge_cutoff_flags`, `source_trace`, `consistency_issues`, `competitive_gap`, `model_recommendations`, `deltas_vs_previous_run`, `confidence_breakdown`, `run_stats`, `run_timestamp`, `mention_rate_by_query_type`, `dimensions_included`, `weights_used`. |
| 6 | Sources + surfaces | Source trace from cited URLs plus SerpAPI (optional). Consistency auditor fetches the startup's own surfaces and compares tagline, description, pricing and stage across them and against ground truth. |
| 7 | Recommendations | Per-model advice from config heuristics (Perplexity: fresh indexed content; Gemini: Google properties; ChatGPT: accumulated presence; Claude and Grok: from the observed source trace). Every recommendation cites the finding that triggered it. |
| 8 | Benchmark + longitudinal | Competitive benchmarking over the same battery, run last so its failure leaves earlier results intact. Runs are stored with query set, model versions, raw answers, parsed results and call log; deltas against the previous run per dimension, model and query type with a configurable swing threshold. |
| 9 | Standalone | `runVisibilityAudit(input)`, `resumeVisibilityAudit(runId)` and `npm run audit:ai-visibility -- input.json` need nothing from the orchestrator. File storage by default, MongoDB when `MONGO_URI` is set. |

## Removed

- **All subscription-tier logic.** `tier` is no longer an input, an output field, a query limit, a scoring gate or a stored field. If a caller
  still sends it, it is accepted, ignored, and a deprecation warning is logged.
- The `createAgent` LLM wrapper (`runAIVisibilityAgentWithLangChain`), the per-function LangChain `tool()` wrappers, and the old tier-based
  query limits (3, 5 or 7 queries).
- The no-op persistence stubs. The old agent reported a successful save while storing nothing, and its longitudinal comparison always saw "no
  previous run".
- `src/services/persistence/visibilityRunRepository.ts` and its test, `src/types/aiVisibilityTools.ts` (dead, tier-based duplicates), and the
  old LLM `parseAIResponse`. The old tests for these modules were replaced by tests of the new modules, not edited to pass.
- `NormalizedDocument`, `TableRow`, `ChartExtractionResult` from `src/types/schema.ts` (separately, unused by any agent).

`src/agents/businessModel/tools/structuredLlm.ts` moved to `src/services/structuredLlm.ts` because both agents now use it. Business Model
imports were updated; its tests are unchanged and pass.

## Contract changes (flagged, as the spec requires)

- **Input:** `tier` removed (still tolerated). Every ground-truth field is optional (previously all but two were required, so thin ground truth failed
  validation). Added optional `ground_truth.previous_names_or_taglines`, `ground_truth.field_last_updated`, `public_surfaces`.
- **Output:** `tier` removed. `findings.flags` is now `string[]` as in the spec; the old structured flags are kept as `findings.flag_details`.
  `findings.metrics` values may be `null` (not evaluable) where the old schema omitted them. `scoring_version` is `v2`; a previous `v1` run is not
  compared. `generated_at`, `scoring_details`, `limitations`, `source_type` (`verified | unverified | mixed`) are kept.
- `src/agents/orchestrator.ts` is empty and nothing imports the agent, so no consumer is broken today. The Aggregation Engine and Conflict
  Detector will need to read the new shape.

## Where the build differs from the spec

1. **Gemini only.** Only Gemini is wired (the other four APIs are paid, and the project requires free models). The provider interface,
   per-provider limits and adapters are in place, so adding a provider is one client plus, optionally, one adapter. Until then, 4 of the 5
   models are reported as `null` and listed in `limitations`; confidence and coverage reflect it.
2. **Persist runs after building the output**, not before (the spec's order is `persist_longitudinal -> build_output`). The output needs the
   previous run for deltas, and the stored run should be exactly what was reported.
3. **Competitor batteries reuse the startup's answers.** Category and problem queries never name anyone, so each answer already contains every
   competitor's mention, position and framing; re-asking would return the same thing. This is the spec's "identical battery" with no extra
   calls. Comparison queries are still asked once per competitor.
4. **Battery size is 42** by default (spec: 40 to 80), configurable up to 80.
5. **Query determinism:** selection is seeded from the inputs. LLM paraphrases are not deterministic, so the final query set is stored and reused
   for identical inputs, which makes later runs comparable.
6. **Free-text accuracy is approximate.** Description and differentiators are compared by word overlap (reported with `method: "lexical"`), so
   they miss synonyms and cannot detect a claim that contradicts the ground truth in different words. Year, stage and pricing are exact.
7. **Knowledge-cutoff dates are unset** (`providers.gemini.knowledge_cutoff = null`). The "field changed after the model's cutoff" rule
   therefore only applies once you set a date; earlier funding stage and matching a previous tagline work without it.
8. **Consistency audit uses plain HTTP fetches.** LinkedIn and G2 usually block them; those surfaces are reported as unreachable, not skipped silently.
9. **The cross-startup response cache is in memory** (per process). A persistent cross-run cache is not built.
10. **No built-in scheduler.** A CLI and an exported `runScheduledAudits` are provided for cron or any scheduler.

## Upstream data the earlier stages should start providing

- `ground_truth.previous_names_or_taglines` (knowledge-cutoff detection).
- `ground_truth.field_last_updated` (per-field staleness).
- `public_surfaces` (website, G2, LinkedIn, Product Hunt, press) for the consistency audit.
- Complete ground truth: each missing field removes a check and lowers confidence.

## Operating notes

- `AI_VISIBILITY_MODEL` selects the Gemini model for the audit (default `gemini-3.1-flash-lite`, the model the old pipeline always used). It is deliberately separate from `GEMINI_MODEL`.
- Optional: `SERPAPI_API_KEY` (source trace; without it the trace uses model citations only), `AI_VISIBILITY_COST_CAP_USD`,
  `AI_VISIBILITY_MAX_CALLS`, `AI_VISIBILITY_SEED`, `AI_VISIBILITY_PARAPHRASE=false`, `AI_VISIBILITY_DIR` (file storage location).
- All weights, thresholds, per-provider limits, model heuristics and the cost cap are in `src/agents/aiVisibility/config.ts`.
- Tests: `npm run test:ai-visibility-tools` (offline), `npm run test:ai-visibility-live` (real Gemini; spends free-tier requests).
