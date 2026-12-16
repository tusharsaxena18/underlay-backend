# AI Visibility Agent: audit against the upgrade spec

Audited 2026-12-15 at commit `b743b90` plus the working tree (no aiVisibility files are modified there). Code under review: `src/agents/aiVisibility/`, `src/services/persistence/`, `src/services/gemini.ts`, `src/types/schema.ts`, `src/tests/aiVisibility/`. Nothing was changed. The existing suite (`npm run test:ai-visibility-tools`) passes 58/58, but every test uses mocks, so it proves the pieces work in isolation and says nothing about the spec gaps below.

## 1. Gap table

Legend: **Y** exists, **Partial**, **N** missing. Effort: S (under a day), M (1–3 days), L (3+ days).

| # | Component | Exists? | Matches spec? | Gaps found | Risk if left as-is | Effort |
|---|---|---|---|---|---|---|
| 4.1 | Query Generator | Partial | No | Fixed templates only, no LLM paraphrase. Battery is 3/5/7 queries by tier, not 40–80. Only 6 templates per family. Query types are named `category_discovery` / `problem_solution` / `competitive`, not `category` / `problem` / `comparison`. No per-competitor battery (benchmarking reuses 3 direct templates). Category and problem queries are neutral (good). Output is deterministic by construction, but there is no seed and no stored template ID (it is only implied by `query_id`). | Mention rate over 2–5 queries is noise. Deltas between runs cannot be trusted. | M |
| 4.2 | Dispatch Controller | Partial | No | Gemini only: the schema is `z.literal("gemini")`, and the providers list is hard-coded to `["gemini"]`. One global concurrency of 2, no per-provider throttle, retries, backoff or circuit breaker. No cost cap, no run cache. Timeout is a `Promise.race` that does not cancel the request. `captured_at` is stamped before the call, and no model name or version is recorded (the model is hard-coded inside `gemini.ts`). | The product claims to measure ChatGPT, Claude, Perplexity, Grok and measures none of them. A 429 on a free Gemini key is an error with no retry. | L |
| 4.3 | Response Parser | Partial | No | One generic Gemini parser, no per-model adapters. Mention detection is a substring test (`"notion"` matches "a notional amount", `"linear"` matches "nonlinearly", `"stripe"` matches "striped"); no alias or fuzzy matching. Position is a paragraph index mapped through a fixed table (1, .85, .7, .55, then -0.1 per step), not rank-in-list or relative offset. Sentiment is 4 values plus `not_applicable`, not the 5 framing labels. `parse_confidence` is a heuristic that starts at 1 and subtracts penalties. A response that fails twice is dropped into `errors`, never marked `undetermined`. There is a retry but no confidence-threshold escalation. Responses are parsed one at a time in a `for` loop. | False-positive mentions inflate the headline metric. Lost responses silently shrink the sample. | L |
| 4.4 | Accuracy Cross-Referencer | Partial | No | The parser asks the LLM to label each claim `matches_ground_truth: yes/no/unknown`. That is a per-claim LLM judgment, not a structured field-by-field diff. No 5-way verdict (`correct / incorrect / outdated / partially_correct / not_stated`), no field weights, and `unknown` stays in the denominator. Accuracy averages over all responses, including category queries that never state facts. No `claimed` vs `truth` evidence in the output. | LLM-judged accuracy is the "vibe score" the spec calls a defect, and "outdated" cannot be told from "wrong". | M |
| 4.5 | Knowledge-Cutoff Detector | N | n/a | Not present. The input schema has no `previous_names_or_taglines` or `field_last_updated`. | The core differentiator is missing. | M |
| 4.6 | Source-Trace Engine | N | n/a | `source_trace` is hard-coded to `[]`. Citations are captured on responses but never used. No SerpAPI client or key. | Founders get no "where do I get listed" output. | M |
| 4.7 | Consistency Auditor | N | n/a | `consistency_issues` is hard-coded to `[]`. No fetching of website, G2, LinkedIn or press. The input has no `public_surfaces`. | Output 2 of the 5 founder outputs is empty. | L |
| 4.8 | Competitive Benchmarking | Partial | No | Tier 3 only. It runs 3 *direct* queries ("Tell me about X") with the competitor's name swapped in, then measures the competitor's "mention rate", which is about 1.0 for every entity because direct queries always name the subject. The fairness score is `1 - mean(abs(delta))`, not share of voice times (1 - misattribution). It runs *before* scoring, and a thrown error propagates to the top-level `catch`, which discards every earlier result (the opposite of "benchmark last, failure isolated"). | The fairness score is meaningless, and a benchmark failure turns a good run into `failed`. | M |
| 4.9 | Model-Specific Recommendations | N | n/a | Not present. | Output 4 of the 5 founder outputs is missing. | M |
| 4.10 | Visibility Scoring | Partial | Partly | The composite is deterministic and renormalizes over available dimensions (good, and unit-tested). But the weights are 0.25 / 0.20 / 0.25 / 0.15 / 0.15 (mention / position / accuracy / sentiment / fairness) against the spec's 0.30 / 0.15 / 0.25 / 0.15 / 0.15, hard-coded and tier-gated (`coverage` divides by a tier base weight of 0.85 or 1). The inputs are computed wrongly: mention rate includes direct queries, position and sentiment use the mappings above, accuracy is as in 4.4. Confidence is additive (0.4 provider success + 0.3 parse success + 0.2 ground truth + 0.1 query coverage), not ground-truth completeness × model coverage × mean parse confidence. | The formula is sound, but what feeds it is inflated or ad hoc, so the headline number is not what the spec defines. | M |
| 4.11 | Longitudinal Store | Partial | No | `visibilityRunRepository.ts` (MongoDB) and `compareLongitudinalRuns.ts` exist and are unit-tested, but the agent wires **no-op stubs**: `saveRun` returns a fake `record_id`, `saveRawResponses` reports the rows "inserted" without storing them, and `getLatestRunForStartup` always returns `null`. A run reports persistence success while nothing is saved, and deltas can never be produced. Comparison only runs on tier 3. Nothing creates the `Db` handle. | Silent data loss, and the monitoring use case cannot work. | M |
| 4.12 | Logging and traceability | Partial | No | Each raw response has text, latency and a start timestamp. There is no model version, parse result log, escalation status or cost. `raw_trace_id` is just the `run_id`, and with the default wiring nothing is stored for it to resolve to. | The output cites a trace that does not exist. | M |
| — | Tier logic removal | N | n/a | Tier is in 13 source and test files: `AIVisibilityInputSchema` and the output schema, query limits, `calculateVisibilityScore`, `benchmarkCompetitors`, `assembleReport`, the repository documents and the agent. | Removing it touches the public input and output contract. | M |
| — | Standalone / scheduled run | Partial | No | `runAIVisibilityAgent(input)` is callable on its own and imports nothing from the orchestrator, but there is no scheduler, no entry point, and `src/agents/orchestrator.ts` is empty. | The monitoring SaaS use case has no way to start a run. | M |

