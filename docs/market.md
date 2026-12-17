# Plan: Market Intelligence Agent

Status: **plan only, no code yet.** It touches far more than about five files, so per `docs/claude.md` it needs your OK before implementation starts.

Source spec: `market-intelligence-agent-architecture.pdf` (6 pages). Sections 1 to 9 were read in full, including the pipeline diagram on page 2. The PDF lives in `~/Downloads`, not in `docs/`; copy it to `docs/market-intelligence-agent-architecture.pdf` so this plan's references resolve.

---

## 0. Summary

The agent builds an outside view of a startup's market and judges its own sources. It is a **deterministic LangGraph pipeline** with **one bounded adaptive edge**: at most one extra, targeted query round, triggered only by the reconciliation engine. No node asks an LLM what runs next.

```
validate_input → classify_category → generate_queries
   ├─▶ collect_search   (Perplexity / Serper / SerpAPI → figures with metadata)  ─┐
   ├─▶ collect_company  (Crunchbase: competitors, funding, category deals)        ├─▶ join
   └─▶ collect_traffic  (SimilarWeb: visits + trend)  [needs competitor list]     ─┘
join → reconcile ──(high variance | thin data) & round==0 & budget ok──▶ targeted_requery → collect_search(round 1) → reconcile
              └─ otherwise ─▶ build_market_size (TAM/SAM/SOM + sanity check)
build_market_size → ┬─▶ map_positioning ─┐
                    └─▶ detect_timing ───┴─▶ assemble_output → persist_trace → END
```

LLMs are used only to **read** text: pulling figures out of snippets, classifying scope, rating site copy, naming competitors and writing the summary. Every number that reaches the output comes from a sourced figure, the input, or a versioned table, and every number is traceable through `raw_trace_id`.

---

## 1. Codebase findings

### 1.1 What exists, and what this agent reuses

