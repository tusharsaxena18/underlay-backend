# Plan: Market Intelligence Agent

## Context
UnderLay's orchestrator coordinates the specialist agents. This plan covers the **Market Intelligence Agent** (spec: `market-intelligence-agent-architecture.pdf`). Other agents check what the startup says about itself; this one builds its own outside view of the market. That means judging its own sources. When one report says the market is $50B and competitors' revenue implies $12B, the agent must not pick one and drop the other: the disagreement is often the finding, because it usually means the category is contested or new. **Reconciling the figures is the core of this agent.** Collecting them is the easy part.

Status: **phases 0–6 built** on `yuvika/market-intel`, not yet committed. Phase 7 (Tier 2 Apify adapters) and phase 8 (route and orchestrator) are not started. See "Build status" below for what is done and what is left, and "As built" for where the build differs from this plan.

What exists on master and gets reused:
- **LLM calls:** `invokeStructured` (`src/services/structuredLlm.ts`) and `createGeminiModel` (`src/services/gemini.ts`). This is the only Gemini entry point, and only free-tier models are used.
- **Search, resilience and page fetching (from Founder DNA):**
  - `createSearXngConnector` and `isCitableUrl` (`src/agents/founderDna/connectors/searxng.ts`)
  - `SourceGuard`, which gives each source its own rate limit, circuit breaker and retry, plus one shared call budget, and never throws (`connectors/sourceGuard.ts`)
  - `createPageFetcher`, `htmlToText` and `metaDescription` (`connectors/pageFetcher.ts`)
  - The build's first phase moves these to `src/services/search/` and leaves re-exports at the old paths, so Founder DNA keeps working unchanged.
- **`RateLimiter`, `CircuitBreaker` and `BudgetGuard`:** `src/agents/aiVisibility/providers/runtime.ts`. `SourceGuard` is built on these.
- **Traces:** `traceEvent`, `FileTraceStore` and `InMemoryTraceStore` (`src/agents/businessModel/tools/trace.ts`).
- **Versioned data tables:** the `BenchmarkProvider` pattern (`businessModel/tools/benchmarks.ts` + `data/benchmarks.example.json`). Placeholder `REPLACE…` sources are rejected, old data is flagged by `as_of`, and there is no fallback to another category. The stage-norms and CAGR tables follow this pattern.
- **Confidence:** half the mean, half the weakest, as in `rollupConfidence` (`businessModel/tools/confidence.ts`) and Founder DNA's `agentConfidence`.
- **Domains and Apify:** `normalizeDomain` (`traction/tools/traffic.ts`) and the `apify-client` usage in `traction/tools/linkedin.ts` and Founder DNA's `apifyProfile.ts`. Pass `log: null` on `call()`, or the actor's run log goes to stdout.

Not on master yet: the orchestrator (`src/agents/orchestrator.ts` is empty) and a shared output envelope. This agent uses the same envelope fields as the others: `agent_name`, `status`, `findings`, `confidence`, `source_type`, `sources_used`, `raw_trace_id`.

**Sources decision.** The spec's sources (Perplexity/Serper, Crunchbase, SimilarWeb) are all usage-billed. The agent therefore uses **two tiers**:
- **Tier 1** is free and always on.
- **Tier 2** uses Apify actors on the existing `APIFY_TOKEN` and runs only when its actor env var is set.

The paid APIs get a connector interface only. They are not built.

Versions (node_modules): `@langchain/langgraph` 1.8, `langchain` 1.6, `zod` 4. No new dependencies.

## Input contract (spec §1)
```json
{
  "company_id": "string",
  "stage": "pre_seed | seed | series_a | series_b",
  "category": "string",
  "icp": "string",
  "problem_statement": "string",
  "geography": "string, e.g. US, global, EU",
  "known_competitors": ["seed list, not exhaustive"],
  "unit_economics": { "target_price_point": 0, "pricing_model": "string" }
}
```
`unit_economics` is what makes a bottom-up market size possible. Without a price the agent can only report the outside figures it found, which are exactly the numbers it is supposed to be checking. A missing price therefore gives `partial` status, not a made-up TAM. Optional extension: `website_url`, used to place the startup itself on the positioning grid.

