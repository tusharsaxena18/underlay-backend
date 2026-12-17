# AI Visibility Advisor: plan and architecture

As of 2026-12-16. Status: **Phases 1 and 2 built** (branch `yuvika/ai-visibility-advisor`); Phases 3–4 are proposals. See §13 and §14 for what was built and where it differs from this plan.

The AI Visibility Advisor turns a finished AI Visibility audit into a prioritized, evidence-backed action plan for the founder, with ready-to-review drafts. A later re-audit then checks whether the plan moved the numbers. It reads a stored audit and never changes it, so the investor-facing audit output stays neutral.

Related: [aiVisibilityGraph.md](aiVisibilityGraph.md) (the audit graph), [CHANGELOG.md](CHANGELOG.md) (audit v2), [roadmap-and-research.md](roadmap-and-research.md) (where the advisor fits in the agent lineup).

---

## 1. Why a separate advisor

The audit already has a `recommend` node ([recommendations.ts](../src/agents/aiVisibility/tools/recommendations.ts)). It produces up to 12 one-line `model_recommendations`, each citing the finding that triggered it. That is the right size for an investor report, but not enough for a founder to act on:

| Need | `recommend` node today | Advisor |
| --- | --- | --- |
| Audience | Investor report (neutral) | Founder (action-oriented) |
| Unit | One-line advice per model | A diagnosis, then concrete steps, an owner surface and a draft |
| Prioritization | high / medium / low by fixed rule | Ranked by severity, reach, effort and the founder's capacity |
| Evidence | A `triggered_by` path | The exact AI answer quotes, ground-truth values and source domains |
| Drafts | None | Fact sheet, FAQ, comparison outline, listing copy, JSON-LD |
| Follow-up | None | Task status, re-audit, before/after report per action |

The advisor reuses the `recommend` output as one of its inputs. It does not replace it.

**Design rule:** the advisor lives in its own LangGraph, `src/agents/aiVisibility/advisor/`, and is never a node in the audit graph. Investor output (`AIVisibilityOutput`) never contains advisor content. This keeps `docs/claude.md`'s rule that investor output is neutral and calibrated.

---

## 2. Product view

### Users

| User | What they want | What they see |
| --- | --- | --- |
| Founder (primary) | "Why don't AI assistants recommend us, and what do I do this week?" | Full plan, drafts, task tracking, progress reports |
| Accelerator / program manager | Help a cohort improve, and see who is acting | A summary per startup: baseline, actions done, change since baseline |
| Investor | Not a user of the advisor | Only the neutral audit. Whether a founder sees the advisor plan is a product decision (see §11). |

### User journey

```mermaid
flowchart LR
    A[Founder submits profile<br/>and public surfaces] --> B[AI Visibility audit<br/>existing graph]
    B --> C[Advisor plan<br/>diagnoses + ranked actions + drafts]
    C --> D[Founder works through tasks<br/>marks done / skipped]
    D --> E[Re-audit after the<br/>recommended wait]
    E --> F[Progress report<br/>before vs after per action]
    F --> C
```

1. **Audit.** The founder fills in the startup profile (name, ICP, problem, category, competitors, ground truth, public surfaces). The existing audit runs about 42 queries against Gemini and stores the run.
2. **Plan.** The founder opens "Improve my AI visibility". The advisor reads the stored run and returns:
   - a 2–3 sentence **headline diagnosis**, e.g. "Gemini describes you correctly when asked by name, but mentions you in 1 of 24 category and problem answers. Competitor X appears in 14 of them, mostly via G2 and comparison articles";
   - a **ranked action list**. Each action has why (with evidence), steps, effort, expected impact, how long it takes to show up, and a draft where one helps;
   - a **"not measured" box**, e.g. "ChatGPT, Claude, Perplexity and Grok were not queried; advice for them is general guidance, not measured";
   - **when to re-check**.
3. **Act.** The founder reviews each draft, publishes it, and marks the action done, skipped or not applicable. Drafts are never published automatically.
4. **Re-check.** After the recommended wait, the founder (or a scheduler) triggers a re-audit. The advisor produces a **progress report** that compares baseline and follow-up per metric and links changes to completed actions. It says plainly that the link is correlation, not proof.
5. **Repeat.** A new plan is built from the new audit, and finished actions are not suggested again.

### What a single action looks like to the founder

> **1. Fix your pricing on G2 and your website (High impact · ~1 hour · effect: weeks to months)**
>
> **Why:** Gemini said "X offers a free plan only" in 4 of 6 direct answers. Your ground truth says freemium with a $19/month Pro tier. Your G2 page says "Free", and your website says "From $19/mo".
>
> **Steps:** (1) Update the G2 pricing section. (2) Add a pricing summary line to the website's homepage and pricing page. (3) Add the JSON-LD below to the pricing page.
>
> **Draft:** pricing fact block and JSON-LD *(review before publishing)*
>
> **We'll check:** pricing accuracy on direct and comparison queries at the next audit.

### Product principles

- **Evidence first.** Every action cites the audit finding, AI answer quote or source domain behind it. No generic SEO advice without a trigger.
- **Honest about impact and timing.** Impact is a rule-based estimate (high, medium or low) with its basis shown, never a promised score gain.
  - Answers from search-grounded models can change within days to weeks of a page being indexed.
  - Base-model recall changes only when the model is retrained, which takes months.
  - The plan says which one applies.
- **Measured vs. unmeasured.** Advice for models that weren't queried is labelled general guidance.
- **No manipulation.** The advisor never suggests fake reviews, astroturfing, hidden text, prompt-injection content aimed at AI crawlers, or misleading comparison claims. Drafts use only facts from the founder's ground truth.
- **Founder stays in control.** Drafts are suggestions. Nothing is posted or changed on any external site by UnderLay.
- **Thin audits don't produce confident plans.** If the founder's profile is too thin to check answers against (ground-truth completeness below a threshold), the plan leads with "improve the measurement first" (complete the ground truth, add public surfaces). The audit's overall confidence is not used for this: it also counts how many of the five models were queried, so with Gemini only it is always low and would trigger on every plan.

---

## 3. Inputs

### Required

| Field | Source | Notes |
| --- | --- | --- |
| `run_id` | A stored audit run | Loaded via `VisibilityStore.getLatestRun` / the stored `StoredRun` (input snapshot + output). Parsed results and raw responses are loaded for evidence quotes. |

### Optional founder context

| Field | Type | Effect |
| --- | --- | --- |
| `capacity_hours_per_week` | number | Plan is split into "this week" and "later" by estimated effort |
| `surfaces_owned` | e.g. `{ g2: "has_profile", product_hunt: "none", ... }` | Picks "claim/create" vs "update" actions; avoids suggesting what already exists |
| `exclusions` | action categories to skip | e.g. no video, no community posting |
| `drafts` (Phase 2) | `true` / `false` (default `true`) | Turns LLM drafting off to save free-tier quota |
| `language` / `tone` (not built) | string | Draft style only. Facts are unchanged. Deferred: the banned-phrase check is English-only. |
| `previous_plan_id` | string | Carries over action statuses and skips finished actions |

### Validation

- The run must exist, belong to the same startup, and have `status` `success` or `partial`. A `failed` run produces a plan with status `failed` and the single action "re-run the audit".
- The run's `scoring_version` must be one the advisor supports (`v2` today).
- The input is validated with zod, as the audit does.

---

## 4. Outputs

Two contracts, both zod schemas in `src/types/aiVisibilityAdvisor.ts`.

### 4.1 `AdvisorPlan`

