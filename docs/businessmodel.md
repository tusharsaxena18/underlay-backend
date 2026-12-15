# Plan: Business Model Agent: LangGraph rewrite

## Context
UnderLay's orchestrator coordinates 7 specialist agents. This task is the **Business Model Agent** (the spec PDF; `docs/claude.md` names it as the only agent in scope). The agent reads a pitch deck and returns CAC, LTV, payback period, gross margin, pricing strategy and moat type. Every field is tagged **extracted / inferred / benchmarked**, so Financial Forensics never builds a model on a benchmark number it mistakes for a stated one.

What exists today: `src/agents/businessModel/` is a plain class pipeline. It has no LangGraph. It fails `tsc` (wrong-case `./tools/Economics` import, broken `.tools/llmSteps` import, no types for `pdf-parse-fork`). It uses `any` heavily, keeps its types outside `src/types/`, and its `service.ts` is empty. There is no `data/benchmarks.json` and there are no unit tests.

The user chose: **rewrite from scratch** with LangGraph, use the **LangChain model** (`createGeminiModel()` in `src/services/gemini.ts`) for every LLM step, and keep benchmark data to a **test fixture only**.
only call gemini through that file, dont make your own file to call gemini, every agent must use that file to use the llm
if you think its a bottleneck or a prpblem update the file so it changes for very agent and future agent and not just for the busiessmodel agent.

Verified versions (node_modules): `@langchain/langgraph` 1.8.0, `langchain` 1.6.11, `@langchain/core` 1.5.4, `@langchain/google-genai` 2.3.9, `zod` 4.6.7. No new dependencies.

## Agent responsibilities (from the spec)
1. Ingest the deck (PDF path or text blob): page text, tables, and chart values via a vision pass. Chart reads are marked approximate and carry low/high ranges.
2. Normalize everything into one provenance-tagged document.
3. Field Mapper (LLM, semantic): only values the deck **states**, each with its slide and read method (text/table/chart).
4. A per-field decision tree, run in dependency order (gross margin, then CAC, then LTV, then payback). Each field takes the first of: **extracted**, **inferred** (deterministic derivation, every step logged), or **benchmarked** (sector + stage lookup, never cross-sector). If none applies, the field is left unresolved.
5. Moat Classifier (LLM) against the fixed taxonomy: network_effects, switching_costs, brand, proprietary_ip_data, economies_of_scale.
6. Deterministic confidence: extracted 0.9, inferred 0.6, benchmarked 0.3, minus 0.15 for chart reads. A derived value is capped at its weakest input. The rollup keeps strong fields from masking weak ones.
7. Flags (deterministic first, then at most 3 LLM-written ones) and a 1–3 sentence neutral summary. No verdicts or scores.
8. Structured output in the spec's contract, plus a trace (extraction sources, derivation steps, benchmark set used) saved under `raw_trace_id`.

## LangGraph design (`StateGraph` + `Annotation.Root`, TS APIs verified in v1.8)
```
START → validateInput ──invalid──→ assembleFailed → END
            │ valid
            ▼
         ingest ──fatal──→ assembleFailed
            │
     ┌──────┴──────┐            (parallel superstep)
 mapFields     classifyMoat     (moat failure is non-fatal: status=partial)
     └──────┬──────┘
            ▼
   resolveUnitEconomics   (pure per-field extracted→inferred→benchmarked tree)
            ▼
     scoreAndFlag         (deterministic confidence + rule flags)
            ▼
        narrate           (LLM summary; deterministic fallback on failure)
            ▼
     assembleOutput → END (zod-validated against the output schema)
```
- State fields: `input`, `doc`, `mapped`, `moat`, `metrics`, `flags`, `summary`, `fatalError`, `warnings`, and `trace` (append reducer).
- Each LLM step is injected: `createBusinessModelGraph({ llmSteps?, benchmarks? })`, the same override pattern as `aiVisibilityAgent.ts`'s `tools` option. Tests can then run the whole graph offline.
- Public entry point: `runBusinessModelAgent(input, options)` returns `BusinessModelOutput`.