## Agent responsibilities (from the spec)
1. **Validate input** against the contract above. Invalid input, or no search connector, gives a schema-valid `failed` output.
2. **Classify the category type.** An LLM picks one of `horizontal_saas`, `vertical_saas`, `marketplace`, `dev_tools` or `other`, and must quote the problem statement or ICP as its reason. The type selects the query templates and the positioning axes.
3. **Generate queries from templates** for three intents: market sizing, competitor discovery beyond the seed list, and timing/trend signals. Free-form queries drift toward generic industry overviews, so none are used.
4. **Collect figures with their metadata at collection time.** Each `MarketFigure` records:
   - `value`, `currency` and `unit`
   - `market_year` and `publish_year`
   - `definition` and `geography`
   - `methodology`: `top_down_analyst | bottom_up | vendor_market_map`
   - `stated_cagr`, `quote`, `url` and `publisher_domain`

   When the snippet lacks metadata, the source page is fetched (with a per-run cap). A figure whose quote isn't in its source, or whose publish year, definition or methodology can't be recovered, is **discarded** (spec §6 step 1). The trace counts discards and gives the reason for each.
5. **Discover competitors.**
   - Start from the seed list, then add names from template queries such as "alternatives to X", "X competitors" and "\<category\> startups". Each name needs a quote.
   - Dedupe the names, rank them by how many independent publishers mention them, and keep the top N (default 8).
   - Resolve each competitor's domain.
6. **Reconciliation engine:** four steps, always in this order (spec §6).
   1. **Metadata check:** as in step 4.
   2. **Year normalization:** bring older figures forward to the current year. The CAGR comes from:
      1. the figure's own source
      2. the versioned `data/market_cagr.json`
      3. the median CAGR stated by ≥2 other sources

      If none applies, the figure is marked `not_normalized` and kept out of the consensus range.
   3. **Scope alignment:** the LLM labels each figure's definition against the ICP and problem as `matches | broader | narrower | different`, with a quote. `broader` becomes an upper bound, `narrower` a lower bound, and `different` is dropped.
   4. **Variance:** take the max/min ratio of the comparable figures from independent publishers. A ratio of 2× or less is `low`, up to 3× is `moderate`, and above 3× is `high`. A high spread becomes the finding: the category is contested or too new for stable sizing.
   - **Raw figures are never averaged.** Averaging a well-scoped $500M bottom-up figure with a loosely scoped $8B top-down one gives a meaningless $4.25B.
   - Currencies are converted with a versioned FX table. Figures in currencies the table doesn't cover are excluded.
7. **One bounded retry (spec §4).** It is triggered by `high` variance, or by fewer than 2 independent figures with a stated methodology.
   - It runs exactly one extra round of targeted queries: bottom-up builds and current-year figures.
   - Whatever is still unresolved after that is reported as a flag.
   - There is no ReAct loop. A hard cap protects metered sources.
8. **TAM / SAM / SOM builder (spec §5).** The bottom-up estimate is the primary result; outside figures are bounds and sanity checks, never blended in.
   - **TAM** = addressable population × annual price.
     - The population is a quoted count matching the ICP and geography, such as "~45,000 mid-market e-commerce companies in the US". It is not a share of some generic industry figure.
     - The price is `target_price_point` annualized using `pricing_model`.
   - **SAM** = TAM narrowed by real constraints: geography, language, pricing tier, platform requirements. Each share must be sourced (a quote) or come from the input. An unsourced constraint isn't applied; it is listed as a limitation.
   - **SOM is checked, not estimated** (decided 2026-12-23). The share a startup will capture is a forecast, not a sourced fact, so the agent never produces its own SOM. The founder's claim comes in as `claimed_som` (`{value, currency, horizon_years, source}`, e.g. from the pitch deck). The agent reports it as a share of SAM and TAM and gives a verdict:
     - `exceeds_sam`: the claim is larger than the SAM (flagged).
     - `above_benchmark` / `within_benchmark`: compared with the `data/market_stage_norms.json` capture rate for the stage × category type, only when that rate is sourced and covers the same horizon. `above_benchmark` is flagged.
     - `no_benchmark`: no sourced rate, or a different horizon. A rate is never stretched to another horizon.
     - `not_comparable`: no SAM was built, or the claim's currency is not in the FX table.

     With no claim, SOM is `null` with a limitation saying the agent does not estimate it.
   - **Sanity check:** say whether the bottom-up TAM falls inside, above or below the reconciled outside range, and by how much.