```ts
AdvisorPlan = {
  agent_name: "ai_visibility_advisor",
  advisor_version: "a1",
  plan_id: string,
  run_id: string,                    // the audit this plan is built from
  startup_name: string,
  generated_at: string,              // ISO
  status: "success" | "partial" | "failed",

  baseline: {                        // copied from the audit, so the plan stands alone
    composite_visibility_score: number | null,
    mention_rate_by_query_type: Record<string, number | null>,
    accuracy_score: number | null,
    sentiment_score: number | null,
    competitive_fairness_score: number | null,
    audit_confidence: number,
    models_measured: string[],       // today: ["gemini"]
  },

  headline: string,                  // 2–3 sentences, neutral, numbers included
  diagnoses: Diagnosis[],
  actions: AdvisorAction[],          // ranked, best first
  schedule: { this_week: string[], later: string[] },  // action_ids
  not_measured: { model: string, note: string }[],
  next_check: { after_days: number, reason: string },
  limitations: string[],
  raw_trace_id: string,              // the advisor's own call log
}

Diagnosis = {
  diagnosis_id: string,
  type: DiagnosisType,               // see §5.1
  severity: "critical" | "warning" | "info",
  summary: string,
  affected_models: string[],
  affected_fields?: GroundTruthField[],
  affected_query_types?: QueryType[],
  evidence: Evidence[],
}

Evidence = {
  kind: "ai_answer" | "accuracy_diff" | "cutoff_flag" | "consistency_issue"
      | "source_trace" | "competitive_gap" | "metric",
  ref: string,                       // response_id, query_id, surface/field, domain or metric path
  quote?: string,                    // exact text from the AI answer or the surface
  claimed?: string,
  truth?: string,
}

AdvisorAction = {
  action_id: string,
  title: string,
  category: "fix_facts" | "refresh_stale" | "fix_consistency" | "get_listed"
          | "create_content" | "structured_data" | "competitive_content"
          | "technical_access" | "improve_measurement",
  diagnosis_ids: string[],
  surface: string | null,            // "website", "g2", a domain, ...
  steps: string[],
  effort: "S" | "M" | "L",           // S < 2h, M < 1 day, L > 1 day
  expected_impact: "high" | "medium" | "low",
  impact_basis: string,              // which rule set the impact, in words
  time_to_effect: "retrieval_days_to_weeks" | "training_months" | "measurement_only",
  priority_score: number,            // deterministic, §5.3
  models: string[],                  // "all" or specific models
  measured: boolean,                 // false when it targets a model that was not queried
  draft?: Draft,
  verification: {
    metric: string,                  // e.g. "accuracy.pricing_model", "mention_rate_by_query_type.category"
    query_ids: string[],             // the audit queries to watch
    how_to_check: string,
  },
  status: "todo" | "done" | "skipped" | "not_applicable",
  source_recommendation?: string,    // the audit's model_recommendations[].triggered_by, when one exists
}

Draft = {
  kind: "fact_sheet" | "faq" | "comparison_outline" | "listing_copy"
      | "correction_note" | "json_ld",
  content: string,
  facts_used: { field: string, value: string }[],   // every fact traced to the ground truth
  generated_by: "deterministic" | "llm",
  validation: { passed: boolean, problems: string[] },
  needs_review: true,
}
```

### 4.2 `ProgressReport`

```ts
ProgressReport = {
  plan_id: string,
  baseline_run_id: string,
  followup_run_id: string,
  generated_at: string,
  model_versions: { baseline: Record<string,string>, followup: Record<string,string> },
  model_changed: boolean,            // when true, deltas may come from the model, not the founder's work
  metric_deltas: Deltas,             // reuses the audit's deltas shape (computeDeltas)
  actions: {
    action_id: string,
    status: "todo" | "done" | "skipped" | "not_applicable",
    completed_at?: string,
    verification_metric: string,
    before: number | null,
    after: number | null,
    outcome: "improved" | "unchanged" | "worse" | "too_early" | "not_evaluable",
    note: string,                    // e.g. "training-based model: too early to expect change"
  }[],
  summary: string,
  attribution_note: string,          // fixed text: changes are correlated with actions, not proven caused by them
}
```

---

## 5. How it works

### 5.1 Diagnoses: mapping audit findings to problems

Diagnosis is deterministic: pure functions over the stored audit output, with no LLM. Every threshold lives in the advisor config.

| Diagnosis type | Trigger in the audit output | Typical action categories |
| --- | --- | --- |
| `invisible_in_discovery` | `mention_rate_by_query_type.category` and `.problem` below the threshold | get_listed, create_content |
| `recognized_not_recommended` | Direct-query accuracy is fine but discovery mention rate is low (the gap from RQ1 in the research doc) | competitive_content, get_listed |
| `wrong_facts` | `accuracy_diff` entries with `incorrect` or `partially_correct` | fix_facts, structured_data |
| `stale_facts` | `knowledge_cutoff_flags`, or `accuracy_diff` verdict `outdated` | refresh_stale |
| `inconsistent_surfaces` | `consistency_issues` | fix_consistency |
| `missing_from_cited_sources` | `source_trace` entries with `startup_present = false` and `competitor_citations > 0` | get_listed |
| `losing_to_competitor` | `competitive_gap[].queries_they_win` not empty | competitive_content |
| `negative_or_caveated_framing` | Parsed framing `negative` or `caveated` on a meaningful share of mentions | create_content (address the caveat with facts) |
| `misattributed` | Framing `misattributed`, i.e. the model describes a different company with the same name | fix_facts, structured_data, create_content (disambiguation) |
| `surfaces_unreachable` | Surface snapshots with `reachable = false` on the startup's own site | technical_access (check robots.txt and AI crawler user agents) |
| `weak_measurement` | Low ground-truth completeness or audit confidence, missing `public_surfaces`, many `undetermined` responses | improve_measurement |

The lexical accuracy method (description, differentiators) is approximate. Diagnoses that rest only on `method: "lexical"` entries get severity at most `warning` and say so in their summary.

### 5.2 Actions: from diagnoses to concrete steps

- Each diagnosis type maps to one or more **action templates** in config: title, steps, effort, base impact and time to effect.
- Templates are filled with run data: field names, stale and current values, domains, competitor names, query texts.
- The audit's `listing_advice`, `model_heuristics` and `surfaces.update_priority` in [config.ts](../src/agents/aiVisibility/config.ts) are reused, not copied.
- The audit's `model_recommendations` are matched to actions by their `triggered_by` path, and stored in `source_recommendation`.
- Founder context adjusts the list:
  - `surfaces_owned` turns "create a G2 profile" into "update your G2 profile".
  - `exclusions` remove actions.
  - `previous_plan_id` carries over `skipped` and `not_applicable` statuses. An action marked `done` whose problem the new audit still shows is reopened as `todo` with a `history_note`.

### 5.3 Prioritization (deterministic)

```
priority_score = severity_weight × impact_weight × reach × measured_factor / effort_cost

severity_weight : critical 3, warning 2, info 1
impact_weight   : high 3, medium 2, low 1
reach           : 1 + share of the battery's queries affected (0..1) + 0.25 per extra affected model
measured_factor : 1 if the target model was queried, 0.5 otherwise
effort_cost     : S 1, M 2, L 4
```

- Ties are broken by `time_to_effect`: retrieval first, because the result is visible sooner.
- The ranked list is split into `this_week` and `later` by `capacity_hours_per_week`, using hours of 1, 4 and 12 for S, M and L.
- All weights live in config and are validated like the audit config, so the ordering can be explained and tested.

### 5.4 Drafts

Drafts are where an LLM is used, and they are optional.