## Files
**New / rewritten**
- `src/types/businessModel.ts`: zod `BusinessModelInputSchema` and `BusinessModelOutputSchema` (the spec contract: `agent_name`, `status`, `findings{summary, metrics{cac, ltv, payback_period_months, gross_margin_pct, pricing_strategy, moat_type}, flags}`, `confidence`, `source_type`, `sources_used`, `raw_trace_id`). Each metric also carries optional `range` and `derivation_steps`. Also holds the LLM-response zod schemas and the internal types (Provenance, MoatType, FieldCandidate, ResolvedMetric, DerivationStep, BenchmarkEntry, …).
- `src/types/pdf-parse-fork.d.ts`: minimal module declaration (fixes TS7016).
- `src/agents/businessModel/businessModelAgent.ts`: state, nodes, edges, compile, `runBusinessModelAgent`.
- `src/agents/businessModel/tools/ingestion.ts`: `pdf-parse-fork` per-page text, plus a vision pass. The vision pass sends a `HumanMessage` with a `{type:'file', mimeType:'application/pdf', data}` block to `createGeminiModel().withStructuredOutput(zod)`. Normalization and `renderNormalizedDoc` also live here. A text blob skips the vision pass. A content-hash cache in `.cache/ingestion` (already gitignored) is kept.
- `tools/fieldMapper.ts`, `tools/moatClassifier.ts`, `tools/narrative.ts`: LLM steps with zod structured output.
- `tools/unitEconomics.ts`: pure derivations (GM from price/COGS or the P&L; CAC = spend ÷ new customers; LTV = ARPU × lifetime (or 100/churn) × GM; payback = CAC ÷ (ARPU × GM)) and the per-field resolver.
- `tools/benchmarks.ts`: `BenchmarkProvider` reads JSON from `BENCHMARK_FILE` (default `data/benchmarks.json`). Lookup is by sector + stage only. It rejects entries whose `source` starts with `REPLACE` and flags data that is past its `asOf` staleness limit.
- `tools/confidence.ts`: `scoreConfidence`, `rollupConfidence`, `rollupSourceType`.
- `tools/flags.ts`: provenance, missing-field, chart-read, realism, margin-discrepancy, runway and moat flags.
- `tools/trace.ts`: `TraceLogger`. Saves JSON to `TRACE_DIR` (default `.traces/`, gitignored) and stays DB-independent, so a Mongo save can replace it later.
- `data/benchmarks.example.json`: documents the format, with `REPLACE…` placeholder sources. No real-looking numbers.

**Deleted (replaced by the rewrite):** `tools/economics.ts`, `tools/llmSteps.ts`, `tools/geminiClient.ts`, `tools/types.ts`, `service.ts` (empty). Nothing outside the folder imports them except `src/tests/test_agent.ts`, which is updated.

**Config (needs approval as part of this plan):**
- `package.json`: add `test:business-model-unit` (`node --test` over the new tests). Repoint `test:business-model` to the live run.
- `.env.example`: document optional `BENCHMARK_FILE` and `TRACE_DIR`.

**Not touched:** `src/services/gemini.ts` (reused as is), the orchestrator, routes, the aiVisibility agent, and the unused `NormalizedDocument` types in `src/types/schema.ts`. I'll only mention the last one.

## Tests (`node:test`, matching `src/tests/aiVisibility/`)
`src/tests/businessModel/`:
- `fixtures/sampleDecks.ts`: mock text decks plus stubbed LLM responses. Scenarios: fully stated; derivable only (ARPU, churn, spend, customers); nothing stated; a chart-read value.
- `fixtures/benchmarks.test.json`: test data labelled `"source": "TEST FIXTURE – not market data"`.
- `unitEconomics.test.ts`: each derivation, the decision-tree order, derived confidence capped at its weakest input, a benchmarked input making the derived value benchmarked.
- `confidence.test.ts`: base scores, chart penalty, rollup masking cases, source_type rollup.
- `benchmarks.test.ts`: sector/stage match, `*` stage, no cross-sector fallback, rejects `REPLACE` entries, missing file → disabled.
- `flags.test.ts`: provenance, realism and moat flags.
- `businessModelAgent.test.ts`: the whole graph with stub LLM steps. Covers success, partial (moat LLM throws or a field is missing), failed (invalid input or an ingestion error), output parses with `BusinessModelOutputSchema`, and the trace file is written.
- `src/tests/test_agent.ts`: kept as the optional live run against local `pitch_deck.pdf` (gitignored) with real Gemini keys.