9. **Positioning grid (spec §7).** Axes come from a template per category type:

   | Category type | Axes |
   |---|---|
   | Horizontal SaaS | price tier vs. feature breadth (point solution ↔ platform) |
   | Vertical SaaS | depth of vertical specialization vs. breadth of workflow |
   | Marketplace | supply-side vs. demand-side concentration |
   | Dev tools | self-serve / PLG vs. enterprise / sales-led |
   | Other | price tier vs. feature breadth, flagged as a default |

   - The LLM only extracts site-copy cues, each with a quote: a public pricing page, a free tier, "contact sales", the number of verticals served, the integrations listed.
   - Each axis has a fixed cue list with weights, and positions in 0–1 are computed from the cues in code.
   - Funding stage and traffic scale are reported per competitor. They only move a position when the axis is about scale.
10. **Timing detector (spec §7).** It combines three independent signals. Each signal gets a direction (`up | flat | down`), a level (`low | established`) and a confidence:
    - **Search interest:** over 12–24 months.
    - **Category funding velocity:** deal count and dollar volume per half-year over 24 months, for the whole category and not just the named competitors.
    - **Competitor traffic:** the trend aggregated across the competitor set.

    A missing signal is `unknown`. It lowers confidence and is **never** treated as flat (spec §9). The classifications:
    - **`emergent`:** low level on ≥2 known signals, with a slope above a configured threshold.
    - **`growing`:** established level, rising.
    - **`declining`:** most known signals point down.
    - **`insufficient_data`:** fewer than 2 signals are known. This extends the spec and is flagged.
11. **Category drift (spec §9).** When no figure's definition matches the startup's category, the agent says so with a flag. It never forces a fit.
12. **Confidence.** Each section (market size, landscape, timing) uses half its mean, half its weakest component.
    - Market size is capped at 0.4 when variance is `high` or data is thin.
    - Timing loses a fixed amount for each `unknown` signal.
    - Overall confidence is half the mean of the sections, half the weakest.
13. **Status and output.**
    - `success` means every section was built.
    - `partial` means any section is null or `insufficient_data`.
    - `failed` means invalid input or no search connector.

    The output follows the spec §8 contract, and the trace is stored under `raw_trace_id`.

## Data sources (two tiers)
| Signal | Tier 1: free, default | Tier 2: Apify, when configured | Paid API (interface only) |
|---|---|---|---|
| Market-size figures, population counts | SearXNG web + news (`SEARXNG_URL`); the source page is fetched for metadata | none | Serper / Perplexity |
| Competitor discovery and site copy | SearXNG + page fetch | none | none |
| Funding (competitors and category) | SearXNG news. Funding announcements are read with quotes: amount, round, date. | Crunchbase actor (`APIFY_CRUNCHBASE_ACTOR`) | Crunchbase API |
| Traffic scale and trend | Tranco rank history (free API, no key). Domains outside the top 1M get `no data`, never `flat`. | SimilarWeb actor (`APIFY_SIMILARWEB_ACTOR`) | SimilarWeb API |
| Search interest | Wikipedia pageviews API, monthly over 24 months, for the category's article | Google Trends actor (`APIFY_GOOGLE_TRENDS_ACTOR`) | none |

- **Which tier answers:** for each signal, Tier 2 is used when its actor is set and succeeds; otherwise Tier 1 answers. `sources_used` names the source that actually answered.
- **Apify cost controls:**
  - Actor IDs are verified in phase 7 and never guessed in code.
  - Each run has a `max_actor_calls` cap, because every call spends Apify credit.
- **SearXNG needs** Brave and Bing enabled in `searxng/settings.yml` (already done for Founder DNA). DuckDuckGo and Google get rate-limited after repeated runs.

