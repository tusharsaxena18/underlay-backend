# Plan: Founder DNA Agent

Status: **phases 0–6 implemented** on branch `yuvika/founderDNA` (`src/agents/founderDna/`, `src/types/founderDna.ts`, tests in `src/tests/founderDna/`). Phase 7 (HTTP route and orchestrator wiring) is not built. Where the build differs from the plan below, §15 says so.

Source spec: `founder-dna-agent-architecture.md (1).pdf` (9 pages, sections 1 to 7, including the pipeline diagram on pages 3 to 5). Copy it to `docs/founder-dna-agent-architecture.pdf` so this plan's references resolve.

This is the agent [roadmap-and-research.md](roadmap-and-research.md) calls **Founder Background** ("Keep, with limits"). The spec names it Founder DNA, and so does this doc.

---

## 0. Summary

The agent checks what a startup says about its founders against public records, per founder. Its main risk is **identity resolution**: finding the wrong person with the same name. If that happens, every later finding (exit history, adverse news, archetype) describes someone else and still looks confident. So identity resolution is a **hard gate**, and every confidence score after it inherits the gate's confidence.

It is a **deterministic LangGraph pipeline** with **one bounded re-query**: when the adverse-news scan gets a hit, one targeted pass confirms the hit is about the same person before it can become a flag. No node asks an LLM what runs next, and there is no ReAct loop.

```
validateInput → Send(one per founder) → evaluateFounder (founder subgraph) → joinFounders
             → scoreTeam → assembleOutput → persistTrace → END

founder subgraph
START ─┬─▶ extractClaims           (LLM: claimed_background → atomic claims)
       └─▶ resolveIdentity          (direct_url | disambiguation) ─▶ identityGate
identityGate ── resolved ──────────▶ collectProfile ‖ collectNews ‖ collectX ‖ collectPitchBook ─▶ normalizeRecord
             └─ ambiguous/unresolved ▶ markUnresolved  (claims → unverifiable, adverse scan skipped)
[normalizeRecord + extractClaims] ─▶ crossReferenceClaims ‖ analyzeTimeline ‖ scanAdverseNews ‖ classifyArchetype
scanAdverseNews ── hit ─▶ reconfirmAdverseHit (exactly one pass) ─┐
                 └ no hit ────────────────────────────────────────┴─▶ scoreFounder → END
markUnresolved ─▶ scoreFounder
```

LLMs are used only to **read** text:
- splitting the founder's background into claims
- structuring search snippets into experience entries
- deciding whether a news article is about this person, and what kind of news it is
- judging industry overlap for `domain_expert`
- writing the summary

Identity scores, claim verdicts, timeline gaps, archetype rules, confidence and status are all deterministic code.

---

## 1. Codebase findings

### 1.1 What exists, and what this agent reuses

Everything is reused **where it lives today**. Moving shared helpers into `src/services/` is a follow-up (§14), not part of this work, so no other agent changes.