## 2. Questions from the spec

- **Explicit, configurable weights, or an LLM score?** Explicit and deterministic (`BASE_WEIGHTS` in `calculateVisibilityScore.ts`), so it is not a vibe score. But the weights are hard-coded rather than configurable, differ from the spec defaults, and the inputs have the problems in 4.10.
- **Accuracy as a structured diff or a single judgment?** A per-claim LLM judgment (`matches_ground_truth`). It is a defect under the spec.
- **Per-model parser adapters?** No. One generic parser.
- **Per-provider rate limiting?** No limiter of any kind; one global batch size of 2, and only one provider exists.
- **If one provider fails, does the run degrade to `partial`?** Per-query failures do (`assembleReport` returns `partial` when any call failed, and `failed` only when none succeeded), which is correct. But a thrown error anywhere outside the per-query handlers, such as in benchmarking, returns `failed` with all gathered results lost.
- **Every raw response timestamped and stored with a trace ID?** Timestamped (at call start) and held in memory; not stored by default, and no model version. The trace ID is the run ID with nothing behind it.
- **Leftover subscription-tier logic?** Yes, pervasive (see the tier row above).
- **Can it run on a schedule without the orchestrator?** The function can; nothing schedules it.
- **Framework check.**
  - *Agent loop:* `runAIVisibilityAgentWithLangChain` wraps the whole pipeline in `createAgent` with one tool and a system prompt telling the LLM to call it once and return the output unchanged. That puts an LLM in the control path for no benefit: it can skip the tool call, mangle the JSON, and costs an extra call. The main entry point `runAIVisibilityAgent` is plain sequential async code, so it has no `AgentExecutor` or ReAct loop.
  - *Parallelism:* query batches of 2 run in parallel inside a loop; parsing is fully sequential (one awaited LLM call per response).
  - *Failure isolation:* per-query and per-response failures are isolated, but any other throw discards the rest of the run.
  - *Resume or partial results:* neither exists. There is no checkpointing.

## 3. Framework decision: migrate to LangGraph