| Draft kind | Generated by | When |
| --- | --- | --- |
| `json_ld` (schema.org `Organization` + `SoftwareApplication`) | **Deterministic** template from ground truth | wrong_facts, misattributed, structured_data |
| `fact_sheet`: a canonical "About" block with name, what it does, for whom, pricing, stage and founding year | LLM, facts restricted to ground truth | wrong_facts, stale_facts, inconsistent_surfaces |
| `faq`: answers to the exact category and problem queries where the startup was missing | LLM | invisible_in_discovery |
| `comparison_outline`: an honest "X vs. <competitor>" page outline | LLM | losing_to_competitor |
| `listing_copy`: a G2, Product Hunt or Crunchbase description | LLM | get_listed, fix_consistency |
| `correction_note`: a changelog or press line for a changed fact, e.g. "Now Series A" | Deterministic template | stale_facts |

**Guardrails on every LLM draft:**

1. **Grounded prompt.** The prompt contains only the ground-truth facts and the relevant query texts. Instructions say: use no other facts, no customer counts, no rankings, no claims about competitors beyond what is given.
2. **Structured output.** Each draft uses `invokeStructured` from [structuredLlm.ts](../src/services/structuredLlm.ts) with a zod schema that returns `content` and `facts_used[]`, through `createGeminiModel()` in [gemini.ts](../src/services/gemini.ts) as the project requires.
3. **Deterministic fact check** (`validateDrafts`):
   - Every number, year, price and stage word in the draft must match a ground-truth value.
   - Every competitor claim must come from the input.
   - Superlatives such as "best", "#1" and "leading" are rejected.
4. **On failure:** one regeneration with the problems listed. If it fails again, the draft is dropped, the action keeps its steps, and `validation.problems` explains why.
5. **Budget:** at most `max_llm_drafts` (default 6) per plan, with concurrency 1–2 to respect the free-tier rate limit. Drafts that are cut by the budget fall back to "no draft".

### 5.5 Progress tracking