| Area | File(s) | Finding | How this agent uses it |
|---|---|---|---|
| Orchestrator | `src/agents/orchestrator.ts` | **Empty** (one comment line). No dispatcher, no aggregation. | Same standalone contract as the other agents: `runMarketIntelligenceAgent(rawInput, options)` imports nothing from the orchestrator. The orchestrator calls it later. |
| Shared subagent schema | `src/types/schema.ts`, `src/types/businessModel.ts` | **No shared schema exists in code.** Each agent declares its own zod output with the same envelope fields (`agent_name`, `status`, `findings`, `confidence`, `source_type`, `sources_used`, `raw_trace_id`). The `source_type` enums differ: AI Visibility uses `verified \| unverified \| mixed`, Business Model uses `verified \| inferred \| benchmark`. | Add `src/types/subagent.ts` with `SubagentEnvelopeSchema` and a `defineSubagentOutput()` helper. This agent uses it; other agents are **not** retrofitted (out of scope, listed as a follow-up). |
| "Financial Forensics" | none | **Does not exist.** The spec's "versioned stage-norms table, same pattern Financial Forensics uses" corresponds to the **Business Model agent's** `BenchmarkProvider` (`src/agents/businessModel/tools/benchmarks.ts`) and `data/benchmarks.example.json`. | `StageNormsProvider` and `CagrTableProvider` copy that pattern: JSON file plus zod schema, `REPLACE…` placeholders rejected, `as_of` staleness warning, no cross-key fallback, warning surfaced as a limitation. |
| AI Visibility graph | `src/agents/aiVisibility/graph/{auditGraph,state,deps}.ts` | Deterministic `StateGraph` + `Annotation.Root`, `last()`/`concat()` reducers, `Send` fan-out, everything injected through `AuditDeps` (`now`, `sleep`, `random`, `logger`, `overrides`) so tests run offline. One conditional re-read edge is the same shape as our one-retry edge. | Same structure: `graph/state.ts`, `graph/deps.ts`, `graph/marketGraph.ts`, node factories `createXNodes(deps)`. |
| Resilience primitives | `src/agents/aiVisibility/providers/runtime.ts` | `RateLimiter`, `CircuitBreaker`, `backoffMs`, `BudgetGuard` (synchronous `reserve` so parallel branches can't overspend), `ResponseCache`/`InMemoryResponseCache`. | Reused as is. Phase 0 moves them to `src/services/resilience/runtime.ts` and leaves a one-line re-export at the old path, so AI Visibility is unchanged. |
| Config pattern | `src/agents/aiVisibility/config.ts` | `DEFAULT_CONFIG` + `resolveConfig(overrides)` (defaults → env → explicit), `mergeDeep`, `DeepPartial`, `assertValid`. | `marketIntelligence/config.ts` follows it exactly. `mergeDeep`/`DeepPartial` move to `src/services/config/merge.ts` with re-exports. |
| Search | `src/agents/aiVisibility/tools/sourceTrace.ts` `createSerpApiSearch` | SerpAPI client; key is kept out of errors and logs. It returns organic results without `date`. | The SerpAPI connector copies its key hygiene and adds `date`, `source` and the `google_trends` engine. `SERPAPI_API_KEY` is already in `.env.example`. |
| Page fetch | `aiVisibility/tools/consistencyAudit.ts` `createPageFetcher` | Bounded HTML fetch (timeout, max bytes, URL safety check). | Reused to read competitor site copy for positioning and to open a figure's source page when the snippet lacks metadata. |
| LLM calls | `src/services/structuredLlm.ts` `invokeStructured`, `src/services/llm.ts` `createHelperModel`, `src/services/gemini.ts` | Structured output with zod, retries, model fallbacks, Gemini key rotation. Helper work can move to Groq with `LLM_HELPER_PROVIDER=groq`. | All LLM steps go through `invokeStructured(createHelperModel(MARKET_INTEL_MODEL))`. No new LLM client. |
| Trace | `src/agents/businessModel/tools/trace.ts` | `traceEvent()`, `TraceStore`, `FileTraceStore` (`TRACE_DIR`, `.traces/` gitignored), `InMemoryTraceStore`. | Reused as is, written to `.traces/market-intelligence/`. Phase 0 moves it to `src/services/persistence/traceStore.ts` with a re-export. |
| Confidence rollup | `businessModel/tools/confidence.ts` `rollupConfidence` | "Half weighted mean, half weakest field", so one strong field can't mask weak ones. | Same rule for section and overall confidence (§7). |
| Tests | `src/tests/**`, `package.json` scripts | `node:test` + `ts-node/register`, fixtures folder, harness with fake providers, `InMemory*` stores, live tests kept separate under `live/`. | `src/tests/marketIntelligence/` with the same layout; scripts `test:market-intel` and `test:market-intel-live`. |
| Constraints | memory and `docs/claude.md` | **Free tiers only**: no paid provider may be the default. No new dependencies without asking. Types live in `src/types/`. | See §4.6. Perplexity, Crunchbase and SimilarWeb are all paid, so each adapter runs only when its key is set, the free path (SerpAPI + Gemini) runs by default, and the output states what was not covered. |

### 1.2 How it plugs into the orchestrator

- **Entry point:** `runMarketIntelligenceAgent(rawInput: unknown, options?: MarketIntelOptions): Promise<MarketIntelligenceOutput>`. It **always resolves** to a schema-valid output, `status: "failed"` included, as `runVisibilityAudit` does.
- **Input:** the orchestrator passes the spec §1 object. The agent validates it with `MarketIntelInputSchema`.
- **Output:** `MarketIntelligenceOutputSchema`, built on the shared envelope.
- **Downstream:** the roadmap (`docs/roadmap-and-research.md`) makes competitor discovery a tool of this agent, and AI Visibility should use its output for comparison queries. `findings.competitive_landscape.competitors[].name` is that hand-off. No AI Visibility change in this work.
- **Standalone:** `npm run market:intel -- input.json`, matching `audit:ai-visibility`. An HTTP route (`POST /api/market-intelligence/runs`) is optional, last, and needs approval (route ownership is still undecided for the advisor too).

---

## 2. Module and file layout

```
src/types/
  subagent.ts                      NEW  shared envelope + defineSubagentOutput()
  marketIntelligence.ts            NEW  every zod schema and TS type for this agent (§3)

src/services/                      Phase 0 moves; old paths keep 1-line re-exports
  resilience/runtime.ts            ← aiVisibility/providers/runtime.ts
  config/merge.ts                  ← mergeDeep / DeepPartial
  persistence/traceStore.ts        ← businessModel/tools/trace.ts

src/agents/marketIntelligence/
  marketIntelligenceAgent.ts       entry: runMarketIntelligenceAgent, makeMarketRunId
  standalone.ts                    CLI: npm run market:intel -- input.json
  config.ts                        MarketIntelConfig, DEFAULT_CONFIG, resolveConfig, assertValid
  graph/
    state.ts                       MarketState (Annotation.Root)
    deps.ts                        MarketIntelDeps, createMarketIntelDeps (injection point)
    marketGraph.ts                 createMarketIntelGraph(deps): nodes + edges + retry edge
    inputNodes.ts                  validate_input, classify_category, generate_queries
    collectNodes.ts                collect_search, collect_company, collect_traffic, targeted_requery
    analysisNodes.ts               reconcile, build_market_size, map_positioning, detect_timing
    outputNodes.ts                 assemble_output, persist_trace
  connectors/
    types.ts                       connector interfaces + ConnectorError
    metered.ts                     MeteredRuntime: cache → budget → breaker → limiter → retry
    cache.ts                       ConnectorCache (memory + file)
    search/serpapi.ts              free default: web search + google_trends
    search/serper.ts               key-gated
    search/perplexity.ts           key-gated (paid)
    company/crunchbase.ts          key-gated (paid)
    company/searchDerived.ts       free fallback: funding/headcount pulled from search results
    traffic/similarweb.ts          key-gated (paid); no free substitute
  templates/
    queryTemplates.ts              per-category-type × intent templates (versioned)
    axisTemplates.ts               per-category-type positioning axes (versioned)
    categoryTypes.ts               keyword map category → CategoryType
  tools/
    queryGenerator.ts              generateQueries(), generateTargetedQueries()
    figureExtraction.ts            LLM: search result → CollectedFigure (+ evidence check)
    categoryClassifier.ts          keyword map, LLM fallback
    competitorDiscovery.ts         LLM: names from results; dedupe/verify vs seed list
    reconciliation/
      metadata.ts                  step a
      yearNormalization.ts         step b
      scopeAlignment.ts            step c (LLM classify + deterministic guard)
      variance.ts                  step d
      independence.ts              publisher/value de-duplication
      reconcile.ts                 runs a→b→c→d, returns ReconciliationResult
      retryPolicy.ts               shouldRetry()
    marketSize/
      population.ts                pick addressable population from PopulationFigures
      pricing.ts                   annualize target_price_point by pricing_model
      samConstraints.ts            SamConstraint resolution
      tamSamSom.ts                 buildMarketSize() + sanity check
    landscape/
      positioning.ts               placeCompetitors()
      siteCopyRater.ts             LLM rating of site copy per axis, with quotes
      trafficTrend.ts              per-competitor growing|flat|declining|null
    timing/
      signals.ts                   search / funding / traffic TrendSignal builders
      classifyTiming.ts            growing | declining | emergent rules
    confidence.ts                  section + overall confidence, status
    summary.ts                     LLM 2–3 sentence summary + deterministic fallback
    trace.ts                       MarketTraceRecorder (typed wrapper over TraceStore)

data/market/
  stage_norms.example.json         format reference, REPLACE placeholders
  category_cagr.example.json       format reference, REPLACE placeholders
  timing_thresholds.json           level cut-offs for funding $ and traffic (versioned)

src/tests/marketIntelligence/      §9
```

### 2.1 Public interfaces (signatures)

```ts
// marketIntelligenceAgent.ts
export function runMarketIntelligenceAgent(rawInput: unknown, options?: MarketIntelOptions): Promise<MarketIntelligenceOutput>;
export function createMarketIntelGraph(deps: MarketIntelDeps): CompiledStateGraph<...>;
export function makeMarketRunId(now?: Date): string;               // "mi_20261217T101500Z_a1b2c3"

// graph/deps.ts
export interface MarketIntelDeps {
  config: MarketIntelConfig;
  search: SearchConnector[];               // ordered by preference; ≥1 or the run fails
  company: CompanyDataConnector | null;    // Crunchbase, else searchDerived
  traffic: TrafficConnector | null;        // SimilarWeb or null
  trends: TrendConnector | null;           // SerpAPI google_trends or null
  pageFetcher: PageFetcher;
  llm: MarketLlmSteps;                     // each step injectable for offline tests
  stageNorms: StageNormsProvider;
  cagrTable: CagrTableProvider;
  runtime: MeteredRuntime;                 // shared limiter/breaker per connector + one BudgetGuard per run
  cache: ConnectorCache;
  traceStore: TraceStore;
  logger: Logger; now: () => Date; sleep: Sleep; random: () => number;
}
export interface MarketIntelOptions extends Partial<Omit<MarketIntelDeps, "config">> {
  config?: DeepPartial<MarketIntelConfig>; runId?: string; model?: BaseChatModel;
}

// LLM steps (each returns validated data; each has a deterministic fallback or a typed failure)
export interface MarketLlmSteps {
  extractFigures(results: SearchResult[], ctx: ExtractionContext): Promise<CollectedFigureCandidate[]>;
  classifyCategory(input: MarketIntelInput): Promise<{ type: CategoryType; rationale: string }>;
  alignScope(figures: NormalizedFigure[], ctx: ScopeContext): Promise<ScopeVerdict[]>;
  discoverCompetitors(results: SearchResult[], seed: string[]): Promise<DiscoveredCompetitor[]>;
  rateSiteCopy(copy: SiteCopy, axes: AxisTemplate): Promise<AxisRating[]>;
  summarize(findings: FindingsDraft): Promise<string>;
}

// pure core (no I/O, unit-tested without mocks)
export function generateQueries(input: MarketIntelInput, type: CategoryType, cfg: MarketIntelConfig): PlannedQuery[];
export function generateTargetedQueries(input: MarketIntelInput, type: CategoryType, reason: RetryReason, cfg: MarketIntelConfig): PlannedQuery[];
export function reconcile(figures: CollectedFigure[], ctx: ReconcileContext): ReconciliationResult;
export function shouldRetry(r: ReconciliationResult, round: 0 | 1, budget: BudgetSnapshot, cfg: MarketIntelConfig): RetryDecision;
export function buildMarketSize(args: MarketSizeArgs): MarketSizeResult;
export function placeCompetitors(args: PositioningArgs): PositioningResult;
export function classifyTiming(signals: TimingSignals, cfg: MarketIntelConfig): TimingResult;
export function scoreConfidence(sections: SectionResults, cfg: MarketIntelConfig): ConfidenceResult;
export function decideStatus(sections: SectionResults, run: RunHealth): { status: Status; reasons: string[] };
```

---

## 3. Data models and validation (all in `src/types/marketIntelligence.ts`)

### 3.1 Input: spec §1, exact field names

```ts
export const STAGES = ["pre_seed", "seed", "series_a", "series_b"] as const;
export const MarketIntelInputSchema = z.object({
  company_id: z.string().trim().min(1),
  stage: z.enum(STAGES),                                // also accepts "Series A" via preprocess normalizeKey()
  category: z.string().trim().min(1),
  icp: z.string().trim().min(1),
  problem_statement: z.string().trim().min(1),
  geography: z.string().trim().min(1),                  // "US", "global", "EU" … normalized to GeoScope
  known_competitors: z.array(z.string().trim().min(1)).max(25).default([]),
  unit_economics: z.object({
    target_price_point: z.number().finite().nonnegative(),
    pricing_model: z.string().trim().min(1),            // normalized to PricingPeriod (§5.4)
  }),
});
```
Validation rules:
- Invalid input sends the run straight to `status: "failed"`, with the zod issues listed in the trace. No connector is called.
- `target_price_point === 0` is **valid but unusable**: TAM can't be built bottom-up, so the market-size section only reports the external range, sets `limitation: "no_price_point"`, and the run is `partial`.
- `known_competitors` is de-duplicated case-insensitively; an empty list is allowed because discovery fills it.

### 3.2 Collection: metadata is enforced at the collection boundary

Spec §9: *"date and methodology captured at collection time, not reconstructed later."* Enforcement:
1. The connector or LLM extractor must return **every metadata key** (each may be `null`), plus a mandatory `source`, `url`, `retrieved_at` and a verbatim `evidence_quote`.
2. `CollectedFigureSchema` is `.strict()`. An object missing a key, or with no source/url/quote, is **rejected at the boundary** and logged as `collection_rejected`. It never enters state.
3. A deterministic **evidence check** confirms the stated value (for example "$4.2 billion", "4.2B", "4,200 million") appears in `evidence_quote`, and that the quote appears in the fetched snippet or page text. This stops the LLM from inventing figures. A failure means rejection.
4. Reconciliation step (a) never calls an LLM to fill in nulls. A `null` there means "not recoverable", so the figure is discarded.

```ts
export const METHODOLOGIES = ["top_down_analyst", "bottom_up_build", "vendor_market_map"] as const;

export const CollectedFigureSchema = z.object({
  figure_id: z.string(),                             // "fig_<round>_<n>"
  kind: z.enum(["market_size", "cagr", "population", "platform_share"]),
  value: z.number().positive(),                      // USD for market_size; count for population; 0..1 for shares
  currency: z.literal("USD").nullable(),             // non-USD figures are converted at collection with a logged rate, or rejected
  value_year: z.number().int().min(1990).max(2050).nullable(),   // the year the value describes (may be a forecast year)
  published_at: z.iso.date().nullable(),             // publish date of the source
  definition: z.string().min(3).nullable(),          // stated market definition, verbatim or close paraphrase
  methodology: z.enum(METHODOLOGIES).nullable(),
  stated_cagr: z.number().min(-0.5).max(2).nullable(),
  geography: z.string().nullable(),
  source: z.object({
    publisher: z.string().min(1),                    // "Grand View Research"
    url: z.url(),
    domain: z.string().min(1),
    connector: z.enum(["perplexity", "serper", "serpapi"]),
    query_id: z.string(),
    retrieved_at: z.iso.datetime(),
  }),
  evidence_quote: z.string().min(10).max(600),
  round: z.union([z.literal(0), z.literal(1)]),
}).strict();
```

### 3.3 The `MarketFigure` the reconciliation engine works on

```ts
// A CollectedFigure that passed step (a): metadata now non-null.
export interface MarketFigure {
  figure_id: string;
  value: number;              // USD
  year: number;               // value_year (falls back to published year only if the quote says "current"/"today"; logged)
  definition: string;
  methodology: Methodology;
  source: string;             // publisher
  url: string;
  published_at: string;
  geography: string | null;
}

export interface NormalizedFigure extends MarketFigure {
  normalized_value: number;   // in target_year USD
  target_year: number;
  cagr_used: number;
  cagr_source: "stated_consensus" | "category_table" | "global_default";
  years_shifted: number;      // negative for forecasts discounted back
  is_projection: boolean;
}

export type ScopeVerdictKind = "aligned" | "broader" | "narrower" | "unrelated";
export interface ScopeVerdict { figure_id: string; verdict: ScopeVerdictKind; rationale: string; method: "llm" | "lexical_guard" }

export type FigureRole = "comparable" | "upper_bound" | "lower_bound" | "excluded";
export interface ReconciledFigure extends NormalizedFigure { scope: ScopeVerdict; role: FigureRole; independence_key: string }

export interface DiscardedFigure { figure_id: string; step: "collection" | "metadata" | "stale" | "scope"; reason: string }
```

### 3.4 Reconciled range

```ts
export type VarianceFlag = "low" | "moderate" | "high";
export interface ReconciledRange {
  low: number | null;                // min of comparable normalized values, always an actual figure's value
  high: number | null;               // max of comparable normalized values, always an actual figure's value
  low_figure_id: string | null;
  high_figure_id: string | null;
  upper_bound: number | null;        // tightest (lowest) upper-bound figure
  lower_bound: number | null;        // highest lower-bound figure
  spread_ratio: number | null;       // max/min over the variance set (comparables ∪ bottom-up TAM)
  variance_flag: VarianceFlag;
  verdict: "consensus" | "contested" | "insufficient_data";
  independent_figure_count: number;  // comparables with distinct independence keys
}
export interface ReconciliationResult {
  figures: ReconciledFigure[]; discarded: DiscardedFigure[]; range: ReconciledRange;
  category_drift: boolean;          // ≥ cfg.drift.min_unrelated_share of metadata-valid figures were "unrelated"/"broader"
  flags: AgentFlag[];
}
```
**Invariant (asserted in `assemble_output`, tested):** `range.low` and `range.high` are each `===` the `normalized_value` of a named figure. No derived midpoint can reach the output.

### 3.5 Market size

```ts
export interface SamConstraint {
  dimension: "geography" | "language" | "pricing_tier" | "platform";
  share: number;                                   // 0 < share ≤ 1
  source: { kind: "figure"; figure_id: string } | { kind: "input" } | { kind: "assumption"; note: string };
}
export interface MarketSizeResult {
  tam: number | null; sam: number | null; som: number | null;
  methodology: "bottom_up";
  population: { value: number; figure_id: string; definition: string; alternatives: string[] } | null;
  annual_price: { value: number; derived_from: string } | null;
  sam_constraints: SamConstraint[];
  capture_rate: { value: number; horizon_years: number; norms_version: string; key: string } | null;
  sanity: "within_external_range" | "below_external_range" | "above_external_range" | "exceeds_upper_bound" | "no_external_range";
  flags: AgentFlag[];
}
```
Rules: `tam = population × annual_price`, `sam = tam × Π(constraint.share)`, `som = sam × capture_rate`. Each step is `null` when an input is missing and the reason is logged; a `null` never becomes `0`. Values are rounded only at output (to 3 significant figures).

### 3.6 Positioning grid

```ts
export type CategoryType = "horizontal_saas" | "vertical_saas" | "marketplace" | "dev_tools" | "unknown";
export interface AxisSignalSpec { signal: "site_copy" | "funding_stage" | "traffic_scale" | "pricing_page"; weight: number }
export interface AxisTemplate { id: string; label: string; low_label: string; high_label: string; signals: AxisSignalSpec[] }
export interface AxisTemplateSet { category_type: CategoryType; version: string; x: AxisTemplate; y: AxisTemplate }

export interface AxisRating { axis_id: string; score: number /*0..1*/; evidence_quote: string; url: string }
export interface CompetitorProfile {
  name: string; origin: "seed" | "discovered";
  funding_stage: string | null; total_raised_usd: number | null; founded_year: number | null; headcount: number | null;
  monthly_visits: number | null; traffic_series: { month: string; visits: number }[] | null;
  site_copy_url: string | null;
}
export interface PlacedCompetitor {
  name: string; position: [number, number] | null;  // 0..1 on each axis; null when < min signals
  funding_stage: string | null;
  traffic_trend: "growing" | "flat" | "declining" | null;   // null = no data, never "flat"
  signal_coverage: number;                                  // share of axis signal weight that had data
}
export interface PositioningResult { axes: [string, string]; template_id: string; competitors: PlacedCompetitor[]; flags: AgentFlag[] }
```
Validation: positions are clamped to [0, 1]; an `AxisRating` without a quote found in the fetched copy is dropped.

### 3.7 Timing signals

```ts
export type Direction = "rising" | "flat" | "falling" | "unknown";
export type Level = "low" | "medium" | "high" | "unknown";
export interface TrendSignal {
  name: "search_interest" | "funding_velocity" | "competitor_traffic";
  direction: Direction; level: Level;
  slope_annualized: number | null;   // e.g. +0.62 = +62 % per year
  window_months: number;             // 12–24
  coverage: number;                  // 0..1 (e.g. share of competitors with traffic data)
  points: { period: string; value: number }[];
  source: string;
}
export interface TimingResult {
  classification: "growing" | "declining" | "emergent" | null;  // null = inconclusive (see §11)
  signals: [TrendSignal, TrendSignal, TrendSignal];
  rule_fired: string; confidence: number; flags: AgentFlag[];
}
```

### 3.8 Output: spec §8 shape on the shared envelope

```ts
// src/types/subagent.ts
export const SUBAGENT_STATUSES = ["success", "partial", "failed"] as const;
export function defineSubagentOutput<N extends string, F extends z.ZodType, S extends z.ZodType>(name: N, findings: F, sourceType: S) {
  return z.object({
    agent_name: z.literal(name), status: z.enum(SUBAGENT_STATUSES), findings,
    confidence: z.number().min(0).max(1), source_type: sourceType,
    sources_used: z.array(z.string()), raw_trace_id: z.string().min(1),
  });
}

// src/types/marketIntelligence.ts
export const MarketIntelligenceOutputSchema = defineSubagentOutput(
  "market_intelligence",
  z.object({
    summary: z.string().min(1),
    tam_sam_som: z.object({
      tam: z.number().nonnegative().nullable(), sam: z.number().nonnegative().nullable(), som: z.number().nonnegative().nullable(),
      methodology: z.literal("bottom_up"),
      external_range: z.tuple([z.number(), z.number()]).nullable(),   // null instead of a fabricated [0,0]
      variance_flag: z.enum(["low", "moderate", "high"]),
      confidence: z.number().min(0).max(1),                            // per-section (spec diagram: "confidence per section")
    }),
    competitive_landscape: z.object({
      positioning_axes: z.tuple([z.string(), z.string()]),
      competitors: z.array(z.object({
        name: z.string(), position: z.tuple([z.number(), z.number()]).nullable(),
        funding_stage: z.string().nullable(),
        traffic_trend: z.enum(["growing", "flat", "declining"]).nullable(),
      })),
      confidence: z.number().min(0).max(1),
    }),
    market_timing: z.object({
      classification: z.enum(["growing", "declining", "emergent"]).nullable(),
      signals: z.array(z.string()).length(3),   // fixed order: search, funding, traffic; "unknown (…)" when missing
      confidence: z.number().min(0).max(1),
    }),
    flags: z.array(AgentFlagSchema),          // contested_market_size, category_definition_drift, …
    limitations: z.array(z.string()),
  }),
  z.enum(["verified", "mixed", "unverified"]),
);
```
**Departures from the PDF contract, each listed in §11:** nullable values in place of `0`/`"flat"` for missing data, plus three additions: per-section `confidence`, `flags` and `limitations`. Every field the spec names keeps its name and type.

`sources_used` lists only connectors that **returned data in this run**, named as the spec writes them: `"Perplexity/Serper"`, `"SerpAPI"`, `"Crunchbase API"`, `"SimilarWeb"`, `"Google Trends (SerpAPI)"`.

---

## 4. Connector design

### 4.1 Interfaces (`connectors/types.ts`)

```ts
export interface SearchResult { url: string; title: string; snippet: string; date: string | null; source: string | null; position: number }
export interface SearchConnector {
  id: "perplexity" | "serper" | "serpapi";
  search(q: PlannedQuery): Promise<SearchResult[]>;
  // Perplexity returns an answer + citations; the adapter maps each citation to a SearchResult and keeps the answer text
  // only as a candidate quote source that must still match a cited page.
}
export interface CompanyDataConnector {
  id: "crunchbase" | "search_derived";
  lookup(name: string): Promise<CompanyRecord | null>;
  categoryDeals(category: string, sinceMonths: number): Promise<DealRecord[] | null>;  // funding velocity
}
export interface TrafficConnector { id: "similarweb"; visits(domain: string, months: number): Promise<TrafficSeries | null> }
export interface TrendConnector { id: "google_trends"; interest(term: string, months: number, geo: string): Promise<TrendPoint[] | null> }
export class ConnectorError extends Error { constructor(msg: string, readonly connector: string, readonly retryable: boolean, readonly httpStatus?: number, readonly retryAfterMs?: number) { super(msg) } }
```

### 4.2 Auth

| Connector | Env var | How it's sent | Notes |
|---|---|---|---|
| SerpAPI (search + `google_trends`) | `SERPAPI_API_KEY` (exists) | query param, as SerpAPI requires | The URL is **never** logged. Trace stores `sha256(normalized query)` plus the engine. |
| Serper | `SERPER_API_KEY` | `X-API-KEY` header | |
| Perplexity | `PERPLEXITY_API_KEY` | `Authorization: Bearer` | Paid, off by default. |
| Crunchbase | `CRUNCHBASE_API_KEY` | `X-cb-user-key` header | Paid. The Basic tier has no funding rounds; check the tier before relying on it (§11). |
| SimilarWeb | `SIMILARWEB_API_KEY` | `api_key` query param | Paid; scrubbed from logs like SerpAPI's. |

A connector whose key is unset is `null` in deps, not an error. Its absence becomes a `limitation` and lowers confidence where it matters. A run with **no** search connector fails at `validate_input` with `no_search_connector`, because without one there is nothing to reconcile and no population count.

### 4.3 Metered runtime (`connectors/metered.ts`)

Every external call goes through one function:

```ts
runtime.call<T>(connectorId, cacheKey, estimateUsd, () => fetchFn()): Promise<CallOutcome<T>>
//  1. cache.get(cacheKey)            → hit: return {cached:true, cost:0}; trace it
//  2. budget.reserve(connectorId, estimateUsd)  → false: return {skipped:"budget"}; trace it
//  3. breaker.canRequest()           → false: return {skipped:"breaker_open"}
//  4. limiter.acquire()              (per-connector RateLimiter, created once per process)
//  5. attempt with AbortSignal.timeout(cfg.timeout_ms)
//     retryable (429, 5xx, timeout, network): sleep(max(retryAfter, backoffMs(attempt))) up to max_retries
//     non-retryable (400/401/403/404): fail fast; 401/403 → open breaker for the run + limitation "auth failed for X"
//  6. budget.settle(estimate, actual); breaker.recordSuccess/Failure; cache.set on success; trace every attempt
```

The **budget is per connector and per run**: `BudgetGuard` is reused, one instance per connector plus one global `cost_cap_usd`. Config:

```ts
connectors: {
  serpapi:    { rpm: 20, concurrency: 2, timeout_ms: 15_000, max_retries: 2, backoff_base_ms: 1_000, breaker: [5, 30_000], cost_per_call_usd: 0, max_calls_per_run: 30 },
  serper:     { …, cost_per_call_usd: 0.001, max_calls_per_run: 30 },
  perplexity: { …, rpm: 20, cost_per_call_usd: 0.005, max_calls_per_run: 15 },
  crunchbase: { …, rpm: 60, cost_per_call_usd: 0.0, max_calls_per_run: 40 },   // price depends on contract; set when known
  similarweb: { …, rpm: 10, cost_per_call_usd: 0.0, max_calls_per_run: 20 },
},
llm:    { max_calls_per_run: 25 },     // free tier, but quota-limited (memory: ~100/day on Groq per model)
budget: { cost_cap_usd: 2, retry_reserve_share: 0.25 },
```
- **Retry reserve:** 25% of each metered connector's call allowance is held back for the single extra round, so the first round can't starve it. If the reserve isn't used it is simply not spent; it is never re-lent to round 0.
- **Hard cap on the extra round:** `max_extra_rounds` is a constant `1`. `assertValid` throws if config sets anything else, and the graph also checks `state.round === 0` before taking the retry edge, so a loop is impossible two ways over.
- Env overrides: `MARKET_INTEL_COST_CAP_USD`, `MARKET_INTEL_MAX_CALLS`.

### 4.4 Caching (`connectors/cache.ts`)

`ConnectorCache` has `get`/`set` with a per-connector TTL. There are two implementations: `InMemoryConnectorCache` (tests) and `FileConnectorCache` (`.cache/market-intel/<connector>/<sha256>.json`; `.cache/` is already gitignored).
- Keys: `connector + engine + normalized(query|domain|company) + geo + window`. They never include the run id, so category-level queries are shared across startups in the same category. That matters most for metered calls.
- TTLs: search 7 d, trends 7 d, Crunchbase 30 d, SimilarWeb 30 d.
- `MARKET_INTEL_CACHE=false` turns the cache off.
- A cached figure keeps its original `retrieved_at`. Reconciliation uses the figure's own `published_at`, so the cache can't make data look fresher than it is.

### 4.5 Mocks and fakes for tests

`src/tests/marketIntelligence/harness.ts`:
- `fakeSearch(script: Record<queryIdOrIntent, SearchResult[]>)`, `fakeCompany(records)`, `fakeTraffic(series | "missing")`, `fakeTrends(points)`. Each fake counts its calls so tests can assert budget and retry behaviour.
- `failingConnector(kind: 429 | 500 | 401 | timeout, times)` exercises the retry and breaker paths with an injected `sleep` (no real waiting).
- `scriptedLlm: Partial<MarketLlmSteps>` gives deterministic extraction, scope verdicts and ratings.
- Connector adapters are tested against **recorded JSON fixtures** with an injected `fetchFn`, as `createSerpApiSearch` already takes one. Tests make no network calls; live tests live under `live/` and use a separate npm script.

### 4.6 Free-tier reality (memory: free models and APIs only)

| Spec source | Default (free) | With a key |
|---|---|---|
| Perplexity / Serper | **SerpAPI** organic results (free tier, ~100 searches a month) + Gemini/Groq extraction | Serper or Perplexity preferred in that order |
| Crunchbase | **`search_derived`**: funding rounds and founding year pulled from press/news snippets, same metadata rules, confidence ×0.7 | Crunchbase API |
| SimilarWeb | **None.** Traffic signals are `unknown`, positioning drops the `traffic_scale` signal, timing confidence drops (spec §9) | SimilarWeb API |
| Search interest (not named as a source in the spec) | SerpAPI `google_trends` engine | n/a |

With the free path, a typical run is about 12–18 SerpAPI calls (round 0) plus up to about 5 (round 1). At ~100 a month that is only about 5–8 runs a month, which needs a decision (§11).

---

## 5. Reconciliation engine

### 5.1 Configuration (`config.reconciliation`)

```ts
reconciliation: {
  low_variance_max_ratio: 2.0,        // spread ≤ 2×      → "low"
  consensus_max_ratio: 3.0,           // 2× < spread ≤ 3× → "moderate" (still a consensus range)
                                      // spread > 3×      → "high" (variance is the finding)
  min_independent_figures: 2,         // spec: "fewer than two independently sourced figures with stated methodology"
  max_figure_age_years: 6,            // older figures compound CAGR error too far → discarded as stale
  max_projection_years: 6,            // forecasts further out than this are discarded
  independence_value_tolerance: 0.05, // same publisher family + value within 5% → same underlying figure
  drift_min_unrelated_share: 0.5,     // ≥ 50% of metadata-valid figures unrelated/broader → category drift flag
  cagr: { min_stated_for_consensus: 2, sane_min: -0.3, sane_max: 1.0, global_default: 0.12 },
  max_extra_rounds: 1,                // asserted === 1
}
```

### 5.2 Pseudocode

```text
function reconcile(collected, ctx /* input, categoryType, targetYear=now().year, cagrTable, llm, bottomUpTam? */):
  discarded = []

  # ---- (a) metadata extraction: no recovery, only checks ----
  valid = []
  for f in collected where f.kind == "market_size":
      missing = [k for k in (value_year, definition, methodology, published_at) if f[k] is null]
      if missing: discarded += {f.id, step:"metadata", reason:"missing " + missing}; continue
      valid += toMarketFigure(f)

  # ---- (b) year normalization ----
  cagr, cagrSource = pickCagr(collected.kind=="cagr" ∪ valid.stated_cagr, ctx)
      # stated_consensus: ≥2 independent stated CAGRs inside [sane_min, sane_max] → their MEDIAN
      #   (a median picks one real stated value; it is not a blend of market sizes)
      # else category_table[categoryType] (versioned file) → else global_default (flag low_cagr_confidence)
  normalized = []
  for f in valid:
      shift = targetYear - f.year
      if shift > max_figure_age_years:        discarded += {f, "stale", "value year " + f.year}; continue
      if -shift > max_projection_years:       discarded += {f, "stale", "projection too far out"}; continue
      nv = f.value * (1 + cagr) ** shift      # shift < 0 discounts a forecast back to targetYear
      normalized += {...f, normalized_value: nv, cagr_used: cagr, cagr_source, years_shifted: shift, is_projection: shift < 0}

  # ---- (c) scope alignment ----
  verdicts = llm.alignScope(normalized, {icp, problem_statement, category, geography})   # one batched call
  verdicts = applyLexicalGuard(verdicts)   # deterministic overrides:
      # geography: figure is "global" but input is "US"           → at least "broader"
      # definition names a parent category from the template's    → "broader"
      #   broader_terms list (e.g. "e-commerce software" for an e-commerce returns tool)
      # LLM unavailable → whole step uses lexical guard only; every verdict ≠ aligned unless overlap ≥ threshold
  for f in normalized:
      role = { aligned: "comparable", broader: "upper_bound", narrower: "lower_bound", unrelated: "excluded" }[verdict]
      f.independence_key = publisherFamily(f.source) + "|" + bucket(f.normalized_value, tolerance)
  if share(verdict in {unrelated, broader}) ≥ drift_min_unrelated_share: flags += category_definition_drift

  # ---- (d) variance computation ----
  comparables = dedupeByIndependenceKey(figures where role == "comparable")   # keep the one with most recent published_at
  varianceSet = comparables.normalized_value ∪ ({bottomUpTam} if present)
  independent = count(comparables)

  if varianceSet.size < 2:
      spread = null; flag = "high"; verdict = "insufficient_data"
  else:
      spread = max(varianceSet) / min(varianceSet)
      flag   = spread ≤ low_variance_max_ratio ? "low" : spread ≤ consensus_max_ratio ? "moderate" : "high"
      verdict = flag == "high" ? "contested" : "consensus"

  range.low/high   = comparables.empty ? null : (min, max) of comparables.normalized_value  # endpoints ARE figures
  range.upper_bound = min(upper_bound figures)  or null
  range.lower_bound = max(lower_bound figures)  or null
  if range.high and upper_bound and range.high > upper_bound * 1.05: flags += comparable_exceeds_upper_bound
  if verdict == "contested": flags += contested_market_size {spread, low_figure, high_figure}
  # No mean, midpoint or weighted blend of market-size values exists anywhere in this module.
  return {figures, discarded, range, flags, category_drift}
```

Bottom-up TAM is in the variance set but **not** in `independent_figure_count`: the thin-data rule is about external sourcing. The first reconcile pass runs before `build_market_size`, so the graph runs `variance.ts` again (cheap and pure) once the bottom-up TAM exists. The retry decision uses pass 1; the final verdict uses pass 2.

### 5.3 The single retry trigger (`retryPolicy.ts`)

```text
function shouldRetry(result, round, budget, cfg):
  if round != 0:                          return {retry: false, reason: "cap_reached"}       # hard cap
  thin = result.range.independent_figure_count < cfg.min_independent_figures
  high = result.range.variance_flag == "high"
  if not (thin or high):                  return {retry: false}
  if budget.searchCallsRemaining(reserve) < cfg.targeted_query_count:
                                          return {retry: false, reason: "budget"}            # logged + limitation
  return {retry: true, reason: thin ? "thin_data" : "high_variance"}

targeted queries (generateTargetedQueries), at most cfg.targeted_query_count = 4, search connectors only:
  thin_data     → "{icp} number of companies {geography} {year}", "{category} market size {current_year} bottom-up"
  high_variance → "{category} market size {current_year}", "{category} serviceable market {icp} methodology"
  + one query per contested endpoint: "{publisher of high figure} {category} market definition"
```
After round 1, `reconcile` runs **again on the union** of round 0 and round 1 figures, and the graph routes to `build_market_size` **unconditionally**. If variance is still high or data still thin, it becomes the `market_size_contested` / `market_size_thin_data` flag. That is the reported finding, not a failure.

### 5.4 TAM/SAM/SOM builder

```text
population   = pickPopulation(figures.kind=="population")     # same metadata + scope rules as market figures;
                                                               # prefer aligned scope, then the most recent; alternatives kept
                                                               # as {min,max} in the trace. Never averaged.
annual_price = annualize(target_price_point, pricing_model)    # "monthly"/"per month"/"/mo" ×12; "annual"/"yearly" ×1;
                                                               # "per seat" → needs seats → null + limitation;
                                                               # usage/transaction based → null + limitation
TAM = population × annual_price
SAM = TAM × Π shares    # geography: 1.0 if the population count is already geo-scoped, else a sourced share;
                        # platform/language/pricing tier: from "platform_share" figures with metadata, else not applied
                        # and flagged sam_unconstrained (SAM = TAM, confidence penalty)
SOM = SAM × stageNorms.capture(stage, switching_cost(categoryType), horizon_years = cfg.som_horizon_years (3))
sanity vs reconciled range (pass 2): within / below (TAM < low ÷ consensus_max_ratio) / above / exceeds_upper_bound
```
Worked-example fixture: 45,000 × $12,000 = **$540,000,000**; × 0.60 = **$324,000,000**; × 0.02 = **$6,480,000**, shown as **$6.5M**.

---

## 6. Templates and config

| Artifact | Lives in | Format | Versioning |
|---|---|---|---|
| Query templates | `src/agents/marketIntelligence/templates/queryTemplates.ts` | `QueryTemplate { id, intent: "market_sizing"\|"competitor_discovery"\|"timing", category_types: CategoryType[]\|"*", text }` with `{category}`, `{icp}`, `{geography}`, `{current_year}`, `{problem}`, `{competitor}` placeholders. About 4 sizing, 3 discovery and 2 timing templates per type. Free-form queries aren't possible because the generator only fills templates. | `QUERY_TEMPLATES_VERSION = "2026-12-1"`, recorded in the trace |
| Targeted (retry) templates | same file, `intent: "targeted_bottom_up" \| "targeted_recent"` | as above | same constant |
| Category type keyword map | `templates/categoryTypes.ts` | `Record<CategoryType, string[]>` (e.g. `dev_tools: ["api", "sdk", "developer", "devops", "observability"]`). No match → one LLM classification → `"unknown"` | in code, with tests |
| Axis templates | `templates/axisTemplates.ts` | `AxisTemplateSet` per CategoryType, from spec §7: horizontal SaaS: price tier × feature breadth; vertical SaaS: vertical depth × workflow breadth; marketplace: supply × demand concentration; dev tools: self-serve/PLG × enterprise/sales-led (one axis plus a funding/traffic maturity axis, since the spec gives one pair). `unknown` falls back to price tier × self-serve vs enterprise, with flag `axis_template_fallback`. | `AXIS_TEMPLATES_VERSION` |
| CAGR table | `data/market/category_cagr.json` (gitignored like `benchmarks.json`? see §11) + `category_cagr.example.json` committed | `{ version, as_of, entries: [{ category_type, cagr, low, high, source, as_of }] }`. Loaded by `CagrTableProvider` (BenchmarkProvider pattern; `REPLACE` entries ignored, stale after 365 d → flag) | `version` field + file path in the trace |
| Stage-norms table | `data/market/stage_norms.json` + `.example.json` | `{ version, as_of, entries: [{ stage, switching_cost: "low"\|"moderate"\|"high", horizon_years, capture_rate, low, high, source, as_of }] }`. Lookup by exact key, no cross-stage fallback (same honesty rule as Business Model). The test fixture holds `seed/moderate/3 → 0.02` labelled `"TEST FIXTURE – not market data"`. | `version` in the trace; `norms_version` in `MarketSizeResult` |
| Switching cost per category type | `config.ts` `switching_cost_by_category_type` | e.g. `horizontal_saas: "moderate"`, `dev_tools: "high"` | config, overridable |
| Timing thresholds | `data/market/timing_thresholds.json` | `{ version, steep_slope_annualized: 0.5, rising_min: 0.1, falling_max: -0.1, funding_usd_levels: [low_max, high_min], traffic_levels: [low_max, high_min] }` | `version` |
| Tunables | `src/agents/marketIntelligence/config.ts` | `MarketIntelConfig` + `resolveConfig()` + `assertValid()` (thresholds ordered, `max_extra_rounds === 1`, weights sum > 0) | `CONFIG_VERSION` in the trace |

The CAGR and stage-norms values must come from real, cited sources. The plan only ships the format and test fixtures, the same choice made for `data/benchmarks.json` (§11).

---

## 7. Confidence scoring and status

All of this is deterministic and lives in `tools/confidence.ts`. The LLM never rates confidence. Each section uses the Business Model rollup rule: `0.5 × weighted mean + 0.5 × min(component)`, so one weak input can't be hidden by strong ones.

### 7.1 Market size (`tam_sam_som.confidence`)
| Component | Value |
|---|---|
| population source | aligned scope 0.9 · narrower/broader 0.5 · none 0 |
| price | annualized from input 0.9 · unusable 0 |
| SAM constraints | all sourced 0.9 · some assumed 0.6 · `sam_unconstrained` 0.4 |
| capture rate | norms hit, fresh 0.8 · stale 0.6 · missing 0 (SOM null) |
| external check | low 1.0 · moderate 0.75 · high 0.45 · insufficient 0.3 |
| penalties | `category_definition_drift` ×0.8 · `global_default` CAGR ×0.9 · search_derived only ×0.9 |

### 7.2 Competitive landscape
`placed_share` (competitors with a non-null position ÷ all) × mean `signal_coverage`, ×0.8 on `axis_template_fallback`. With fewer than 2 placed competitors the cap is 0.3.

### 7.3 Market timing
`known = signals with direction ≠ unknown`. Then `base = known / 3 × mean(coverage of known)`, ×0.7 if the signals disagree (one rising, one falling), and 0 when `classification === null`. **Missing traffic makes that signal `unknown`, which lowers `known`. It is never treated as flat** (spec §9).

### 7.4 Overall `confidence`
Weights `{ tam_sam_som: 0.5, competitive_landscape: 0.25, market_timing: 0.25 }` with the same half-weighted, half-min rule. ×0.9 if the budget cap was hit, ×0.9 if a configured connector failed authentication.

### 7.5 Status
| Status | When |
|---|---|
| `failed` | invalid input; no search connector configured; **or** no bottom-up TAM **and** no reconciled external figure (nothing to say about size); **or** an unexpected graph error (caught in the entry point, as in `runVisibilityAudit`). |
| `partial` | the run produced a usable answer but any of these hold: TAM, SAM or SOM is `null`; `external_range` is null; fewer than 2 competitors placed; timing `classification === null`; a configured connector failed, tripped its breaker or hit its budget; an LLM step fell back; norms or CAGR table missing. |
| `success` | none of the above. **High variance after the retry is still `success`**: the spec treats contested sizing as the finding, not a defect. |

`source_type`: `"verified"` when every number in `findings` traces to a sourced figure, a connector record or the input. `"mixed"` when any placement used LLM site-copy ratings or any SAM/SOM factor is an assumption or comes from a default table. `"unverified"` when only `search_derived` data and defaults were available.

---

## 8. Tracing and observability

`raw_trace_id` = the run id (`mi_<UTC stamp>_<6 hex>`). `FileTraceStore` (moved, §1) writes `.traces/market-intelligence/<id>.json`. A Mongo store can replace it later behind the same `TraceStore` interface. `MarketTraceRecorder` adds typed event helpers so nodes can't log free-form blobs.

Events (each has `ts`, `stage`, `message`, `data`):
1. **run**: input hash, normalized input (no secrets), versions (`CONFIG_VERSION`, query/axis template versions, CAGR/norms/timing table versions and file paths), enabled connectors and models, target year.
2. **category**: keyword hits or LLM classification with its rationale; the chosen `CategoryType`.
3. **query** (one per planned query): `query_id`, round, intent, template_id, rendered text, connectors targeted.
4. **call** (one per attempt): connector, `sha256(cache key)` (never the URL with a key), cached?, attempt #, http status, latency, estimated and actual cost, skipped reason (budget, breaker).
5. **collected / collection_rejected**: every candidate figure with evidence quote, url, publisher, published_at, and the reason it was rejected (zod path, evidence check).
6. **reconcile.step_a/b/c/d**: per figure: discarded reason, or `{normalized_value, cagr_used, cagr_source, years_shifted}`, scope verdict + rationale + method, role, independence key. Then the variance set, spread ratio, thresholds used and the verdict.
7. **retry_decision**: triggered or not, reason, budget remaining, the targeted queries.
8. **market_size**: each factor with its provenance (figure id, input, norms key/version), each intermediate value, the sanity verdict.
9. **positioning**: template chosen, per competitor every signal value + source + rating quote, weights renormalized, final position.
10. **timing**: each signal's raw points, slope, level, coverage, and the classification rule that fired.
11. **confidence/status**: each component value and the status reasons.
12. **output**: the final zod-validated output, plus `output_schema_ok`.

A cost line (`calls by connector`, `cached`, `usd`, `cap_hit`) is also written to the trace summary, like AI Visibility's `run_stats`.

---

## 9. Test plan (`src/tests/marketIntelligence/`, `node:test`)

Scripts: `test:market-intel` → `node --require ts-node/register --test src/tests/marketIntelligence/*.test.ts`; `test:market-intel-live` for `live/`.

| File | Cases |
|---|---|
| `schemas.test.ts` | Input accepts the spec §1 example; rejects a bad stage or a negative price; `CollectedFigureSchema` rejects a figure with no url/quote or a missing key; the output parses the spec §8 example with nulls/extensions; `defineSubagentOutput` envelope. |
| `queryGenerator.test.ts` | Only template ids appear (no free-form); all three intents present; per-category-type selection; placeholders filled; targeted queries ≤ `targeted_query_count`; deterministic for the same input. |
| `figureExtraction.test.ts` | Evidence check: a value missing from the quote → rejected; a quote missing from the snippet → rejected; "4.2 billion" = "$4,200M"; non-USD without a rate → rejected. |
| `reconciliation.metadata.test.ts` | **No metadata:** a figure without year/definition/methodology is discarded with the right reason; reconciliation never calls the LLM to fill it in (spy). |
| `reconciliation.year.test.ts` | **Stale years:** a 2021 $1.0B figure with 10% CAGR → 2026 $1.61B; a figure older than `max_figure_age_years` is discarded; a 2030 forecast is discounted back; CAGR choice: stated consensus (median of ≥2) → table → global default + flag. |
| `reconciliation.scope.test.ts` | **Broad scope:** global figure vs US ICP → upper_bound even if the LLM says aligned (lexical guard); upper bound excluded from the spread ratio; `comparable_exceeds_upper_bound` flag; ≥50% unrelated → `category_definition_drift`; LLM failure → lexical-only path. |
| `reconciliation.variance.test.ts` | **Never average:** bottom-up $500M vs a comparable top-down $8B → `variance_flag: "high"`, `verdict: "contested"`, `external_range` endpoints are exactly the input figures, and **no output field equals $4.25B** (also asserted: no number in the output lies strictly between the two except values traced to a figure). Clustering: 1.0B/1.4B → low; 1.0B/2.6B → moderate; 1.0B/3.5B → high. Independence: two articles citing the same report count once. |
| `retryPolicy.test.ts` | **Thin data → one retry → flag:** 1 independent figure → retry=true (round 0); round 1 → never retries; budget too low → no retry + limitation. Config with `max_extra_rounds: 2` → `assertValid` throws. |
| `tamSamSom.test.ts` | **Worked example:** 45,000 × $12,000 = $540M; SAM $324M at 0.6; SOM $6.48M (displays 6.5M) with the fixture norms. Monthly price ×12; per-seat → null + limitation; missing norms → SOM null; sanity verdicts above/below/within/exceeds_upper_bound; bottom-up is never blended with the external range. |
| `positioning.test.ts` | Axis template chosen per category type (four types + unknown fallback); signals renormalized when traffic is missing; a rating without a matching quote is dropped; position null below the minimum signals; `traffic_trend` is null (not flat) without data. |
| `timing.test.ts` | **Emergent vs growing:** all levels low + 2 signals ≥ steep slope → emergent; high levels + rising → growing; the same slopes at high levels must **not** be emergent. Two falling → declining. **Missing traffic:** that signal is unknown, confidence lower than with flat traffic present, and classification still possible from the other two. One known signal → null + `timing_inconclusive`. |
| `confidence.test.ts` | Each section formula; weak component caps the section; status matrix (failed/partial/success cases from §7.5); high variance alone stays `success`. |
| `connectors.test.ts` | Each adapter against recorded JSON via an injected `fetchFn`; key never appears in errors or trace; 429 with Retry-After → waits (fake sleep) then succeeds; 401 → no retry, breaker open, limitation; budget cap → skipped calls counted; cache hit → zero calls and cost. |
| `graph.e2e.test.ts` | **End to end with mocked connectors** (harness): (1) happy path, worked-example fixture world → `success`, output parses, trace written with every event type; (2) thin data → exactly **one** extra search round (fake counts calls: round-1 calls ≤ 4; no extra Crunchbase/SimilarWeb calls) → flag; (3) contested ($500M vs $8B) → `success` + `contested_market_size`; (4) no SimilarWeb → `partial`, timing confidence lower, `sources_used` excludes SimilarWeb; (5) invalid input → `failed`, zero connector calls; (6) every connector throws → `failed`, still schema-valid. |
| `live/marketIntel.live.test.ts` | Optional, real SerpAPI + Gemini, one known category; checks shape and that every number has a trace entry. Not in CI. |

Fixtures: `fixtures/worldWorkedExample.ts` (search results whose snippets contain the 45,000 count, the 60% platform share, two analyst figures), `fixtures/stage_norms.test.json`, `fixtures/category_cagr.test.json`, `fixtures/recorded/*.json` (connector responses).

---

## 10. Phased implementation

Each phase is one reviewable PR-sized change. "Done" always includes `npm run typecheck` clean and all existing test scripts still green.

| # | Milestone | Contents | Definition of done |
|---|---|---|---|
| 0 | Shared groundwork | `src/types/subagent.ts`; move `runtime.ts`, `mergeDeep`, `trace.ts` to `src/services/…` with re-exports at the old paths | No behaviour change; AI Visibility and Business Model suites pass unchanged; the envelope has a schema test. |
| 1 | Types, config, tables | `types/marketIntelligence.ts`, `config.ts` with `assertValid`, `data/market/*.example.json`, test fixtures, providers for norms/CAGR/thresholds | `schemas.test.ts` + provider tests pass; `REPLACE` rows ignored; `max_extra_rounds ≠ 1` throws. |
| 2 | Pure core | reconciliation (a–d, independence, retry policy), TAM/SAM/SOM builder, confidence, status | All reconciliation, retryPolicy, tamSamSom and confidence tests pass, **including the worked example and the never-average test**; the module exports no averaging helper. |
| 3 | Connectors + metered runtime | `connectors/*`, cache, metered runtime, recorded fixtures, harness fakes | `connectors.test.ts` passes; keys never logged; budget, breaker and retry covered. |
| 4 | Collection | query templates + generator, category classifier, figure extraction (LLM + evidence check), competitor discovery | Generator/extraction/category tests pass; extraction runs against scripted LLM output. |
| 5 | Landscape + timing | axis templates, site-copy rater, positioning, traffic trend, timing signals + classifier | positioning and timing tests pass, including emergent vs growing and missing traffic. |
| 6 | Graph + output | state, deps, nodes, retry edge, assemble (with range invariant), summary + fallback, trace persistence, entry point | `graph.e2e.test.ts` (6 scenarios) passes; every output parses; trace contains all event types. |
| 7 | Packaging | `standalone.ts`, `package.json` scripts, `.env.example` keys (`SERPER_API_KEY`, `PERPLEXITY_API_KEY`, `CRUNCHBASE_API_KEY`, `SIMILARWEB_API_KEY`, `MARKET_INTEL_*`), docs | Live smoke run on SerpAPI + Gemini succeeds or degrades to `partial` with clear limitations; README section. |
| 8 (optional, needs OK) | HTTP route | `src/routes/marketIntelligenceRoutes.ts`, mounted in `mainRoutes.ts` | Route test with in-memory deps; same auth caveat as the advisor routes. |

---

## 11. Open questions and assumptions

**Need a decision**
1. **Paid sources vs the free-only rule.** Perplexity, Crunchbase and SimilarWeb are paid. The plan builds them behind keys and runs on SerpAPI + Gemini by default. Is any budget available? Without SimilarWeb there is **never** a traffic signal, so timing always runs on two signals at most.
2. **SerpAPI quota.** The free tier (~100 searches a month) covers about 5–8 runs. Should we add Serper (2,500 free queries one-off) as the default search, or accept the limit?
3. **Where the addressable-population count comes from.** The spec says "pulled via the search connector". The plan extracts it from search results under the same metadata rules. Alternatives: an orchestrator-supplied `addressable_population` input field (founder-stated, tagged as such), or a census/registry dataset. Which?
4. **Real values for the stage-norms and category-CAGR tables.** The plan ships formats and fixtures only (same choice as `data/benchmarks.json`). Who sources them? Until they exist, **SOM is always null and runs are `partial`**.
5. **Contract departures.** Is it OK to (a) use `null` instead of `0`/`[0,0]`/`"flat"` for missing data, (b) add per-section `confidence`, `flags` and `limitations`, (c) allow `classification: null` (inconclusive)? The alternative is an extra enum value (`"inconclusive"`, `"unknown"`).
6. **Shared envelope.** There is no shared subagent schema in code, and the existing agents disagree on `source_type`. Adopt `verified | mixed | unverified` for this agent and retrofit the others later as a separate change?
7. **Startup's own position on the grid.** The spec says positioning shows "where the company sits", but the output contract lists only competitors. Add `subject_position`?
8. **Route.** Ship an HTTP route now or wait for the orchestrator?

**Assumptions (made explicit, can be changed in config)**
- Variance thresholds: ≤2× low, ≤3× moderate (consensus), >3× high. Fewer than 2 values in the variance set → `high` + `insufficient_data`, because no consensus can be claimed.
- Bottom-up TAM is a member of the variance set but does not count toward "independently sourced figures".
- "Narrower" figures become lower bounds; "unrelated" are excluded. The spec only defines the broad → upper-bound rule.
- Figures older than 6 years, or forecasts more than 6 years out, are discarded rather than normalized.
- CAGR source order: median of ≥2 independently stated CAGRs → category table → global default 12% (flagged).
- `target_price_point` is per customer per `pricing_model` period. Per-seat and usage-based pricing can't be annualized without more input, so TAM is null.
- SOM horizon defaults to 3 years. Switching cost comes from the category type unless the orchestrator provides it.
- Timing: "steep" = ≥50% annualized slope; "rising" ≥ +10%; "falling" ≤ −10%. Search-interest level is unknown (Google Trends is relative), so "emergent" rests on the funding and traffic levels.
- Competitor cap: seed list + up to 5 discovered, 10 total. Discovered names need a company record (Crunchbase or search-derived) before they're kept.
- Currency: USD only. Other currencies are converted at collection with a logged rate, or rejected.
- Year normalization target = current year from `deps.now()`.

**Out of scope (follow-ups)**
- Retrofitting AI Visibility and Business Model onto `defineSubagentOutput`.
- Feeding discovered competitors into AI Visibility's comparison queries.
- A Mongo-backed `TraceStore` and `ConnectorCache`.