## Output contract (spec §8, with marked extensions)
```json
{
  "agent_name": "market_intelligence",
  "status": "success | partial | failed",
  "findings": {
    "summary": "2-3 sentence plain-language verdict",
    "tam_sam_som": {
      "tam": 0, "sam": 0, "som": 0, "som_check": { "claimed_value": 0, "share_of_sam": 0, "verdict": "within_benchmark | above_benchmark | exceeds_sam | no_benchmark | not_comparable", "...": "" }, "currency": "USD",
      "methodology": "bottom_up",
      "external_range": [0, 0],
      "variance_flag": "low | moderate | high",
      "sanity_check": "inside | above | below | no_range",
      "figures": [ /* each reconciled figure: value, normalized value, scope label, publisher, url, quote */ ],
      "confidence": 0.0
    },
    "competitive_landscape": {
      "positioning_axes": ["string", "string"],
      "competitors": [
        { "name": "string", "domain": "string", "position": [0, 0],
          "funding_stage": "string", "traffic_trend": "growing | flat | declining | unknown", "evidence": ["quote"] }
      ],
      "confidence": 0.0
    },
    "market_timing": {
      "classification": "growing | declining | emergent | insufficient_data",
      "signals": [ { "name": "search_interest | funding_velocity | competitor_traffic", "direction": "up | flat | down | unknown", "level": "low | established | unknown", "source": "string" } ],
      "confidence": 0.0
    },
    "flags": ["string"],
    "limitations": ["string"]
  },
  "confidence": 0.0,
  "source_type": "verified | inferred",
  "sources_used": ["SearXNG web", "SearXNG news", "Tranco", "Wikipedia pageviews", "Apify Google Trends", "..."],
  "raw_trace_id": "mi_<timestamp>_<id>"
}
```
Extensions beyond the spec, each needing your OK:
- **New fields:** per-section `confidence`, `flags`, `limitations`, `figures`, `sanity_check`, `currency`, and competitor `domain` and `evidence`.
- **New values:** `unknown` for traffic trend, and `insufficient_data` for the timing classification.
- **Nullable numbers:** `tam`, `sam` and `som` can be `null`.
- **`source_type`:** `verified` only when every section rests on quoted sources and no number came from a norms table.

## LangGraph design (`StateGraph` + `Annotation.Root`, as in Business Model and Founder DNA)
```
START → validateInput ──invalid──→ assembleFailed → END
            │ valid
            ▼
     classifyCategory → generateQueries
            ┌───────────────┴───────────────┐        (parallel)
     collectFigures                discoverCompetitors
            │                               ▼
            │              collectCompanySignals ‖ collectTrends
            └───────────────┬───────────────┘        (barrier)
                            ▼
                        reconcile ──(high variance | thin data) & retry_round = 0──→ targetedRequery
                            │                                                           │
                            │ ◀───────────── collectFigures (round 1) ◀─────────────────┘
                            ▼
                     buildMarketSize
                  ┌─────────┴─────────┐
           mapPositioning        detectTiming
                  └─────────┬─────────┘
                            ▼
                 assembleOutput → persistTrace → END
```
- **State:** `input`, `categoryType`, `queries`, `figures`, `discarded`, `competitors`, `companySignals`, `trends`, `reconciliation`, `retryRound`, `marketSize`, `positioning`, `timing`, `flags`, `limitations`, `sourceLog`, `trace`. List fields use append reducers.
- **Retry routing:** a conditional edge out of `reconcile`, guarded by `retryRound`. After round 1 it always goes on to `buildMarketSize`.
- **Dependency injection:** every connector, LLM step, `now()`, data table and the trace store come in through `createMarketIntelGraph(deps)`. Tests therefore run offline with fakes, as in Founder DNA's harness.
- **Entry point:** `runMarketIntelligenceAgent(rawInput, options)`. It always resolves to output that passes `MarketIntelligenceOutputSchema`, `failed` included.

## Files
**New**
- `src/types/marketIntelligence.ts`: every schema and type for this agent: the input, `MarketFigure`, the reconciliation result, market size, the landscape, timing signals, the output, and the LLM-response schemas.
- `src/services/search/{searxng,sourceGuard,pageFetcher,types}.ts`: moved from `src/agents/founderDna/connectors/`, which keeps one-line re-exports.
- `src/agents/marketIntelligence/` top level:
  - `marketIntelligenceAgent.ts`: `runMarketIntelligenceAgent` and `makeMarketRunId`.
  - `standalone.ts`: the CLI (`npm run market:intel -- input.json`).
  - `config.ts`: `DEFAULT_CONFIG` and `resolveConfig`, which applies defaults, then env, then overrides. It holds the thresholds (2× and 3×), the retry cap, the competitor cap, the page-fetch and actor-call caps, the timing slope threshold and the confidence caps.
- `src/agents/marketIntelligence/graph/`:
  - `state.ts`
  - `deps.ts`: `createMarketIntelDeps`, where a value left undefined is read from env and `null` turns a source off.
  - `marketGraph.ts`: the nodes and edges.