The decision rule says to migrate if there is an agent loop, sequential provider calls, one failure losing earlier results, or no resume. This agent has all four (the `createAgent` wrapper, sequential parsing and per-batch dispatch, the benchmark-throw problem, and no checkpointing). The graph in the spec also maps cleanly onto LangGraph features: the per-provider fan-out onto `Send`, the parse escalation onto a conditional edge, and "benchmark last" onto edge ordering.

Translation notes, since the spec is written in Python terms:
- Use `StateGraph` with `Annotation.Root` and reducer channels (`(a, b) => a.concat(b)` in place of `operator.add`) from `@langchain/langgraph` **1.8.0**, which is installed and already used by the Business Model agent (`src/agents/businessModel/businessModelAgent.ts` is the pattern to follow: typed state, conditional edges, injected steps for offline tests).
- `Send` is exported by the installed package. Keep LangChain inside nodes (chat models, `withStructuredOutput` with zod, retries).
- No LLM-routed edges, no `createAgent`/`createReactAgent`, no cycles. The single re-read escalation is a conditional edge with a per-response counter.
- A persistent checkpointer is **not installed**: only the base package with the in-memory `MemorySaver` is present. See decision 2 below.

## 4. Upstream data the earlier stages need to provide

All three are additions to the input contract, and the agent will handle their absence (lower confidence, dependent checks `not_evaluable`):
1. `ground_truth.previous_names_or_taglines` (knowledge-cutoff detection).
2. `ground_truth.field_last_updated` (per-field staleness).
3. `public_surfaces` (website, G2, LinkedIn, Product Hunt, press) for the consistency audit.

Also needed: the current schema *requires* every ground-truth field to be a non-empty string, so thin ground truth fails validation instead of lowering confidence. That is a contract change on the agent's own input.

## 5. Decisions needed before any code changes

1. **Providers and cost.** The spec wants OpenAI, Anthropic, Google, Perplexity and xAI plus SerpAPI, at up to ~1,600 calls per run. Only Gemini is wired, and only Gemini keys exist in `.env`. The other four APIs have no free tier, and a free Gemini key is limited to a few hundred requests a day, which one full run would exceed. Earlier in this project the requirement was no paid models.
2. **Checkpointer.** Resume-after-crash (acceptance test 5c) needs a persistent saver. Options: an in-repo saver on the MongoDB driver that is already a dependency, an official checkpoint package (a new dependency; I could not verify package names from here, because the npm lookups returned nothing), or in-memory only (resume works within one process, not after a restart).
3. **Ownership and branch.** This code is Tushar Saxena's (9 commits) and is on `master`. `docs/claude.md` scopes the current work to the Business Model agent, and CLAUDE.md asks for a plan and approval before touching more than about 5 files. The spec removes tiers and reshapes the output, which is a public-contract change; `orchestrator.ts` is empty, so nothing consumes it yet.

## 6. Resolution (after the upgrade)

Decisions taken: **Gemini only for now** (provider interface and adapters in place), **in-repo MongoDB checkpointer**, work on branch
`yuvika/AIenhanced`. See [CHANGELOG.md](CHANGELOG.md) for what changed and every place the build differs from the spec, and
[aiVisibilityGraph.md](aiVisibilityGraph.md) for the graph.

| Component | Status |
|---|---|
| 4.1 Query generator | Done: 42-query seeded battery, template ids, validated paraphrase, stored query sets for repeatable runs. |
| 4.2 Dispatch | Done for Gemini: per-provider limiter, retries, breaker, shared cost cap, caches, model version recorded. Other providers need only a client. |
| 4.3 Parser | Done: per-model adapters, collision-safe mentions, five framing labels, computed confidence, one LLM re-read, `undetermined`. |
| 4.4 Accuracy | Done: structured diff, five verdicts, weights. Free-text fields are lexical (approximate). |
| 4.5 Cutoff | Done. The "updated after model cutoff" rule needs `knowledge_cutoff` set per provider. |
| 4.6 Source trace | Done. SerpAPI needs a key; without one it uses model citations. |
| 4.7 Consistency | Done with plain HTTP fetches; sites that block them are reported unreachable. |
| 4.8 Benchmarking | Done, runs last, failure-isolated. |
| 4.9 Recommendations | Done, config-driven, each citing its trigger. |
| 4.10 Scoring | Done. |
| 4.11 Longitudinal | Done: file, in-memory and MongoDB stores; deltas per dimension, model and query type. |
| 4.12 Logging | Done: every call logged with model version, timestamps, cost; `raw_trace_id` resolves to the stored log. |
| Tier removal | Done. |
| Standalone run | Done: CLI and `runScheduledAudits`; no built-in scheduler. |