## Verification
1. `npm run typecheck`: zero errors (it currently fails with 3).
2. `npm run test:business-model-unit`: all pass, and the output is shown.
3. `npm run test:ai-visibility-tools`: still passes (regression check).
4. If keys are present, `npm run test:business-model`: a live run on `pitch_deck.pdf`, checking that provenance tags, confidence and the trace look sensible.

## Known limits to report
- PyMuPDF and LlamaParse are Python or paid-API tools. Text extraction uses the existing `pdf-parse-fork`, and layout, tables and charts come from the Gemini vision pass. No new dependency is added.
- `createGeminiModel()` has a fixed model (`gemini-3.1-flash-lite`) and no retry or fallback, which is less robust than the deleted `GeminiClient`.
- Real benchmark data still needs to be sourced. Until then, unstated and non-derivable fields come back unresolved and flagged, not benchmarked.

## Implementation notes (where the build differs from the plan)
- **Runway flag dropped.** Cash and burn belong to Financial Forensics. This agent flags unit-economics realism instead: payback under one month, gross margin out of range, and LTV:CAC below 1x or 3x.
- **`tools/structuredLlm.ts` added.** One shared helper for LLM calls. It uses `withStructuredOutput`, validates the response with zod, and retries with `withRetry` (the rotating Gemini model uses the next key on each call). It also converts zod's nullable JSON Schema into Gemini's `nullable: true` form, because Gemini rejects `type: [X, "null"]` with a 400 error.
- **pdf.js gets a standalone byte copy.** Small Buffers can be views into Node's shared pool, and the pdf.js bundled in `pdf-parse-fork` ignores the view offset ("bad XRef entry").
- **Ingestion errors carry their trace events,** so a failed run's trace shows why the text layer or vision pass failed.
- **Narrative flags:** the LLM may not flag topics that are computed in code (provenance, CAC, LTV, payback, margin, moat), so it cannot contradict a computed value.
- **Model choice (free tier only).** The model for each step is set in `.env`: `BUSINESS_MODEL_TEXT_MODEL` and an optional `BUSINESS_MODEL_VISION_MODEL`. If the vision model fails, times out or runs out of quota, the text model takes over. Both default to `gemini-3.1-flash-lite`. On the 40-slide test deck, `gemini-3.8-flash` extracted more (10 tables and 45 figures, against 6 and 16) but took about 43 minutes, against 27 seconds for flash-lite. That makes it suitable only as an opt-in for offline runs. `createGeminiModel()` in `src/services/gemini.ts` gained an optional model-name argument; existing callers are unaffected.
- **Timeouts are enforced with `Promise.race`.** `RotatingGeminiModel` does not pass LangChain's config on to the real request, so a `RunnableConfig` timeout never fires on live calls. A timed-out request keeps running in the background until Gemini answers.
- **Ingestion hardening.**
  - The inline size limit is checked on the base64 payload (Gemini caps the whole request at 20 MB).
  - Cached extractions are keyed by the vision model setup as well as the file, and malformed cache entries are ignored.
  - A path to a non-PDF file is rejected instead of being analysed as text.
  - The live script exits once its output is written, instead of waiting on a timed-out Gemini request.
- **Indian-market benchmark dataset (`data/benchmarks.json`).** It covers SaaS (aliased for AI SaaS) and B2B SaaS, using two free 2026 sources: FirstUnicorn Startup Evolvers and upGrowth Digital.
  - **How values are set:** each value is the midpoint of the range the source quotes, and the source string records the exact range, how the source's stage or ARR band was mapped to a funding stage, and the URL.
  - **Gaps:** there is no LTV entry, because no free source publishes one. Other sectors have no entries, so their unsupported metrics stay unresolved instead of using invented numbers.
  - **Currency rule:** CAC and LTV entries carry a currency and only apply when it matches the deck's, so a rupee benchmark is never applied to a dollar deck. An unknown deck currency means no monetary benchmark.