- `src/agents/marketIntelligence/connectors/`:
  - `types.ts`: the `FigureSource`, `TrafficSource`, `TrendSource` and `FundingSource` interfaces.
  - `tranco.ts`, `wikipediaViews.ts` and `apifyActors.ts`: the Google Trends, SimilarWeb and Crunchbase adapters, with an env-set actor ID and `log: null`.
- `src/agents/marketIntelligence/tools/`:
  - `categories.ts`: the category type, query templates and axis templates.
  - `figures.ts`: quote and metadata checks, and discards.
  - `reconcile.ts`: the four steps and the retry trigger.
  - `marketSize.ts`: TAM, SAM, SOM and the sanity check.
  - `competitors.ts`: discovery, dedupe and domains.
  - `positioning.ts`: cues to positions.
  - `timing.ts`: signals to a classification.
  - `confidence.ts`, `llmSteps.ts` (all prompts, through `invokeStructured`) and `wording.ts` (fixed phrasings for flags).
- `src/agents/marketIntelligence/tools/tables.ts`: loaders for the norms, CAGR and FX tables, in the `BenchmarkProvider` style.
- `data/market_stage_norms.example.json`, `data/market_cagr.example.json` and `data/fx_rates.example.json`: format references with `REPLACE…` sources. No numbers that look real.

**Modified (needs approval as part of this plan)**
- `package.json`: adds `test:market-intel`, `test:market-intel-live` and `market:intel`.
- `.env.example`: documents `MARKET_INTEL_TEXT_MODEL`, `APIFY_GOOGLE_TRENDS_ACTOR`, `APIFY_SIMILARWEB_ACTOR`, `APIFY_CRUNCHBASE_ACTOR`, `MARKET_NORMS_FILE` and `MARKET_CAGR_FILE`. It reuses `SEARXNG_URL` and `APIFY_TOKEN`.
- `docs/roadmap-and-research.md`: links to this plan.

**Not touched:** the orchestrator, routes, and the other agents (apart from the re-exports from the move).

## Tests (`node:test`, `src/tests/marketIntelligence/`)
- `harness.ts` and `fixtures.ts`: fake search, page, traffic, trend and funding sources; fake LLM steps; fixed `NOW`; an in-memory trace store.
- `reconcile.test.ts`:
  - A figure with no recoverable metadata is discarded.
  - An older figure is brought forward with the right CAGR source in priority order.
  - A broader-scoped figure becomes an upper bound and is not comparable.
  - $500M vs. $8B gives `high` and the two are **not** averaged.
  - Figures within 2–3× give a consensus range.
  - Currencies without an FX entry are excluded.
- `marketSize.test.ts`:
  - The spec §5 worked example: 45,000 × $12,000 gives TAM $540M; × 60% gives SAM $324M; a claimed SOM of $6.48M is 2% of SAM, within the test fixture's capture rate.
  - No claimed SOM gives a null SOM, even when a norm exists. INR claims convert through the FX table; an unknown currency, a missing SAM, a missing norm or a different horizon each give their own verdict.
  - A missing price gives a null TAM and `partial` status.
  - An unsourced constraint isn't applied.
- `positioning.test.ts`: the axis template for each category type, and cues mapped to positions deterministically.
- `timing.test.ts`:
  - Emergent vs. growing.
  - Declining by majority.
  - A missing traffic signal is `unknown` and lowers confidence, never reading as flat.
  - Fewer than 2 signals gives `insufficient_data`.
- `graph.test.ts`, the whole graph with fakes:
  - Thin data triggers **exactly one** retry, then the variance is reported as a flag.
  - Tier 2 is used when configured, and the run falls back to Tier 1 when an actor fails.
  - Every path produces output that passes the schema.
  - The trace is written.
- `live/marketIntel.live.test.ts`: skipped unless `SEARXNG_URL` and a Gemini key are set.

## Build status (2026-12-23)

### Done
- **Phases 0–6.** The whole Tier 1 (free) pipeline:
  - shared search modules moved to `src/services/`
  - figure collection with the metadata checks
  - reconciliation with one retry
  - TAM/SAM/SOM
  - competitor discovery and the positioning grid
  - the timing detector
  - confidence, output assembly, trace and the CLI (`npm run market:intel -- input.json`)