| Area | File(s) | Finding | How this agent uses it |
|---|---|---|---|
| Orchestrator | `src/agents/orchestrator.ts` | One comment line. No dispatcher, no aggregation. | Standalone contract like the other agents: `runFounderDnaAgent(rawInput, options)`. The orchestrator calls it later. |
| Shared subagent schema | `src/types/businessModel.ts`, `src/types/aiVisibility.ts`, `src/types/traction.ts` | **No shared envelope in code.** Business Model declares `agent_name`, `status`, `findings`, `confidence`, `source_type` (`verified \| inferred \| benchmark`), `sources_used`, `raw_trace_id`. Traction uses a different shape. | `FounderDnaOutputSchema` declares the same envelope fields with the spec's `source_type: verified \| inferred`. |
| LLM calls | `src/services/structuredLlm.ts` `invokeStructured`; `src/services/gemini.ts` `createGeminiModel`, `DEFAULT_GEMINI_MODEL` | Structured output validated with zod, retries, model fallbacks, Gemini key rotation. `docs/CONVENTIONS.md` makes these the only allowed LLM entry points. | Every LLM step is `invokeStructured(createGeminiModel(FOUNDER_DNA_TEXT_MODEL), Schema, name, content)`. No new LLM client. |
| Trace | `src/agents/businessModel/tools/trace.ts` | `traceEvent()`, `TraceStore`, `FileTraceStore` (`TRACE_DIR`, default `.traces/`), `InMemoryTraceStore`. | Reused as is. Files go to `TRACE_DIR/founder-dna/`. What may be written is restricted (§11). |
| Confidence rollup | `src/agents/businessModel/tools/confidence.ts` `rollupConfidence`, `round` | "Half weighted mean, half weakest field", so one strong field cannot mask weak ones. | Same rule across founders for agent confidence (§10). `round` is imported. |
| Resilience | `src/agents/aiVisibility/providers/runtime.ts` | `RateLimiter`, `CircuitBreaker`, `backoffMs`, `BudgetGuard` (synchronous `reserve`, so parallel branches can't overspend). | One limiter and breaker per connector. One `BudgetGuard` per run caps total external calls. |
| Page fetch | `src/agents/aiVisibility/tools/consistencyAudit.ts` `createPageFetcher`, `isFetchableUrl` | Bounded HTML fetch with a URL safety check. `createPageFetcher` takes the whole `VisibilityConfig` (it reads only `surfaces.fetch_timeout_ms` and `surfaces.max_bytes`). | `isFetchableUrl` is imported. The fetcher is built from `resolveConfig()` of AI Visibility, so no AI Visibility code changes. Used for the startup's team page and to read news articles at reconfirmation. |
| Text helpers | `src/agents/aiVisibility/tools/text.ts` | `normalizeWhitespace`, `tokenize`, `dice`, `escapeRegExp`, `domainOf`. | Name and company matching (§4, §6). |
| Search | `src/agents/traction/tools/searxng.ts`, `docker-compose.yml` | Self-hosted SearXNG (`SEARXNG_URL`, free). The existing `checkSearXng` only returns a domain's rank for a keyword. | New generic client `connectors/searxng.ts`: `search(query, { categories: "general" \| "news", page })` returning `{ title, url, snippet, published_at }`. Same timeout and JSON handling as Traction's. |
| LinkedIn | `src/agents/traction/tools/linkedin.ts`, `apify-client` dependency | Apify actor for **company** pages, `APIFY_TOKEN`. | `connectors/apifyProfile.ts` uses a **person profile** actor through the same client. The actor id comes from env (§5). |
| Config | `src/agents/aiVisibility/config.ts` | `DEFAULT_CONFIG` + `resolveConfig(overrides)` (defaults → env → explicit), `DeepPartial`. | `founderDna/config.ts` follows the same pattern. |
| Graph conventions | `docs/CONVENTIONS.md`, `src/agents/traction/tractionAgent.ts`, `src/agents/aiVisibility/graph/` | `Annotation.Root` state, nodes as `(state) => Promise<Update>`, parallel fan-out, tools never throw, `fatalError` skips to output, output parsed before return. AI Visibility injects everything through `deps` for offline tests and uses `Send` fan-out. | Same. `Send` per founder, then a compiled founder subgraph per founder. |
| Tests | `src/tests/**`, `package.json` | `node:test` + `ts-node/register`. Offline unit tests; live tests separate and skipped without keys. | `src/tests/founderDna/` with the same layout (§12). |

### 1.2 Constraints that shape the design

- **Free tiers only.** No paid provider may be the default. Gemini's free tier is the only LLM, and Search grounding is not available on the free key. So all public evidence comes from search and page fetches, never from the model's own knowledge.
- **The roadmap's limits for this agent:** use only founder-provided information plus public professional records. Never infer age, gender or background (§9.3).
- **Investor audience:** output must be neutral and calibrated. Here that matters most for adverse news and timeline gaps, where a wrong or loaded statement about a real person is a liability (spec §6, §7).

### 1.3 How it plugs into the orchestrator

- **Entry:** `runFounderDnaAgent(rawInput: unknown, options?: FounderDnaOptions): Promise<FounderDnaOutput>`. It **always resolves** to a schema-valid output, `status: "failed"` included.
- **Input:** the spec's contract (§3.1), validated by `FounderDnaInputSchema`.
- **Downstream:** Risk & Consistency reads `findings.flags` and the per-founder `claims_checked`. The roadmap plans a shared claim-verification tool. `crossReference.ts` is written as a pure function over `(Claim, FounderRecord)` so it can move there later.
- **Standalone:** `npm run founder:dna -- input.json`, matching `audit:ai-visibility`.

---

## 2. Module and file layout

```
src/types/
  founderDna.ts                    NEW  every zod schema and TS type for this agent (§3)

src/agents/founderDna/
  founderDnaAgent.ts               runFounderDnaAgent, createFounderDnaGraph, makeFounderRunId
  standalone.ts                    CLI: npm run founder:dna -- input.json
  config.ts                        FounderDnaConfig, DEFAULT_CONFIG, resolveConfig
  graph/
    state.ts                       TeamState and FounderState (Annotation.Root)
    deps.ts                        FounderDnaDeps, createFounderDnaDeps (injection point)
    teamGraph.ts                   validateInput → Send per founder → joinFounders → scoreTeam → assemble → persist
    founderGraph.ts                founder subgraph: gate, fan-outs, reconfirm edge
    nodes.ts                       node factories createXNodes(deps)
  connectors/
    types.ts                       SearchConnector, ProfileConnector, NewsConnector, SourceStatus, ConnectorError
    metered.ts                     wraps a connector: budget → breaker → limiter → timeout → retry
    searxng.ts                     free default: web + news search
    apifyProfile.ts                key-gated: LinkedIn person profile via Apify
    rapidApiProfile.ts             key-gated alternative LinkedIn adapter (only if chosen, §14 Q1)
    xSearch.ts                     X API if keyed, else SearXNG `site:x.com`
    pitchbook.ts                   key-gated (licensed only); absent by default
  tools/
    identity/
      candidates.ts                build disambiguation queries, collect candidate profiles
      signals.ts                   compute each identity signal with its evidence
      scoreIdentity.ts             weighted score, margin rule, gate decision
    claimExtractor.ts              LLM: claimed_background → Claim[]
    recordNormalizer.ts            profile / snippets → FounderRecord (LLM only for unstructured text)
    crossReference.ts              Claim × FounderRecord → ClaimCheck (deterministic)
    timelineGaps.ts                gaps in dated experience entries
    adverseNews.ts                 scan queries, relevance read, reconfirmation
    archetype.ts                   precedence rules + LLM industry-overlap read
    confidence.ts                  founder and agent confidence, status, source_type
    summary.ts                     LLM 1–3 sentence summary + deterministic fallback
    wording.ts                     fixed neutral phrasings for gaps, unverifiable claims, adverse hits

src/tests/founderDna/              §12
```

### 2.1 Public interfaces

```ts
// founderDnaAgent.ts
export function runFounderDnaAgent(rawInput: unknown, options?: FounderDnaOptions): Promise<FounderDnaOutput>;
export function createFounderDnaGraph(deps: FounderDnaDeps): CompiledStateGraph<...>;
export function makeFounderRunId(now?: Date): string;            // "fd_20261217T101500Z_a1b2c3"

// graph/deps.ts
export interface FounderDnaDeps {
  config: FounderDnaConfig;
  search: SearchConnector | null;          // SearXNG; null → run fails (no evidence source at all)
  profile: ProfileConnector | null;        // Apify (or RapidAPI); null → snippets only
  news: NewsConnector | null;              // SearXNG news category
  x: XConnector | null;
  pitchbook: PitchBookConnector | null;    // null unless licensed
  pageFetcher: PageFetcher;
  llm: FounderLlmSteps;                    // extractClaims, structureSnippets, readArticle, industryOverlap, summary
  traceStore: TraceStore;
  budget: BudgetGuard;
  now: () => Date;
  logger: Pick<Console, "info" | "warn">;
}
```

---

## 3. Data models (all in `src/types/founderDna.ts`)

### 3.1 Input

The spec's contract, plus optional fields that make disambiguation possible without a LinkedIn URL. They are **additions, flagged in §14 Q3**, and none is required.

```ts
FounderDnaInputSchema = z.object({
  startup_name: z.string().trim().min(1),
  website_url: z.url().optional(),                 // ADDED: team page is the strongest free identity anchor
  founders: z.array(z.object({
    claimed_name: z.string().trim().min(1),
    claimed_role: z.string().trim().min(1),
    claimed_background: z.string().trim().default(""),   // deck/bio text
    linkedin_url: z.url().optional(),
    location: z.string().trim().optional(),        // ADDED
    x_handle: z.string().trim().optional(),        // ADDED
  })).min(1).max(8),
});
```

### 3.2 Internal records

```ts
type Provenance = "profile" | "search_snippet" | "news" | "pitchbook" | "startup_site";

ExperienceEntry = { company: string; title: string | null; start: YearMonth | null; end: YearMonth | "present" | null;
                    is_founder_role: boolean; source_url: string; provenance: Provenance; quote: string };
FounderRecord   = { founder_index: number; profile_url: string | null; headline: string | null; location: string | null;
                    experience: ExperienceEntry[]; education: { institution: string; field: string | null; end: number | null; source_url: string }[];
                    source_status: Record<SourceName, SourceStatus> };

ClaimType = "role" | "company" | "founding" | "exit" | "education" | "other";
Claim     = { id: string; type: ClaimType; text: string; quote: string;      // quote must be a substring of claimed_background
              fields: { company?: string; title?: string; start_year?: number; end_year?: number;
                        acquirer?: string; exit_year?: number; institution?: string } };

FieldResult = { field: string; claimed: string | number; verified: string | number | null; result: ClaimResult };
ClaimResult = "match" | "mismatch" | "unverifiable";
ClaimCheck  = { claim_id: string; claim: string; result: ClaimResult; field_results: FieldResult[];
                source: string | null; evidence_quote: string | null; confidence: number; note: string };
```

`extractClaims` drops any claim whose `quote` is not found in `claimed_background` (after whitespace normalization) and logs it, so the LLM can't invent claims.

### 3.3 Output

The spec's envelope, with **findings per founder**. The spec's example has one `identity_resolution` and one `archetype`, but its input is an array of founders, so a single object can't describe a team. This is a contract departure, flagged in §14 Q2.

```ts
FounderDnaOutputSchema = z.object({
  agent_name: z.literal("founder_dna"),
  status: z.enum(["success", "partial", "failed"]),
  findings: z.object({
    summary: z.string(),                                   // 1–3 sentences, team level
    founders: z.array(z.object({
      claimed_name: z.string(),
      claimed_role: z.string(),
      identity_resolution: z.object({
        status: z.enum(["resolved", "ambiguous", "unresolved"]),
        confidence: unit,
        method: z.enum(["direct_url", "disambiguation", "none"]),
        matched_profile_url: z.string().nullable(),
        signals: z.array(z.object({ signal: IdentitySignal, matched: z.boolean(), weight: z.number(), evidence: z.string().nullable(), source: z.string().nullable() })),
        rationale: z.string(),
      }),
      claims_checked: z.array(ClaimCheckSchema),           // spec: { claim, result, source }
      timeline_gaps: z.array(z.object({ period: z.string(), months: z.number().int(), note: z.string() })),
      adverse_news: z.object({
        status: z.enum(["not_run", "clear", "confirmed_hits", "unconfirmed_only"]),
        reason: z.string().nullable(),                     // e.g. "identity confidence 0.78 < 0.85"
        confirmed_hits: z.array(z.object({ url: z.string(), title: z.string(), category: AdverseCategory, anchors_matched: z.array(z.string()), published_at: z.string().nullable() })),
        unconfirmed_count: z.number().int(),
      }),
      archetype: z.object({ value: z.enum(["repeat_founder", "domain_expert", "technical_cofounder", "first_time_founder", "insufficient_evidence"]),
                            evidence: z.array(z.string()), confidence: unit }),
      confidence: unit,
      flags: z.array(z.string()),
    })),
    flags: z.array(z.string()),                            // spec: string[]; every founder flag, prefixed with the name
    limitations: z.array(z.string()),
  }),
  confidence: unit,
  source_type: z.enum(["verified", "inferred"]),
  sources_used: z.array(z.string()),                       // only sources that returned data
  raw_trace_id: z.string().min(1),
  generated_at: z.iso.datetime(),
});
```

---

## 4. Identity resolution and the gate

This is the riskiest part, so it is built and tested first (§13, phase 1).

### 4.1 Two methods

**`direct_url`** (a `linkedin_url` was given):
1. Fetch the profile through the profile connector.
2. Still score it (§4.2). A URL in the deck is founder-provided, not proof. If the name doesn't match, or no experience entry relates to the startup, raise the flag *"LinkedIn URL provided for {name} does not match the claimed name or startup"* and fall through to disambiguation.
3. With no profile connector configured (no `APIFY_TOKEN`), the URL is used only as a search anchor (`site:linkedin.com/in/<slug>`), and the snippet is scored like any candidate.

**`disambiguation`** (no URL, or the URL failed):
1. Build queries (SearXNG, general category):
   - `"<name>" "<startup>"`
   - `"<name>" "<claimed prior company>"` for up to 2 prior companies from the extracted claims
   - `"<name>" "<location>"` when a location is given
   - `"<name>" site:linkedin.com/in "<startup>"`
2. Fetch the startup's own team or about page when `website_url` is given: `/`, `/about`, `/team`, `/company`, kept to a maximum of 4 fetches.
3. Group results into **candidates**, one per distinct profile URL or per distinct person in snippets. Each candidate keeps the snippets that mention it.

**Never by name alone.** A candidate supported only by name signals cannot pass the gate, however high its score.

### 4.2 Signals and score (deterministic)

| Signal | Matched when | Weight |
|---|---|---|
| `name` | Normalized full name matches (case, accents, middle initials; nickname table for common short forms) | 0.20 (required) |
| `startup_affiliation` | Candidate text names the startup (word boundary) next to a current role | 0.30 |
| `prior_company` | Any claimed prior company appears in the candidate's experience or snippet | 0.20 |
| `role_family` | Candidate's title is in the same family as `claimed_role` (founder / CEO / CTO-engineering / product / ops-other) | 0.10 |
| `startup_site_link` | The startup's own site names the person or links the profile | 0.15 |
| `location` | Candidate's location matches the given location | 0.05 |

`score = Σ weight × matched`. If `name` doesn't match, the score is 0. If `name` is the only signal matched, the score is capped at 0.3.

### 4.3 Gate

| Outcome | Rule | What runs next |
|---|---|---|
| `resolved` | best ≥ `identity.resolve_threshold` (0.75) **and** best − second ≥ `identity.min_margin` (0.15) | full collection and analysis |
| `ambiguous` | best ≥ threshold but the second candidate is within the margin | same as unresolved. Both candidate URLs go in the trace. Flag: *"Several public profiles match {name}; identity not resolved"* |
| `unresolved` | best < threshold | `markUnresolved`: no collection, every claim `unverifiable`, archetype `insufficient_evidence`, adverse scan `not_run` |

The ambiguous case is the common-name case. Two plausible people means the agent doesn't pick one (spec §3, "don't silently guess").

The **adverse-news scan** has a stricter gate: `identity.adverse_threshold` (0.85). A founder resolved between 0.75 and 0.85 gets every other check, and the scan is `not_run` with that reason.

Every query, candidate, signal score and the final rationale is written to the trace (spec §2, "Logging").

---

## 5. Data collection connectors

Each source is isolated (spec §3): its own timeout, rate limiter, circuit breaker and retries. It never throws; it reports a `SourceStatus` of `ok | empty | failed | skipped_no_key | budget_exhausted`. A failed or missing source leads to `unverifiable`, never a clean record (spec §7).

| Source | Connector | Default | Key / env | Used for |
|---|---|---|---|---|
| Web search | `searxng.ts` | **on** (free, self-hosted) | `SEARXNG_URL` (exists) | identity candidates, snippets for the record, exit claims |
| News | `searxng.ts` with `categories=news` | **on** | `SEARXNG_URL` | adverse news, exit/acquisition claims |
| Startup site | page fetcher | **on** when `website_url` given | none | identity anchor |
| LinkedIn profile | `apifyProfile.ts` | on when keyed | `APIFY_TOKEN` (exists), `APIFY_LINKEDIN_PROFILE_ACTOR` (new) | structured work history and timeline |
| LinkedIn (alt.) | `rapidApiProfile.ts` | off | `RAPIDAPI_KEY` (new, only if chosen) | the spec's named source; see §14 Q1 |
| X | `xSearch.ts` | SearXNG `site:x.com` fallback | `X_BEARER_TOKEN` (new, optional) | **identity corroboration only**: a bio naming the startup. No activity analysis. |
| PitchBook | `pitchbook.ts` | **off** | `PITCHBOOK_API_KEY` (new, only if licensed) | founding and exit records |

Notes:
- **Cost.** The free path is SearXNG plus Gemini. The Apify person-profile actor consumes Apify credits (the free plan includes monthly credits; check the chosen actor's price per profile). Without it, the record is built from search snippets, which have fewer and less precise dates, so timeline gaps are often `[]` with a limitation.
- **Per-run budget.** One `BudgetGuard` caps external calls per run (`budget.max_calls`, default 60 for up to 4 founders). When it is hit, remaining calls return `budget_exhausted` and the output lists a limitation.
- **`normalizeRecord`** merges sources into one `FounderRecord`. Structured profile data is taken as is. Snippets and news go through an LLM read that must return entries with an exact `quote` from the snippet; entries without a matching quote are dropped. Duplicate entries (same normalized company, overlapping years) are merged, keeping the higher provenance: `profile > pitchbook > startup_site > news > search_snippet`.

---

## 6. Claim extraction and cross-referencing

### 6.1 Claim extractor

One structured LLM call per founder turns `claimed_background` into atomic claims, as in "co-founded X, acquired by Y in 2021" → a `founding` claim and an `exit` claim. Rules in the prompt and in code:
- One fact per claim.
- Each claim carries an exact quote (checked in code, §3.2).
- No claim is inferred from what isn't said.

It runs in parallel with identity resolution, because it doesn't need the identity. Its prior companies also feed the disambiguation queries; `resolveIdentity` waits for them for at most `claims.wait_ms` and then proceeds without them.

### 6.2 Cross-referencer (deterministic)

Each claim is compared field by field against the `FounderRecord`:

| Field | Match rule |
|---|---|
| company | normalized names (legal suffixes, punctuation, case removed) equal, or `dice` ≥ 0.85 |
| title | same title family (§4.2); "co-founder" and "founder" are one family |
| start/end year | within ±1 year |
| exit (acquirer, year) | a news or search result names both companies with an acquisition verb ("acquired", "acquires", "merged with"), year within ±1 |
| education | institution normalized equal; field compared only if both are present |

Result per claim:
- **`match`**: every field the claim states is found in the record, and none contradicts it.
- **`mismatch`**: the record holds **positive contradicting evidence**. For example, the profile shows the person at X in 2018–2020 as "Software Engineer" while the claim says "co-founded X". The `note` cites both.
- **`unverifiable`**: no public data either way. The fixed note reads: *"No public record found either way. This is not evidence the claim is false."* (spec §3).

Absence never becomes `mismatch`. An exit not found in the news is `unverifiable`, and the flag reads *"Claimed exit of X to Y not found in public records — unverifiable"*.

Claim confidence by evidence: `profile` 0.9, `pitchbook` 0.9, `startup_site` 0.7, `news` 0.7, `search_snippet` 0.6. A mismatch takes the confidence of the contradicting source. An `unverifiable` claim has no confidence; it counts against coverage (§10).

---

## 7. Timeline gap analyzer

- Input: dated `ExperienceEntry` items from a **resolved** record. Entries without a start date are ignored.
- Sort by start date, merge overlapping roles, and report every gap of at least `timeline.min_gap_months` (6) between the end of one role and the start of the next. The period before the first role and after `present` is ignored. Education periods count as covered time.
- Each gap is reported as `{ period: "2019-04 to 2020-02", months: 10, note }`. The note is always the fixed text *"Gap in public employment record. Flagged as a data point, no judgment implied."* (spec §3: sabbatical, health and caregiving are common benign reasons).
- Gaps are **never** in `flags`, never lower confidence and never affect the archetype.

---

## 8. Legal / adverse news scanner

Runs only when identity is `resolved` with confidence ≥ 0.85 (§4.3). It is the highest-stakes component (spec §3, §6).

**Scan.**
1. Search the news category with `"<name>" "<startup>"` and `"<name>" "<each verified prior company>"`, each combined with an adverse-terms group: lawsuit, sued, fraud, charged, settlement, SEC, bankruptcy, investigation.
2. Make one LLM read per result (title + snippet) returning `{ about_person: "yes" | "no" | "unclear", adverse: boolean, category: "litigation" | "regulatory" | "criminal" | "financial_distress" | "other", quote }`.
3. A result with `adverse: true` and `about_person` not `"no"` is a **hit**.

**Reconfirmation** (the spec's one re-query, exactly one pass for all hits):
1. For each hit, fetch the article with the page fetcher.
2. Check deterministically that the article text names the person (word boundary, full name) **and** at least `adverse.min_anchors` (2) identity anchors in the same article: the startup, a verified prior company, the verified location or the verified title.
3. If the article can't be fetched, run one targeted search: name + two anchors + a key phrase from the hit's title. If no result confirms it, the hit stays unconfirmed.

**Output.**
- A **confirmed** hit becomes an entry in `adverse_news.confirmed_hits` and one flag, always worded: *"Adverse news hit ({category}) for {name}, matched on {anchors}: {url}. Human review required before relying on it."* The flag never states or implies guilt.
- **Unconfirmed** hits are only counted (`unconfirmed_count`) and listed in the trace. They never appear as a flag or in the summary, and the limitation reads *"{n} news results could not be confirmed as being about this person and were not used."*

---

## 9. Archetype classifier

### 9.1 Taxonomy (fixed, spec §3)

`repeat_founder`, `domain_expert`, `technical_cofounder`, `first_time_founder`, plus `insufficient_evidence` when identity is not resolved or the record has no experience entries.

### 9.2 Rules, in precedence order

The first rule that matches wins, and the other matching rules are listed as `evidence` so nothing is hidden.

1. `repeat_founder`: at least one **verified** (`match`) or record-only founder role at a company other than this startup.
2. `technical_cofounder`: `claimed_role` or the verified current title is in the CTO/engineering family, **and** the record has at least one prior engineering or research title.
3. `domain_expert`: at least `archetype.domain_years` (4) years in companies the LLM judges to be in the same industry as the startup. The LLM gets only the company names, the titles and a one-line startup description, and must quote what it relies on.
4. `first_time_founder`: otherwise.

Archetype confidence is the identity confidence × the share of the deciding entries that come from `profile` or `pitchbook`.

### 9.3 Fairness guardrails

From the roadmap's "Keep, with limits":
- No prompt receives photos, birth dates, graduation years beyond what a claim states, names of schools for ranking, or nationality.
- No output field infers age, gender, ethnicity, nationality or family status.
- No school-prestige or employer-prestige scoring. Education is checked only as a claim.
- Timeline gaps are neutral data points (§7).

A test checks that no LLM prompt template contains the guarded fields (§12).

---

## 10. Confidence and status

**Founder confidence** (capped by identity, spec §3 "Confidence Scorer"):

```
evidence   = 0.5 × mean(confidence of match/mismatch checks) + 0.5 × coverage
coverage   = (match + mismatch) / all claims          (1.0 when there are no claims and the record is non-empty)
founder    = min(identity.confidence, evidence)
unresolved or ambiguous → founder = min(founder, 0.2)
```

**Agent confidence**: across founders, half the mean and half the weakest founder (the `rollupConfidence` rule), so one well-documented founder can't hide an unresolved co-founder.

**Status:**
- `failed`: invalid input, no search connector, or an unexpected error. Output is still schema-valid, with the error in `limitations`.
- `partial`: any founder `ambiguous` or `unresolved`, any configured source `failed`, or the budget hit.
- `success`: otherwise.

**`source_type`**: `verified` only when every founder is resolved and their record came from a fetched profile (or PitchBook). Otherwise `inferred`.

**`sources_used`** lists only sources that returned data in this run, named as in the spec (`"LinkedIn/Apify"`, `"news search"`, `"X search"`, `"PitchBook"`, `"web search"`, `"startup website"`).

---

## 11. Tracing, PII and retention

This agent processes real people's personal and employment history (spec §7).

**The trace** (`raw_trace_id` → `TRACE_DIR/founder-dna/<runId>.json`) records:
- every query sent, per source, with its status and result count
- every identity candidate (URL only), its signal scores, the gate decision and its rationale
- per-source availability and errors (keys redacted)
- every claim with its check, evidence URL and a quote of at most 300 characters
- adverse hits, confirmed and unconfirmed, with URLs and the anchors found

**Never persisted:** raw scraped profiles, full article bodies, full page HTML. These stay in memory for the run only. There is no connector cache on disk for profile data.

**Retention:** the trace holds personal data, so it needs a defined lifetime. The proposal is 90 days, after which a cleanup script deletes it, plus a `deleteFounderTrace(runId)` call for deletion requests. The period is open (§14 Q4).

---

## 12. Test plan (`src/tests/founderDna/`, `node:test`)

Offline by default, with fake connectors and fake LLM steps injected through `deps`. This follows `src/tests/aiVisibility/harness.ts`.

| Test file | What it covers |
|---|---|
| `identity.test.ts` | Name normalization and nicknames. **Two plausible "same name" candidates → `ambiguous`**, nothing collected. Name-only candidate capped at 0.3. Direct URL with the wrong name → flag and fallback to disambiguation. Startup team-page link raises the score. |
| `gate.test.ts` | Unresolved → every claim `unverifiable`, archetype `insufficient_evidence`, adverse `not_run`, founder confidence ≤ 0.2. Resolved at 0.8 → adverse `not_run` with the threshold reason. |
| `claims.test.ts` | Claim extraction drops claims without an exact quote. Field matching rules. **Absence → `unverifiable`, never `mismatch`.** Positive contradiction → `mismatch` with both sides cited. |
| `timeline.test.ts` | Overlap merging, threshold, education counted as covered, fixed neutral note. Gaps never appear in `flags`. |
| `adverseNews.test.ts` | **Namesake hit dropped at reconfirmation** (article lacks anchors). Confirmed hit uses the fixed wording and has no guilt language. Only one reconfirmation pass is made. |
| `archetype.test.ts` | Precedence, evidence lists, `insufficient_evidence`. Prompt templates contain none of the guarded fields. |
| `connectors.test.ts` | Apify outage → news still runs and status is `partial`. PitchBook missing → `skipped_no_key`, the run still succeeds. Budget exhaustion. Keys never appear in errors. |
| `graph.test.ts` | End to end with fakes. Output is schema-valid on every path (`success`, `partial`, `failed`). Several founders run in parallel. Agent confidence follows the weakest founder. |
| `live/founderDna.live.test.ts` | Real SearXNG and Gemini on a public, well-documented founder. Skipped when `SEARXNG_URL` is missing. |

Fixtures include common-name cases (spec §7), which is where the system is most likely to fail silently.

New scripts:
```json
"test:founder-dna": "node --require ts-node/register --test src/tests/founderDna/*.test.ts",
"test:founder-dna-live": "node --require dotenv/config --require ts-node/register --test src/tests/founderDna/live/founderDna.live.test.ts",
"founder:dna": "node --require dotenv/config --require ts-node/register src/agents/founderDna/standalone.ts"
```

---

## 13. Phased implementation

Each phase ends with its tests passing and `npm run typecheck` clean.

| Phase | Scope | Files | Done when |
|---|---|---|---|
| 0 | Types, config, connector interfaces, fakes | `src/types/founderDna.ts`, `config.ts`, `connectors/types.ts`, `metered.ts`, test harness | Schemas parse the spec's examples; harness builds deps |
| 1 | **Identity resolution and gate** | `tools/identity/*`, `connectors/searxng.ts`, gate node | `identity.test.ts`, `gate.test.ts` pass, including the common-name cases |
| 2 | Remaining connectors + record normalizer | `apifyProfile.ts`, `xSearch.ts`, `pitchbook.ts`, `recordNormalizer.ts` | `connectors.test.ts` passes; each source fails in isolation |
| 3 | Claim extraction + cross-referencing | `claimExtractor.ts`, `crossReference.ts`, `wording.ts` | `claims.test.ts` passes |
| 4 | Timeline gaps + archetype | `timelineGaps.ts`, `archetype.ts` | `timeline.test.ts`, `archetype.test.ts` pass |
| 5 | Adverse news + reconfirmation | `adverseNews.ts`, reconfirm edge | `adverseNews.test.ts` passes |
| 6 | Confidence, summary, output, trace, CLI, scripts | `confidence.ts`, `summary.ts`, graphs, `founderDnaAgent.ts`, `standalone.ts`, `package.json`, `.env.example` | `graph.test.ts` passes; one live run on a known founder reviewed by hand |
| 7 (optional, needs OK) | HTTP route and orchestrator wiring | `src/routes/…`, `orchestrator.ts` | Waits for the orchestrator design |

---

## 14. Open questions and assumptions

**Need a decision**
1. **LinkedIn source.** The spec names RapidAPI. Apify is already a dependency and used by Traction, so the plan uses an Apify person-profile actor and leaves RapidAPI as an alternative adapter built only if chosen. Both scrape LinkedIn, which LinkedIn's terms of service prohibit. Is that risk acceptable, or should the agent rely on search snippets plus founder-provided profile text only?
2. **Per-founder output.** OK to return `findings.founders[]` instead of the spec's single `identity_resolution` / `archetype` (§3.3)?
3. **Input additions.** OK to add optional `website_url`, `location` and `x_handle` (§3.1)? Without them, founders with common names will mostly end up `ambiguous`.
4. **Retention.** How long may traces with personal data be kept? Proposal: 90 days.
5. **Thresholds.** Resolve at 0.75, margin 0.15, adverse scan at 0.85, gap at 6 months. These are starting values and should be tuned on a labelled set of founders.
6. **X.** On the free tier X only adds a weak identity signal through `site:x.com` search. Keep it, or drop it until there's an X API key?
7. **Where `claimed_background` comes from.** Today it is free text from the orchestrator. Should it later come from the deck through the shared company-profile intake in the roadmap?
8. **New env vars** (need approval per `docs/claude.md`): `FOUNDER_DNA_TEXT_MODEL`, `APIFY_LINKEDIN_PROFILE_ACTOR`, and only if chosen `RAPIDAPI_KEY`, `X_BEARER_TOKEN`, `PITCHBOOK_API_KEY`.

**Assumptions (configurable)**
- At most 8 founders per run; up to 4 run in parallel.
- Year tolerance ±1 for dates and exits; company match by normalized name or `dice` ≥ 0.85.
- Adverse terms are a fixed English list; non-English news is out of scope for now.
- Up to 2 claimed prior companies are used in disambiguation queries.
- The summary is LLM-written from the structured findings only. If the call fails, a deterministic template is used.

**Decided**
- Q1: LinkedIn comes from **Apify**, through the same `apify-client` the Traction agent uses (`src/agents/traction/tools/linkedin.ts`). RapidAPI is not built.

**Out of scope (follow-ups)**
- A generic SearXNG client shared with Traction (Traction's `checkSearXng` stays as is).
- Moving shared helpers (`runtime.ts`, `trace.ts`, the page fetcher, text helpers) into `src/services/`.
- GDELT as a second free, independent news source.
- GitHub profiles as an identity and technical signal for technical founders.
- The shared claim-verification tool from the roadmap, which `crossReference.ts` is shaped to become.
- A MongoDB-backed `TraceStore` with TTL-based deletion.

---

## 15. As built: differences from this plan

| Area | Plan | Built | Why |
|---|---|---|---|
| LinkedIn source | Apify or RapidAPI | Apify only (`connectors/apifyProfile.ts`). Actor from `APIFY_LINKEDIN_PROFILE_ACTOR`, default `futurizerush/linkedin-profile-scraper` (input `{ profileUrls }`). The mapper also accepts the `atomus/linkedin-profile-scraper` row shape (`profile.position_groups`), so the actor can be swapped without code changes. | Decision Q1. |
| Claims vs. identity | In parallel, identity waits up to `claims.wait_ms` | `extractClaims` runs first, then `resolveIdentity` | Identity needs the claimed prior companies as anchors; one LLM call of latency is simpler than a timed wait. |
| X | API adapter when `X_BEARER_TOKEN` is set | SearXNG `site:x.com` query only, inside disambiguation; X pages join the "web mentions" evidence | No X API key; nothing in the output uses X activity. |
| PitchBook, RapidAPI | Key-gated adapters | Not built | Unlicensed; building against an undocumented API would be a stub. |
| Page fetch | AI Visibility's `createPageFetcher` | `connectors/pageFetcher.ts`, reusing `isFetchableUrl` | `createPageFetcher` takes the whole `VisibilityConfig`. |
| Connector wrapper | `metered.ts` | `connectors/sourceGuard.ts` | Same job: budget → breaker → limiter → retry per source; never throws; redacts the Apify token. |
| Record from snippets | Always merged with profile | Snippets are read by the LLM when no profile was fetched, or when the profile omits a company the founder claims | Saves an LLM call when the profile already has the history. Founders often leave earlier ventures off LinkedIn (John Collison's profile lists only Stripe). |
| Timeline | Education counts as covered time | Education counts only when both its start and end years are known. Year-only job dates are ignored, and no gap is reported after a role with an unknown end. | Coarse or open dates would invent or hide gaps. |
| Input | `website_url`, `location`, `x_handle` | Also `startup_description` (optional; the site's meta description is the fallback) | `domain_expert` needs to know the startup's industry. |
| Identity score | Weighted sum | Weighted share of the *applicable* signals (location only counts when given, and so on), plus the anchor rule: with no anchor besides name and role, the score is capped at 0.3 | Without renormalizing, founders with no website or location could never resolve. |
| Direct URL | Score against the threshold | Resolves when the name matches and at least one anchor is on the profile; confidence is the higher of the threshold and the score | The founder supplied the URL; it still needs the name and an anchor, but not every signal. |
| Trace | Retention open | Written to `TRACE_DIR/founder-dna/<runId>.json` with candidate URLs and scores, the derived record (company, title, dates, source) and short quotes. Raw profiles and article bodies are never written. | Retention (Q4) is still open. |
| Profile adoption | Only a profile that passes the gate on its own is fetched | When the web pages resolve the person, the single LinkedIn profile that matches both the name and the startup is adopted for the Apify fetch. If two profiles match both, none is attached. Search results without a real host (engine redirect stubs) are dropped. | Found in a live run on Patrick Collison: LinkedIn snippets rarely list past employers, so the right profile scored 0.6 alone and was never fetched. |
| Exit search | News category | News first; when it returns nothing, the same query runs once on the general web | SearXNG's news engines (Google News, DuckDuckGo News, Bing News) were blocked or unreachable in live runs, while general search found the coverage. |
| Education match | Company matcher | `institutionsMatch`: also matches without generic words ("Harvard" = "Harvard University") and single-word acronyms ("MIT") | Profiles give full institution names; claims usually give short ones. |
| File layout | §2 | Fewer, larger modules: `graph/{state,deps,founderGraph,teamGraph}.ts`; `connectors/{types,sourceGuard,searxng,apifyProfile,pageFetcher}.ts`; `tools/{matching,identity,claims,record,timeline,adverseNews,archetype,confidence,llmSteps,wording}.ts`. Tests are `tools.test.ts` (deterministic units), `graph.test.ts` (end to end with fakes) and `live/founderDna.live.test.ts`. | Each piece of §2 is still a separate function; splitting further would add files without adding clarity. |

Run it: `npm run test:founder-dna` (offline), `npm run test:founder-dna-live` (needs `SEARXNG_URL` and a Gemini key), `npm run founder:dna -- input.json`.