- Founders update an action's status through the API (§7). Each status change is stored as an event with a timestamp.
- **Re-check timing.** `next_check.after_days` depends on the measurement mode (§9):
  - **Ungrounded Gemini (today's audit):** the plan recommends 60–90 days and warns that most web fixes won't show until the model is retrained.
  - **Grounded mode (if added):** 14–21 days.
- `compareProgress(plan_id, followup_run_id)`:
  1. Loads the plan, the baseline run and the follow-up run.
  2. Reuses `computeDeltas` from [compareLongitudinalRuns.ts](../src/agents/aiVisibility/tools/compareLongitudinalRuns.ts) for metric deltas.
  3. For each action, reads its `verification.metric` and `query_ids` before and after and labels the outcome. `too_early` is used when `time_to_effect` is `training_months` and the gap is shorter than the configured minimum.
  4. Sets `model_changed` when any `model_version` differs between the two runs, and adds a warning to the summary.
- The comparison only works when both runs used the same query set. The audit already stores and reuses query sets for identical inputs, so the plan tells the founder not to change the profile between baseline and follow-up unless the facts themselves changed.

---

## 6. Technical architecture

### 6.1 Where it sits

```mermaid
flowchart TB
    subgraph Existing["Existing (unchanged)"]
        AG[Audit graph<br/>createAuditGraph] --> VS[(VisibilityStore<br/>file / memory / Mongo)]
        AG --> OUT[AIVisibilityOutput<br/>investor-facing, neutral]
    end
    subgraph New["New: advisor"]
        ADV[Advisor graph<br/>createAdvisorGraph] --> PS[(AdvisorStore<br/>file / memory / Mongo)]
        ADV --> PLAN[AdvisorPlan<br/>founder-facing]
        PROG[compareProgress] --> REP[ProgressReport]
    end
    VS -- stored run, parsed answers --> ADV
    VS -- baseline + follow-up runs --> PROG
    PS -- plan + action events --> PROG
    API[Express routes /api/ai-visibility/...] --> AG
    API --> ADV
    API --> PROG
```

### 6.2 Advisor graph

The advisor follows the audit's style: a deterministic `StateGraph` with `Annotation.Root` state, no LLM-routed edges and no cycles. Its one LLM step is drafting, isolated so that a failure there leaves a plan without drafts, not a failed plan.

```mermaid
graph TD;
    START([start]) --> validate_input
    validate_input -. invalid .-> build_plan
    validate_input -. valid .-> load_run
    load_run -. run missing or failed .-> build_plan
    load_run -. ok .-> diagnose
    diagnose --> plan_actions
    plan_actions -. drafts on .-> draft_content
    plan_actions -. drafts off .-> build_plan
    draft_content --> validate_drafts
    validate_drafts --> build_plan
    build_plan --> persist_plan
    persist_plan --> END([end])
```

| Node | Kind | Does |
| --- | --- | --- |
| `validate_input` | pure | zod-validate the advisor input, resolve advisor config |
| `load_run` | I/O | Load `StoredRun`, parsed results and raw responses from `VisibilityStore`. Load `previous_plan_id` from `AdvisorStore`. |
| `diagnose` | pure | §5.1 |
| `plan_actions` | pure | §5.2 and §5.3, plus deterministic drafts (JSON-LD, correction notes) |
| `draft_content` | LLM | §5.4. Fans out with `Send` per draft, capped by budget. Per-draft errors are collected, not thrown. |
| `validate_drafts` | pure | Fact check, one regeneration, drop on second failure |
| `build_plan` | pure | Assemble `AdvisorPlan`, set status (`partial` if drafts or evidence were missing), validate with zod |
| `persist_plan` | I/O | Save the plan and its call log. A persistence failure becomes `partial` with a limitation, never a silent success (the audit's earlier no-op stub was flagged in AUDIT.md). |

Entry points, mirroring [aiVisibilityAgent.ts](../src/agents/aiVisibility/aiVisibilityAgent.ts):

- `runVisibilityAdvisor(input, options): Promise<AdvisorPlan>` always resolves to a schema-valid plan, including on crash.
- `updateActionStatus(planId, actionId, status): Promise<void>`
- `compareProgress(planId, followupRunId, options): Promise<ProgressReport>`
- Options inject `store`, `advisorStore`, a `draftModel` and `now()`, so tests run fully offline, as the audit's do.

### 6.3 Proposed files

All are new. Following AGENTS.md, types go in `src/types/` and module logic stays inside its own folder.

```text
src/types/aiVisibilityAdvisor.ts              zod schemas + types (§3, §4)
src/agents/aiVisibility/advisor/
  advisorAgent.ts                             public entry points
  config.ts                                   thresholds, action templates, priority weights, draft budget
  graph/advisorGraph.ts                       StateGraph wiring
  graph/state.ts                              Annotation.Root state
  graph/nodes.ts                              node implementations
  tools/diagnose.ts                           §5.1
  tools/planActions.ts                        §5.2–5.3
  tools/jsonLd.ts                             deterministic schema.org drafts
  tools/drafts.ts                             LLM drafts via invokeStructured
  tools/validateDrafts.ts                     fact check
  tools/progress.ts                           compareProgress
src/services/persistence/advisorStore.ts      AdvisorStore interface + File / InMemory / Mongo
src/routes/aiVisibilityRoutes.ts              HTTP endpoints (§7), mounted from mainRoutes.ts
src/tests/aiVisibility/advisor/*.test.ts      node:test suites
```

Changes to existing files are limited to:
- mounting the router in [mainRoutes.ts](../src/routes/mainRoutes.ts);
- an `advise:ai-visibility` and a `test:ai-visibility-advisor` script in `package.json`;
- documenting new env vars in `.env.example`.

The audit graph, its config and its output schema are **not** changed.

### 6.4 Storage

`AdvisorStore` mirrors `VisibilityStore`: file storage by default, MongoDB when `MONGO_URI` is set. It uses the application's existing connection from `src/config/dbConn.ts` and creates no new one.

| Collection | Key | Holds |
| --- | --- | --- |
| `advisor_plans` | `plan_id` (index: `startup_id`, `run_id`) | The full `AdvisorPlan` |
| `advisor_action_events` | `plan_id` + `action_id` + `ts` | Status changes, with optional founder note and published URL |
| `advisor_progress_reports` | `plan_id` + `followup_run_id` | `ProgressReport` |
| `advisor_traces` | `plan_id` | Call log (draft prompts' metadata, validation results), so `raw_trace_id` resolves |

### 6.5 Configuration and environment

- **Config** (`advisor/config.ts`, deep-merge overrides like the audit's `resolveConfig`):
  - diagnosis thresholds;
  - priority weights;
  - effort hours;
  - action templates;
  - `max_llm_drafts`;
  - re-check days per measurement mode;
  - ground-truth completeness thresholds (below the critical one, the plan leads with measurement fixes);
  - banned draft phrases.
- **Env:**
  - `AI_VISIBILITY_ADVISOR_MODEL`, default the shared flash-lite model. Kept separate from `AI_VISIBILITY_MODEL` so drafting quota can be tuned on its own.
  - `AI_VISIBILITY_ADVISOR_DRAFTS=false` turns drafts off.
  - `AI_VISIBILITY_ADVISOR_DIR` sets the file storage location.

### 6.6 Cost and quota (free tier)

| Step | Gemini calls |
| --- | --- |
| Audit (existing) | about 42 queries + escalations, plus comparison queries |
| Advisor plan | 0 without drafts; up to 6 (12 with regenerations) with drafts |
| Progress report | 0 (it compares two stored runs) |
| Follow-up audit | same as the audit |

The advisor itself is cheap. Re-audits are the expensive part, which is one more reason to space them out (§5.5).

---

## 7. API (proposed)

The repo has only `/api/health` today, with no authentication. These endpoints need auth and per-startup access control before they hold real founder data.

| Method | Path | Body / result |
| --- | --- | --- |
| `POST` | `/api/ai-visibility/audits` | Audit input → `{ run_id }`. The audit runs async; it takes minutes on the free tier. |
| `GET` | `/api/ai-visibility/audits/:runId` | `AIVisibilityOutput` |
| `POST` | `/api/ai-visibility/audits/:runId/advisor-plan` | Optional founder context → `AdvisorPlan` |
| `GET` | `/api/ai-visibility/advisor-plans/:planId` | `AdvisorPlan` with current action statuses |
| `PATCH` | `/api/ai-visibility/advisor-plans/:planId/actions/:actionId` | `{ status, note?, published_url? }` |
| `POST` | `/api/ai-visibility/advisor-plans/:planId/progress` | `{ followup_run_id }` → `ProgressReport` |

The orchestrator can also call `runVisibilityAdvisor` directly after an audit when the requester is the founder. It must not call it for an investor report.

---

## 8. Testing

Tests follow the existing `node:test` setup in `src/tests/aiVisibility/`, offline by default:

- `diagnose.test.ts`: each diagnosis type triggers on a fixture run and does not trigger just below its threshold. Lexical-only evidence caps severity.
- `planActions.test.ts`: template filling; `surfaces_owned`, `exclusions` and `previous_plan_id` behaviour; priority ordering is stable and matches hand-computed scores; capacity split.
- `jsonLd.test.ts`: output is valid JSON and uses only ground-truth fields; missing fields are omitted, not invented.
- `validateDrafts.test.ts`: rejects invented numbers, years, prices, superlatives and unknown competitor claims, and accepts a clean draft.
- `advisorGraph.test.ts`: the full graph with a stub draft model covers success, drafts off, draft LLM throwing (plan is `partial`, not `failed`), missing run, failed run, and persistence failure.
- `progress.test.ts`: before/after per action, `too_early`, `model_changed`, mismatched query sets reported as `not_evaluable`.
- `advisorStore` contract tests, reusing the pattern in `src/tests/aiVisibility/storeContract.ts`.
- One live test (`test:ai-visibility-advisor-live`) that builds a plan with real drafts from a stored fixture run and spends a few free-tier calls.

---

## 9. Decisions needed

1. **Measurement mode for re-checks.** Today's Gemini provider calls the model without Google Search grounding, so answers reflect training data only. Most of the founder's fixes then can't show up in a re-audit for months, which makes the progress loop slow to prove itself. Options:
   - **(a) Add a grounded Gemini provider** as a second provider id, e.g. `gemini_grounded`, alongside the ungrounded one. This gives fast feedback and doubles as RQ3 in the research doc. It costs grounded-request quota; check the current free-tier limits first.
   - **(b) Keep ungrounded only** and set expectations to 60–90 days.

   Recommendation: (a).
2. **Do investors see advisor activity?** For example, "founder completed 5 of 8 visibility actions". It's useful signal, but it mixes founder coaching into neutral diligence. Recommendation: not by default.
3. **Drafts on by default?** They are the most useful part for founders, but they spend LLM quota and need review. Recommendation: on, capped at 6.
4. **Route ownership.** The API layer doesn't exist yet. Decide whether the advisor routes ship with the audit routes or wait for the orchestrator.

---

## 10. Phased delivery

| Phase | Scope | LLM? | Done when |
| --- | --- | --- | --- |
| 1. Deterministic plan | Types, config, `diagnose`, `planActions`, JSON-LD and correction drafts, graph without `draft_content`, file store, CLI (`npm run advise:ai-visibility -- <run_id> [context.json]`) | No | A plan is built from a real stored run; unit and graph tests pass; typecheck is clean |
| 2. Drafts | `draft_content`, `validateDrafts`, budget, live test | Yes | No draft with an invented fact passes validation; drafts-off and LLM-failure paths tested |
| 3. Progress loop | Action events, `compareProgress`, Mongo store, API routes | No | A baseline plus follow-up fixture produces a correct report, including `too_early` and `model_changed` |
| 4. Grounded mode and research hooks | Grounded provider (if approved), export of plans, events and reports for analysis | Audit only | Before/after data exportable per startup and per action |

---

## 11. Research use

The advisor turns the audit into an **intervention study**: a measured baseline, a recorded action with timestamp and published URL, and a measured follow-up.

- **Question:** which kinds of fixes (facts, listings, content, consistency) change AI visibility, for grounded vs. ungrounded answers, and how fast?
- **Design:**
  - Compare startups that completed an action category with those that didn't.
  - Use the same query set for every run.
  - Record `model_version` on every run, and exclude or separately report pairs where it changed.
- **Limits to state:**
  - Founders choose which actions to do, so self-selection is a confound.
  - Gemini is the only model family measured.
  - Lexical accuracy is approximate.
  - Results show association, not proven causation, unless actions are randomly assigned (e.g. two equivalent actions, one deferred).
- **Product metrics that double as research data:** share of plans with at least one action done, draft acceptance rate, draft fact-check failure rate (target 0 published), and visibility change at 30, 60 and 90 days.

---

## 12. Risks

| Risk | Mitigation |
| --- | --- |
| Advice based on a wrong audit finding (e.g. a lexical accuracy miss) | Evidence and method shown on every action; lexical-only findings capped at `warning`; low-confidence audits lead with measurement fixes |
| Overpromising results | Rule-based impact labels with their basis, explicit time to effect, "not measured" box, attribution note on progress reports |
| LLM drafts invent facts | Grounded prompt, structured output, deterministic fact check, one retry then drop, `needs_review` always true |
| Encouraging manipulative tactics | Banned-tactic list in config and tests; advice templates reviewed; drafts reject superlatives |
| Free-tier quota exhausted | Advisor drafts capped; progress reports need no LLM; re-audits spaced out |
| Founder data exposure | Auth and per-startup access control required before the API goes live; drafts and plans stored like audit data |

---

## 13. Phase 1: what was built

Built on branch `yuvika/ai-visibility-advisor`, with tests written before the code. All offline suites pass: advisor 45, AI Visibility tools 155, audit graph 22, Business Model 88. `tsc --noEmit` is clean.

**How to run**

- Tests: `npm run test:ai-visibility-advisor`
- CLI: `npm run advise:ai-visibility -- <run_id> [context.json]`. It reads runs from MongoDB when `MONGO_URI` is set, otherwise from the audit's JSON files.
- Code: `runVisibilityAdvisor(input, options)` in `src/agents/aiVisibility/advisor/advisorAgent.ts`. It always resolves to a schema-valid `AdvisorPlan`.

**Files**

| Path | What it holds |
| --- | --- |
| `src/types/aiVisibilityAdvisor.ts` | zod input and plan schemas, types, field labels |
| `src/agents/aiVisibility/advisor/config.ts` | thresholds, category defaults, priority weights, caps |
| `src/agents/aiVisibility/advisor/tools/diagnose.ts` | §5.1, all 11 diagnosis types |
| `src/agents/aiVisibility/advisor/tools/planActions.ts` | §5.2–5.3: actions, ranking, capacity split, previous-plan carry-over, links to the audit's recommendations |
| `src/agents/aiVisibility/advisor/tools/jsonLd.ts` | deterministic JSON-LD and correction-note drafts |
| `src/agents/aiVisibility/advisor/tools/buildPlan.ts` | plan and failed-plan assembly |
| `src/agents/aiVisibility/advisor/graph/` | state, nodes, deps, graph: `validate_input → load_run → diagnose → plan_actions → build_plan → persist_plan` |
| `src/agents/aiVisibility/advisor/standalone.ts` | CLI |
| `src/services/persistence/advisorStore.ts` | in-memory, file and MongoDB plan stores |
| `src/tests/aiVisibility/advisor/` | 45 tests, including one end to end from a real offline audit |

**Changes to existing code (additive only)**

- `VisibilityStore` gained `getRun(runId)` and `getParsedResults(runId)` in all three backends. The existing store-contract test covers them for every backend.
- `mergeDeep` (audit config) and `safeName` / `readJson` (visibility store) are now exported so the advisor reuses them.
- `package.json`: the `test:ai-visibility-advisor` and `advise:ai-visibility` scripts.
- `.env.example`: `AI_VISIBILITY_ADVISOR_DIR`.

**Where the build differs from this plan**

1. **Weak measurement** uses ground-truth completeness, mean parse confidence and the undetermined share, not overall audit confidence (see §2, principles).
2. **`goals` input dropped.** Free-text goals can't be matched to actions deterministically. `exclusions` and `surfaces_owned` cover the controllable part.
3. **Comparison actions are capped** (`max_competitor_actions`, default 2). This applies when several competitors beat the startup in the same answers. The rest are named in the plan's limitations, and their diagnoses stay in the plan.
4. **Evidence kind `audit_flag`** was added for misattribution and an unreachable website, which come from the audit's flags.
5. **Discovery diagnoses are exclusive:** `recognized_not_recommended` replaces `invisible_in_discovery` when it applies.
6. **The `draft_content` and `validate_drafts` nodes are not built.** They are Phase 2, so the graph in §6.2 has no LLM step yet.

Phases 2–4 are described in §14–§16. Later changes: the Canva check and rule fixes (§17), the free-text accuracy fix (§18), and open-weights models through Groq (§19).

---

## 14. Phase 2: what was built

LLM drafts. Tests were written first and confirmed failing before the code. Offline suites: advisor 68 (23 new), AI Visibility tools 155, audit graph 22, Business Model 88. `tsc --noEmit` is clean.

**How it works**

- A new `draft_content` node sits between `plan_actions` and `build_plan`.
- **Which actions get a draft:**
  - fact fixes and consistency fixes: one fact sheet per plan;
  - the discovery content action: an FAQ that answers the exact audit questions where the startup was missing;
  - each comparison action: a comparison outline for that competitor;
  - each listing action with a domain: listing copy for that site.

  Actions that already have a deterministic draft, or aren't `todo`, are skipped.
- **Budget:** at most `drafts.max_llm_drafts` (default 6) per plan, highest-ranked first, with `drafts.concurrency` (default 2) in flight. The cut is reported in the plan's limitations.
- **The model sees only** the founder's ground truth, the startup's name, category, ICP and problem, the audit's questions, and, for a comparison, the competitor's name. It goes through `createGeminiModel()` and the shared `invokeStructured` helper.
- **Fact check (`validateDraft`, rule-based):** a draft is rejected if it contains any of the following. Text that only restates a question being answered is exempt.
  - a number, price or year that isn't in the provided facts or questions;
  - a funding stage other than the current one;
  - a banned phrase ("best", "#1", "leading", ...);
  - a competitor the draft isn't about;
  - a `facts_used` entry that doesn't match the profile.
- **On rejection:** one regeneration with the problems listed. If it fails again the draft is dropped, the action keeps its steps, and the reason goes in the limitations; the plan status doesn't change.
- **On a model error:** only that draft is lost, and the plan becomes `partial`.
- **Switching drafts off:** pass `drafts: false` in the request, or set `AI_VISIBILITY_ADVISOR_DRAFTS=false`. With no Gemini keys, the plan says only deterministic drafts were added.

**New files:** `advisor/tools/drafts.ts`, `advisor/tools/validateDraft.ts`, tests `drafts.test.ts` and `validateDraft.test.ts`, and the live test `src/tests/aiVisibility/advisor/live/advisor.live.test.ts` (`npm run test:ai-visibility-advisor-live`).

**Changes to existing code (additive):**
- `hasGeminiKeys` is exported from the audit's `graph/deps.ts`.
- New `package.json` script: `test:ai-visibility-advisor-live`.
- New `.env.example` entries: `AI_VISIBILITY_ADVISOR_DRAFTS` and `AI_VISIBILITY_ADVISOR_MODEL`.

**Where the build differs from this plan**

1. **No separate `validate_drafts` node.** Validation and the single regeneration run inside `draft_content`, because a separate node would need a loop back to the model, and the graph has no cycles by design.
2. **A bounded worker pool instead of a `Send` fan-out.** It caps concurrent calls for the free tier and keeps the output order fixed.
3. **One fact sheet per plan**, however many fix actions there are, since every fix would get the same canonical facts.
4. **`language` / `tone` were not built** (see §3).
5. **The fact check is conservative.** A legitimate number the founder didn't put in the profile, such as "24/7 support", gets the draft dropped. Missing a good draft costs less than publishing an invented claim.
6. **The model returns structured sections, not markdown.** The first live run produced comparison outlines with the markdown collapsed onto one line and five FAQ questions packed into one heading. The model now returns `sections` (`heading`, `body`, `bullets`) as plain text, and `advisor/tools/renderDraft.ts` builds the markdown in code: `### heading`, then the body, then `- bullet` lines. Fact sheets and listing copy are rendered as plain prose. Stray `#`, `-`, `*`, `•` and `1.` markers are stripped.
   - **Structure check (`structureProblems`)**, run alongside the fact check:
     - the draft must not be empty;
     - in an FAQ, every audit question must be a section heading of its own;
     - a heading longer than `drafts.max_heading_chars` (default 120) is rejected unless it is a question.

     A failure triggers the same single regeneration.
   - `validateDraft` now checks the rendered text. Tests: `renderDraft.test.ts` (8) and two new cases in `drafts.test.ts`, giving advisor 78 in total. The second live run returned three well-formed drafts.

---

## 15. Phase 3: what was built

The progress loop: action tracking, progress reports, storage and API routes. Tests were written first and confirmed failing before the code. Offline suites: advisor 106 (28 new), AI Visibility tools 155, audit graph 22, Business Model 88. `tsc --noEmit` is clean. Phase 3 makes no LLM calls.

**Tracking actions** (`advisor/planTracking.ts`)

- `updateActionStatus(planId, actionId, body)` validates `{ status, note?, published_url? }`, then:
  - records an `ActionEvent` (from status, to status, timestamp, note, URL);
  - saves the plan with the new status.
- The plan holds the current status. Events are the history, and give `completed_at` and the published URL.
- The next plan's carry-over (§13) reads these statuses. A test covers a "done" fix that is reopened because its problem persists.
- Errors are typed: `AdvisorRequestError` with `invalid_input`, `not_found` or `conflict`.

**Progress reports** (`advisor/tools/progress.ts`, `advisor/tools/verificationMetric.ts`)

- `createProgressReport(planId, { followup_run_id })` checks the request, then runs `compareProgress`. It refuses:
  - a failed plan;
  - the baseline run itself as the follow-up;
  - another startup's run;
  - a run that isn't later than the baseline;
  - a failed follow-up.
- The report is stored per plan and follow-up run. Asking again rebuilds it.
- `readVerificationMetric` turns each `verification.metric` the planner writes into a number and a direction:
  - rates are higher-is-better;
  - counts of problems (cutoff flags, conflicts, answers a competitor wins, misattribution flags) are lower-is-better;
  - field accuracy scores correct as 1, partially correct as 0.5 and wrong as 0.

  A metric the audit didn't measure reads as `null`, never 0. For example, a competitor missing from the follow-up isn't counted as winning nothing.
- **Mention-rate actions** are measured on the questions they targeted, when both runs have parsed answers for them. The aggregate rate hides the change. Otherwise both sides fall back to the audit metric.
- **Outcomes:**
  - `improved` and `worse` follow the metric's direction.
  - `too_early` is used for a training-time fix that hasn't improved, when fewer than `progress.min_days_for_training_effect` (60) days have passed since it was marked done (or since the baseline). An improvement is reported even when it is early.
  - `not_evaluable` is used when the metric is missing on either side.
- **No action is judged** (`comparable: false`) when the two runs used different scoring versions or different query sets, i.e. different `inputs_hash`.
- `model_changed` compares model versions from the stored raw responses. Missing raw responses are listed in the limitations.
- Actions that aren't marked done are compared but never credited. The summary counts only done actions.
- Every report carries the fixed `attribution_note`: the link to an action is correlation, not proof.
- `metric_deltas` reuses the audit's `computeDeltas`.

**API** (`src/routes/aiVisibilityRoutes.ts`, mounted at `/api/ai-visibility` from `mainRoutes.ts`)

| Method | Path | Result |
| --- | --- | --- |
| `POST` | `/audits/:runId/advisor-plan` | 201 plan; 422 with the plan when it failed; 404 for an unknown run (nothing stored); 400 for invalid context |
| `GET` | `/advisor-plans/:planId` | 200 plan with current statuses; 404 |
| `PATCH` | `/advisor-plans/:planId/actions/:actionId` | 200 updated plan; 400; 404 |
| `POST` | `/advisor-plans/:planId/progress` | 201 report; 400; 404; 409 when the runs can't be compared as asked |
| `GET` | `/advisor-plans/:planId/progress/:followupRunId` | 200 stored report; 404 |

- **Errors** return `{ error: { code, message, issues? } }`. Unexpected errors are logged and return a generic 500 without internal details.
- **Stores** are resolved on first request: MongoDB when `MONGO_URI` is set, files otherwise. The CLI uses the same helper (`advisor/stores.ts`).
- **No authentication yet.** See §7: these routes must sit behind auth and per-startup access control before real founder data goes through them.

**Changes to existing code (additive):**
- `VisibilityStore.getRawResponses(runId)`, in all three backends.
- `AdvisorStore` gained action events and progress reports in all three backends. New Mongo collections: `ai_visibility_advisor_action_events` and `ai_visibility_advisor_progress_reports`.
- New `progress` section in the advisor config.
- The website-fetch check in `diagnose.ts` is now the shared `websiteFetchError` helper.
- `mainRoutes.ts` mounts the router.
- The advisor CLI uses the shared store helper. Its behaviour is unchanged.

**Where the build differs from this plan**

1. **The audit routes** (`POST/GET /audits`) **weren't built.** Starting an audit spends about 42 free-tier calls and runs for minutes, so it needs a job runner and auth first (decision 4 in §9).
2. **An extra read route** returns a stored progress report.
3. **No traces collection for progress.** Reports need no LLM calls, so there is nothing to log.
4. **Known limitation:** a status update reads the plan, changes it and writes it back. Two simultaneous updates to one plan can lose one status; the events keep both.

---

## 16. Phase 4: what was built

Grounded measurement (built but switched off) and the research export. Tests were written first and confirmed failing before the code. Offline suites: advisor 116 (10 new), AI Visibility tools 161 (6 new), audit graph 22, Business Model 88. `tsc --noEmit` is clean.

**Decision 1 (§9): built, off by default.** Free-tier search grounding is unclear for the repo's Gemini 3.x default:
- reports say it may be missing from the free tier for some 3.x models, or limited to a small shared monthly pool;
- the 2.5 family's 1,500 requests a day may be paid-tier only;
- free-tier users report 429 errors.

So the provider only runs when `AI_VISIBILITY_GROUNDED=true`. It has not been called live yet; a 2–3 call probe needs approval.

**Grounded provider** (`providers/gemini.ts`)
- `createGeminiProviderClient(model, { grounded: true })` binds the Gemini 2.0+ `googleSearch` tool and reports as provider `gemini_grounded`. Plain Gemini is unchanged.
- **Same model by default** (`AI_VISIBILITY_GROUNDED_MODEL` overrides it), so the two providers differ only in grounding. That gives a clean comparison for RQ3.
- **Citations:** grounded answers cite opaque `vertexaisearch.cloud.google.com` redirects. `groundedCitationsOf` replaces each one with the source domain Gemini gives as the chunk title, and drops it when the title isn't a domain. Without this, the audit's source trace would see no sources.
- **Audit wiring (additive):**
  - a `gemini_grounded` provider config at 6 requests a minute, one at a time;
  - the Gemini parse adapter reused;
  - the provider added to the default list only behind the env flag.

  Metrics report `gemini_grounded` as a separate model, and the response cache keeps it apart.
- **Advisor:** `grounded_models` now defaults to `["gemini_grounded"]`. A plan whose audit measured it re-checks after 21 days instead of 75, and its web fixes are marked `retrieval_days_to_weeks`.

**Research export** (`advisor/tools/researchExport.ts`, `advisor/research.ts`, CLI `advisor/exportResearch.ts`)

```text
npm run export:ai-visibility-research -- [--startup <id>] [--format csv|json] [--out <file>] [--named]
```

- **One row per action and follow-up audit**, or one row with empty follow-up columns when there's no follow-up yet. Columns cover:
  - plan context, category, rank, effort, impact and time to effect;
  - whether a grounded model was measured;
  - status, completion time and days from completion to the follow-up;
  - whether the action was published;
  - the verification metric with before, after and a signed `improvement` (positive = better);
  - the outcome, `comparable` and `model_changed`.

  Report rows use the report's snapshot of status and completion, so they describe the same moment as the outcome.
- **Summary** per category × grounded: outcome counts over done actions with a comparable follow-up, and `improved_share`. Pairs where the model version changed are set aside (`excluded_model_changed`), as §11 requires.
- **Anonymous by default:**
  - startups become `S001`, `S002`, ... in order of startup id, so labels are stable between exports;
  - published URLs are left out.

  `--named` keeps both. Plan and run ids hold only timestamps.
- **Notes** in the JSON: self-selection, the models measured, the model-changed exclusion, and that improvements only compare within one metric (rates and counts differ in scale).
- **CSV** follows RFC 4180. Text cells that start like a spreadsheet formula are prefixed with `'`; numbers are left as they are.
- **CLI only, by design.** The routes have no auth, and this reads every founder's data.

**Changes to existing code (additive):**
- `AdvisorStore.listPlans` and `listProgressReports`, in all three backends.
- The Gemini provider takes an optional `{ grounded, model }`.
- The audit config, adapters and deps changes described above.
- `.env.example` documents `AI_VISIBILITY_GROUNDED` and `AI_VISIBILITY_GROUNDED_MODEL`.
- New `package.json` script: `export:ai-visibility-research`.
- `advisor/stores.ts` now imports `config/dbConn` only when `MONGO_URI` is set, because `dbConn` loads `.env` as a side effect. Before this, importing the routes put the real `MONGO_URI` and Gemini keys into the importing process, including test processes. No test reached the database, since every test passed its own stores, but one written in a different order could have. A test now checks this in a fresh process.

**Not built:**
- Draft acceptance rate (§11) isn't recorded: there is no "draft used" signal yet.
- The grounded provider's citation handling is unconfirmed against a real grounded answer (see the probe below).

**Live probe (2026-12-17, 3 calls on the project's free-tier key):**

| Call | Result |
| --- | --- |
| `gemini-3.1-flash-lite`, grounded | 429 "You exceeded your current quota, please check your plan and billing details" |
| `gemini-2.5-flash-lite`, grounded | 404: the model is no longer available to new users (the API suggests `gemini-3.5-flash-lite`) |
| `gemini-3.1-flash-lite`, plain | OK in about 8 s |

The key's normal quota works, but grounding gets no free quota on it. Grounded measurement therefore needs billing, which the project's free-only constraint rules out. So the grounded provider stays off, and re-checks keep the 75-day wait. `gemini-3.5-flash-lite` wasn't tried; community reports say 3.5 grounding isn't on the free tier either.

If the flag were turned on anyway, every grounded call would fail with a retryable 429. The audit retries each call, then its circuit breaker stops after 5 consecutive failures, and the plain Gemini results are unaffected (each provider has its own limiter and breaker).

---

## 17. Real-company check (Canva) and three rule fixes

**The run.** A full audit and plan for Canva (2026-12-16, free tier, local files only):
- **Audit:** 42 questions and 29 follow-up re-reads. Status `partial`, because canva.com and G2 returned HTTP 403 to our fetcher. Composite 0.79, Canva mentioned in 100% of discovery answers.
- **Ground truth:** written by hand, with pricing taken from December 2026 third-party sources (Pro at $18 a month or $144 a year).

The first plan had 7 actions, but only the pricing fix and structured data were useful. Three rules caused the noise:

1. **Word-overlap fact verdicts on free text.** Gemini's correct but differently worded descriptions were judged "wrong" (16 product descriptions, 7 differentiator lists), which pulled accuracy down to 0.28.
   - **Fix:** a field whose wrong verdicts are all lexical becomes an `info` diagnosis ("verify a few answers; often a paraphrase") with no fix action.
   - Such a field no longer triggers the structured-data action on its own, and the headline no longer lists it as a top issue.
   - Any structured verdict on the field keeps the old severity.
2. **A refused fetch read as "crawlers blocked".** canva.com's bot protection returned 403 to our generic fetcher, but AI answers clearly know Canva.
   - **Fix:** a refusal (401/403/429) is dropped when some query type reaches `thresholds.visible_mention_rate` (0.5).
   - Otherwise it becomes an `info` diagnosis, and the action is titled "Check that AI crawlers can read your website".
   - A real outage (5xx, 404, timeout, DNS) stays a `warning` with the original action.
3. **Competitor gaps with no real gap.** Adobe Express won 1 answer while Canva led overall (100% vs 83%).
   - **Fix:** a competitor diagnosis needs the competitor to be mentioned more often than the startup, or to win at least `thresholds.competitor_wins_when_ahead` (3) answers.

**Tests first:** 12 new or changed tests, including `realCompany.test.ts`, which rebuilds the Canva audit's shape offline. Two existing expectations were changed on purpose and are commented in `diagnose.test.ts`:
- a lexical-only fact finding is now `info`, not `warning`;
- the "unreachable website" test now uses a low-visibility audit, and expects `info` for a 403.

Suites: advisor 124, tools 161, audit graph 22, Business Model 88; typecheck clean.

**Re-run on the same Canva audit:** 3 actions, all useful:
- fix pricing (Gemini quotes the old $15 / $120 price), with a fact-sheet draft;
- fix the founding year;
- add structured data.

The two description findings remain as notes to verify.

**Still open:**
- The founding-year finding depends on the ground truth: Canva was incorporated in 2012 but launched in 2013.
- The audit's lexical checker itself is unchanged. Its accuracy score still counts paraphrases as wrong, which matters for the investor-facing number.

---

## 18. Audit fix: free-text accuracy (after the Canva run)

The audit's free-text accuracy check had two faults, and on Canva they produced 14 "incorrect" descriptions out of 16 and an accuracy of 0.28:

1. **Wrong sentences taken as "the description".** These included a pricing sentence ("offers a tiered pricing structure"), a founding sentence ("was founded in 2013"), and section labels ('Canva: The "All-in-One" Content Machine').
   - **Fix:** description extraction (`parsing/claims.ts`) now skips sentences that match the pricing, founding or funding cues, since those facts have their own fields. It also skips "Name: Title-Case Label" headings.
2. **Low word overlap judged "incorrect".** Overlap can confirm that a paraphrase agrees with the truth, but it can't show a contradiction.
   - **Fix:** a new verdict, **`unverified`** (agreed with the user, as an additive contract change). It replaces `incorrect` for low-overlap descriptions and for differentiators that match nothing.
   - Unverified claims stay in `accuracy_diff` for review but are left out of `accuracy_score`, like `not_stated`.
   - They don't raise the `inaccurate_claims` flag.
   - When only unverified claims exist, accuracy is `null` (not evaluable) rather than 0.

   Structured checks (year, stage, pricing) are unchanged and still return `incorrect`.

**Contract:**
- `VERDICTS` gains `unverified` (`src/types/aiVisibility.ts`). The output schema accepts it, and stored runs from before stay valid.
- `config.verdict_values` no longer takes a value for `unverified`.
- The advisor already ignores the verdict: fact diagnoses look at `incorrect` and `partially_correct` only, and the progress metric scores only verifiable verdicts.

**Tests first:** 9 new or changed tests, including:
- `canvaAnswers.test.ts`, which runs the parser and accuracy check over the 18 real Canva direct and comparison answers saved in `fixtures/canva/canva_2026-12-16.json`;
- a full-audit test showing an unverified description in the output, out of the score, and without the flag.

Two existing expectations in `accuracy.test.ts` changed on purpose and are commented: "A gaming keyboard marketplace" and an unmatched differentiator list are now `unverified`. Three deliberate breaks were each caught. Suites: tools 168, audit graph 22, advisor 124, Business Model 88; typecheck clean.

**Effect on Canva, re-scored offline from the stored answers** (parser only, without the LLM re-reads):
- 13 descriptions are now `unverified`;
- accuracy is about **0.48**, down from 0.28 only because of real findings: the outdated $15 price, the 2013 founding year, and partly matching differentiators.

A full re-audit (about 70 calls) would confirm the number with the re-reads included.

**Limitation to state in the paper:** the check can no longer catch a wrong description by word overlap alone. A truly wrong in-category description ("a bookkeeping app" when the product is payroll) is reported as `unverified`, not `incorrect`. Catching it needs a semantic comparison (an embedding or an LLM judge), which this check deliberately avoids so that every verdict stays deterministic.

---

## 19. Open-weights models through Groq (after the free-tier limits)

**Why:** the Gemini free tier is the only paid-provider-free LLM in use, and most of an audit's calls are helper work rather than measurement. A Canva audit made about 42 measured calls but also about 29 re-reads, plus paraphrases and drafts. Moving the helper work elsewhere leaves Gemini's quota for the measured calls, and a second free model adds a second measured model to the study.

**Model choice:** the plan was Meta's Llama on Groq. Groq's deprecations page shows its Llama models shut down in 2026 (Llama 3.1 8B and 3.3 70B on 16 Aug 2026; Llama 4 Scout and Maverick earlier), so Groq's current open-weights models are used instead:
- **Audited:** `qwen/qwen3.8-27b` (Alibaba's Qwen, open weights), reported as model `qwen`.
- **Helper:** `openai/gpt-oss-20b` (OpenAI's open-weights model). Groq's free limits are per model (the docs list about 10 requests a minute and 100 a day), so using a different model keeps helper work from eating into the audited model's quota.

Both are settings. The account's limits page confirms 10 requests a minute, 100 a day, 8K tokens a minute and 200K tokens a day for each of the two models.

**What was built:**
- `src/services/groq.ts`: `createGroqModel` (LangChain's `ChatOpenAI` pointed at Groq's OpenAI-compatible API; new dependency `@langchain/openai`). Retries are off inside the client because `invokeStructured` and the audit's rate limiter already retry. Qwen gets `reasoning_format: "hidden"` so its thinking never reaches answers or JSON; gpt-oss rejects that parameter, so it is not sent there.
- `src/services/llm.ts`: `createHelperModel` picks Gemini (default) or Groq from `LLM_HELPER_PROVIDER`. Choosing Groq without `GROQ_API_KEY` is an error, never a silent fallback to Gemini.
- `structuredLlm.ts`: Gemini models keep the Gemini schema dialect; other models get the zod schema through tool calling (`method: "functionCalling"`). Validation and retries are shared.
- The audit's re-reads and paraphrases and the advisor's drafts now use `createHelperModel`.
- `providers/groq.ts`: the `qwen` provider. It answers from training data only (no search tool, no citations), strips any `<think>` block that leaks into the content, and refuses a non-Qwen model name so other answers are never reported as `qwen`. Shared answer-reading and timeout code moved to `providers/chat.ts`, which the Gemini provider also uses now.
- Config: `providers.qwen` (spacing set by the first live audit; see below) and guidance for Qwen in `model_heuristics`.

**Contract:** `KNOWN_MODELS` gains `qwen`. Reports now have a `mention_rate_by_model.qwen` key (`null` when Qwen was not audited), and a Gemini-only plan lists Qwen under `not_measured`. One advisor test expectation changed on purpose for that, with a comment.

**Settings** (all off by default; behaviour without them is unchanged): `GROQ_API_KEY`, `LLM_HELPER_PROVIDER=gemini|groq`, `GROQ_HELPER_MODEL`, `AI_VISIBILITY_OPEN_MODEL=true` to audit Qwen, `GROQ_AUDIT_MODEL`. An audit can run on Groq alone (no Gemini keys).

**Tests first:** 17 new tests (`openModels.test.ts`, three more in `structuredLlm.test.ts`), each seen failing first. Four deliberate breaks were each caught by the intended test: Qwen enabled without the flag, `<think>` not stripped, Gemini's schema sent to every model, and a silent Gemini fallback. Suites: tools 182, audit graph 22, advisor 124, Business Model 91; typecheck clean.

**Live check (2026-12-17, two calls):**
- **Structured helper on gpt-oss-20b:** correct, schema-valid output through tool calling in 0.5 s.
- **Qwen answer to a discovery query:** 4,116 characters in 2 s, no `<think>` text, served version `qwen/qwen3.8-27b`. It used 24 input and 1,018 output tokens.

**First live Canva audit with Groq (run `run_20261217T070207Z_bbd28f`, invalid):**
- Gemini: 42 of 42 calls succeeded.
- Qwen: 2 of 42. Groq's free tier also caps Qwen's **output at 1,000 tokens a minute** (not shown in the account's limits table), and refuses outright a request whose expected output is above it ("Request too large… Limit 1000, Requested 1019"). That error was classed as a retryable rate limit, so its retries counted toward the circuit breaker, which opened; the other 39 calls then failed without being sent.
- Helper re-reads: 31 of 34 failed with 429 on gpt-oss-20b's 8K tokens a minute. Three ran at once, unthrottled, at ~1,750 tokens each. Their answers became `undetermined`, so the run's Gemini metrics rest on 10 answers.

**Fixes (tests first; five deliberate breaks each caught):**
- **Helper throttle** (`services/groq.ts`): Groq helper models go through one rate limiter per model for the whole process, at 4 requests a minute (4 × 1,750 < 8,000). On a 429 that names a short wait ("try again in 12.8s"), the call waits that long and tries again, at most twice; a wait over a minute means the daily quota is gone, so it fails at once.
- **Answer cap for audited Qwen:** `max_tokens` 900, one call a minute, and retries spaced from 20 s so they wait for the next window.
- **Truncation is recorded:** an answer that stops at the cap (`finish_reason: "length"`) is stored with `truncated: true` in the raw response (and in the cross-run cache), and the report lists per model how many answers were cut off. Mentions late in a cut-off answer are missed, so state this in the paper.
- **"Request too large" is permanent** (`request_too_large`, not retried), so it can no longer trip the circuit breaker.
- **One model in both roles is refused:** helper calls and measured calls are rate-limited separately, each sized to one model's quota. So an audit with Groq helpers and Qwen audited won't start if `GROQ_HELPER_MODEL` and `GROQ_AUDIT_MODEL` name the same model (ignoring case and spaces). It stops with an error before any call is made.

The invalid run was deleted from the local store, so later Canva reports compare against `run_20261216T194154Z_f857e9`.

**Audited model switched to gpt-oss-120b.** Even with the fixes, Qwen's 1,000 output tokens a minute made an audit take ~45 minutes. The account's limits table lists gpt-oss-120b at 10 requests a minute, 100 a day, 8K tokens a minute and 200K a day. It shows no output limit, and a live call wrote 2,276 tokens without being refused. Its answers are long (~2,360 tokens with reasoning), so it is spaced at 3 calls a minute: **~14 minutes for 42 questions**, running alongside Gemini, with no answer cap.
- The provider id follows the model family: `gpt_oss` (default) or `qwen` (still available through `GROQ_AUDIT_MODEL`, with its cap). An unknown family is refused.
- `KNOWN_MODELS` gains `gpt_oss`.
- The helper (`gpt-oss-20b`) comes from the same family as the audited model, but they are separate models with separate quotas. The paper should say that the helper model only re-reads ambiguous answers; it never produces the answers being measured.

**Time and budget per audit:** about 42 Qwen calls at one a minute, so **about 45 minutes**. Helper re-reads at 4 a minute add up to about 10 minutes, running alongside. With 100 requests a day per model, that allows about two audits a day.

**For the paper:** Qwen is a free open-weights model, not one of the assistants people use day to day, so its results show how the open web is absorbed into a model's training data, not what users of a commercial assistant see. Report it separately from Gemini, and record the served model version with each run, since Groq retires models on short notice.