- **SOM check.** The agent checks the founder's `claimed_som` against SAM, TAM and any sourced capture rate, and flags a claim above the benchmark or above the SAM. It never estimates SOM itself.
- **FX table.** `data/fx_rates.json` holds official 2025 World Bank rates for 30 currencies including INR. Refresh it with `npm run market:update-fx`.
- **Tests.** `npm run test:market-intel`: 25 pass, 0 fail, all offline. `npm run test:founder-dna` still passes (28/28) after the shared-module move, and `npx tsc --noEmit` is clean.
- **Three live runs** (help desk software, US SMBs, $49 per agent per month). Fixed from the second run:
  - status was `success` with no external range
  - the drift flag fired on same-category reports
  - TAM silently assumed one seat per customer
  - wrong competitor domains (computerhope.com)
  - funding was empty when news engines were blocked

  Fixed from the third run:
  - Help Scout matched to help.com
  - the "Only 0 figures" wording
  - retry figures counted twice

- **India runs (2026-12-23, a made-up GST billing startup).** These found and fixed four bugs:
  - lakh and crore numbers and Indian digit grouping were rejected; "Rs." is now read as INR
  - customer counts were compared with the product market instead of the ICP, so "6.3 crore MSMEs" was labelled a different market; scope items now carry a kind (`market_size` or `customer_count`)
  - "Busy" and "BUSY Accounting" were listed twice; one product on one domain now merges
  - scope labels were missing from the trace

  Indian competitors and domains resolved well (vyaparapp.in, mybillbook.in, busy.in). Confirmed live on the fifth run (7 min): TAM = 6.3 crore MSMEs (FICCI) × ₹4,788 a year ≈ $3.46B, SAM ≈ $692M at the test 20% share, and the ₹50 crore claimed SOM ≈ $5.74M = 0.83% of SAM (`no_benchmark`, since the norms table is empty).

### Left
1. **CAGR table (`data/market_cagr.json`).** No free per-category growth dataset exists. Narrow categories are only in paid reports (Gartner, IDC, Statista). Free, broad rows could come from Gartner press releases (worldwide SaaS) and IBEF/Zinnov (India SaaS), marked as broad. Until filled, a figure is adjusted to the current year only when its own source, or the median of ≥2 other publishers, states a CAGR.
2. **Stage-norms table (`data/market_stage_norms.json`).** Now used only as a benchmark for the founder's claimed SOM, never to produce one. No public dataset of capture rates exists, so the values must not be invented. Until a sourced rate is added, claims get the `no_benchmark` verdict and are reported only as shares of SAM and TAM. The orchestrator must pass `claimed_som` from the deck once intake extracts it (phase 8).
3. **Phase 7, Tier 2 Apify adapters:** Google Trends, SimilarWeb and Crunchbase actors. Verify actor IDs, input and output shapes, and credit cost. Funding needs this most: free search found 0 dated deals in the last live run.
4. **Phase 8, HTTP route and orchestrator wiring.** Needs approval, because it changes the public API. Today the agent runs only from the CLI.
5. **Live run after the latest fixes.** The pickDomain, wording and duplicate-figure fixes are covered by tests but have not been re-run live.
6. **Unexplained 30-minute delay.** Two India runs took about 32 minutes each, while every search, page and LLM call has its own cap (20 s, 15 s and 90 s). Not reproduced on the fifth run (7 min), whose timings show page fetches spending most of their time on the shared 30-per-minute rate limit and one 90 s Gemini timeout in the retry round. Per-call timings are now in the trace (a `timings` event with node times, every LLM call, and the 10 slowest source calls; each source-log entry has `duration_ms`, `waited_ms` and `attempts`). The next slow run will show the cause.
7. **Speed.** Live runs take 3–12 minutes because of Gemini free-tier latency. In the last run, two calls hit the 90 s timeout (`market_size_figures` and `market_scope_labels`), so those figures were excluded.
8. **Commit** the branch `yuvika/market-intel` when approved.

## Phases
0. Move the shared search modules to `src/services/search/`, then write the types, config, connector interfaces and fakes.
1. Category type, query templates and figure collection with the metadata checks.
2. The reconciliation engine and the single retry.
3. The TAM/SAM/SOM builder and the norms, CAGR and FX tables.
4. Competitor discovery and the positioning grid.
5. The timing detector with the Tier 1 connectors (Tranco, Wikipedia pageviews, news funding).
6. Confidence, output assembly, trace, CLI and scripts, then a live run.
7. Tier 2 Apify adapters: verify actor IDs, input and output shapes, and costs.
8. HTTP route and orchestrator wiring, which needs approval.

## Verification
1. `npx tsc --noEmit`: zero errors.
2. `npm run test:market-intel`: all pass.
3. `npm run test:founder-dna`: still passes after the shared modules move.
4. With SearXNG running (`docker compose up -d searxng`): run `npm run market:intel -- input.json` on a real category. Check that every number traces to a quote, that the variance verdict makes sense, and that the trace shows the queries, discards and whether the retry ran.

## As built (differences from the plan)
- **Orchestration:** the agent is one Stage 1 specialist. Inside it, figure collection, competitor discovery → company signals, and category trends run in parallel and meet at a barrier before `reconcile`. Competitor signals depend on discovery, so that pair is the only chain. Positioning and timing then run in parallel.
- **Shared modules:** the search client, source guard, page fetcher, domain helpers, source-text helpers, versioned-table loader and competitor discovery live in `src/services/` (`search/`, `data/`, `competitors/`). Founder DNA re-exports them.
- **Validation is a graph node,** so invalid input still returns schema-valid `failed` output.
- **Extra input fields:** `company_name` and `website_url` (to place the subject on the grid), `unit_economics.currency`, and `sam_constraints` (`{description, share, source_url?}`). SAM applies only these sourced shares. `claimed_som` (`{value, currency, horizon_years, source}`) is the founder's SOM, which the agent checks.
- **Scope labels carry `same_category`.** The category-drift flag fires only when no assessed figure is about the startup's category, so a broader global report on the same category no longer counts as drift.
- **Per-seat prices:** when the price is per agent or seat, TAM assumes one seat per customer and a limitation says it's a lower estimate.
- **Traffic:** Tranco's API returns only about 36 days of ranks, so the traffic signal is a ~30-day trend, not 24 months.
- **Funding:** when a news search returns nothing (news engines are often blocked), it falls back to a general web search.
- **Timing classes:** the build adds `stable` next to emergent, growing, declining and `insufficient_data`.
- **Status:** `success` requires a TAM, a variance verdict other than `insufficient_data`, at least one placed competitor, and known timing. Anything less is `partial`. `source_type` is `verified` when the run is complete. The SOM is the founder's claim, labelled in `som_check` with its source, so it does not make the output inferred.
- **FX table is generated, not hand-filled:** `npm run market:update-fx` rewrites `data/fx_rates.json` from the World Bank's official annual rates (indicator `PA.NUS.FCRF`, IMF data, CC BY 4.0, no key) for 30 currencies including INR. Each currency keeps its latest published year, dated at year end, so the entries are flagged stale about a year later until the next year is published. The fetcher lives in `src/services/data/worldBankFx.ts` for reuse by other agents.
- **Gemini schemas:** Gemini rejects `exclusiveMinimum`, so LLM schemas use `.min(0)` and the code rejects zero amounts.

## Known limits to report
- **Free sources are thinner than Crunchbase and SimilarWeb.** Funding read from news misses unannounced rounds.
- **Tranco covers only the top 1M domains.** Early competitors will often show `no data`.
- **Wikipedia pageviews is only a proxy for search interest,** and some categories have no matching article. The Google Trends actor is the better source when it's configured.
- **Market-size figures are usually behind paywalls.** Snippets often carry the number without the methodology, so many figures are discarded. That is intended, but it means thin data is common.
- **The norms and CAGR tables need real sourced values.** Until then, a claimed SOM has no capture-rate benchmark, and normalization relies on CAGRs the sources state themselves. The FX table is filled from the World Bank and uses one rate (the latest year) per currency.
- **Free-tier search engines get rate-limited.** After repeated runs, `docker compose restart searxng` clears the suspensions.

## Open questions
1. Approve the new env vars and data files?
2. Who sources the stage-norms (capture rates) and CAGR values, and from where? (FX is solved: World Bank `PA.NUS.FCRF`. SOM is decided: check the founder's claim, never estimate.)
3. Are the variance thresholds right at 2× (low) and 3× (moderate)?
4. Accept the output extensions listed under the output contract?
5. What Apify credit budget per run is acceptable (`max_actor_calls`)?
6. Should competitor discovery feed AI Visibility's comparison queries now, or later through the orchestrator?
