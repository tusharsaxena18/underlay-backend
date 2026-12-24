# UnderLay: agent roadmap and AI visibility research

As of 2026-12-16.

UnderLay has built 1 of its 7 planned specialist agents (Business Model) and the AI Visibility layer. This doc proposes the next agents to build and a research paper built on the AI Visibility layer.

## Where things stand

- **Built:** the Business Model agent (LangGraph, with provenance tags, fixed confidence scores and a trace) and the AI Visibility agent (9 tools, scoring version v1, comparison between runs).
- **Not built:** the orchestrator ([orchestrator.ts](../src/agents/orchestrator.ts)) only has a `/health` route. Six of the seven specialist agents in the architecture don't exist yet.
- **Constraint:** only Gemini's free tier is available. That limits what's practical and shapes the research design.

## The six specialist agents still to build

Each should follow the Business Model agent's pattern: every finding tagged extracted, inferred or benchmarked, a fixed confidence score, a trace, and zod-checked output.

| Agent | What it does | Free data sources |
| --- | --- | --- |
| Traction | Users, revenue, growth rate and retention from the pitch deck. Checks the deck's claims against public signals. | Deck, GitHub stars, app store reviews and rank, Product Hunt, website traffic estimates |
| Financial Analysis | Burn, runway and revenue quality. The Business Model agent already hands cash and burn to this agent. | Deck, uploaded financials |
| Market Intelligence | Market size (top-down and bottom-up), competitor list, market timing. Plan: [market.md](market.md) | Public reports, news, a competitor discovery tool |
| Founder DNA (Founder Background) | Prior startups, how well each founder's background fits the problem, how complete the team is. Plan: [founderDNA.md](founderDNA.md) | LinkedIn and GitHub text the founder provides, news |
| Technical Due Diligence | Code quality, tech stack, how defensible the technology is, security posture | Public GitHub repo, the website's tech stack, patents |
| Risk Assessment | Regulatory, concentration, key-person and market risk. Runs last and uses the other agents' outputs. | Other agents' outputs, a fixed list of risk types |

## New agents beyond the original seven

The cross-agent consistency checker is the most valuable addition, because contradictions between sources are what investors care about most.

| Agent | What it does | Why it matters |
| --- | --- | --- |
| Cross-agent consistency checker | Finds contradictions between agents, e.g. Business Model's CAC × new customers doesn't match Financial Analysis's marketing spend, or Traction's user count conflicts with the deck | Enforces the rule that every claim must be traceable to a source |
| Claim verification | Pulls each factual claim from the deck ("#1 in X", "10k users", "partnered with Y") and grades it supported, contradicted or unverifiable | Turns deck claims into evidence-backed findings |
| Ground-truth builder | Crawls the startup's website to fill in AI Visibility's ground truth automatically | Ground truth currently comes only from the founder, which biases the accuracy score and the research |
| Competitor discovery | Finds competitors instead of relying on the founder's list, which tends to leave out strong ones | Feeds Market Intelligence and AI Visibility's comparison queries |
| AI visibility advisor | Turns visibility results into fixes for the founder: missing comparison pages, inconsistent descriptions, no Wikipedia or Crunchbase entry | A product feature that also connects to the research on generative engine optimization |

## Recommended lineup

The recommended lineup is six specialist agents plus one agent that combines their findings, down from the 12 candidates above. Several candidates work better as tools inside an agent than as agents of their own. Fewer agents also means fewer Gemini calls, which matters on the free tier.

| Candidate | Verdict | Why |
| --- | --- | --- |
| Business Model | **Keep** | Already built, and its scope is clear |
| Traction | **Merge** with Financial Analysis | Both read the same deck slides and the same numbers, such as revenue and growth. As two agents they would extract revenue twice and could disagree. Early-stage decks rarely have enough financial data to justify two agents. |
| Financial Analysis | **Merge** into "Traction & Financials" | Same reason. Keep it separate only if UnderLay targets later-stage startups with real financial statements. |
| Market Intelligence | **Keep** | It takes over competitor discovery |
| Founder DNA (Founder Background) | **Keep, with limits** | Use only information the founder provides plus public professional records. Never infer age, gender or background, both for fairness and because investors will check this. Identity resolution gates every check, so a namesake's record is never used, and "unverifiable" stays separate from "mismatch". See [founderDNA.md](founderDNA.md). |
| Technical Due Diligence | **Keep, run only when there's evidence** | Many startups have no public repo. Run it only when there's a repo or the technology is the moat, and otherwise return "insufficient evidence". |
| Risk Assessment | **Merge** with the consistency checker | It already runs last and reads every other agent's output. Finding contradictions across agents belongs in that same step. |
| AI Visibility | **Keep** | Already built, and it's the core of the research paper |
| Cross-agent consistency checker | **Merge** into Risk Assessment | Same reason as above |
| Claim verification | **Make it a shared tool, not an agent** | Traction, Founder and Market all need to check claims. One shared tool for verifying claims avoids three copies of the same logic. |
| Competitor discovery | **Make it a tool in Market Intelligence** | AI Visibility then uses its output for comparison queries |
| Ground-truth builder | **Make it a shared intake step** | Build one company profile, from the website plus founder input, before any agent runs. Every agent uses it, not just AI Visibility. |
| AI visibility advisor | **Make it a mode of AI Visibility** | It's founder-facing advice. Investor output must stay neutral, so keep it as a separate output section, not an agent. |

**Shared steps that run before the agents (not agents):**

- **Company profile intake:** one normalized profile that every agent reads
- **Claim verification tool:** used by any agent that checks claims

**Specialist agents (these can run in parallel):**

1. Business Model (built)
2. Traction & Financials
3. Market Intelligence, including competitor discovery (plan: [market.md](market.md))
4. Founder DNA (Founder Background) (built)
5. Technical Due Diligence, run only when there's evidence
6. AI Visibility (built), with the founder-advice mode

**Final step:**

7. **Risk & Consistency:** collects flags from every agent, finds contradictions between them and adds risks that span areas (regulatory, key-person, concentration)

The ML prediction layer stays separate. It's a model trained on past startup outcomes, not an agent.

**Open decision:** merging Traction with Financial Analysis departs from the seven-agent architecture in [CLAUDE.md](CLAUDE.md). The Business Model docs also already name a "Financial Forensics" agent as the one that takes over cash and burn. If the team or the paper treats the seven agents as fixed, keep them separate and give each a strict boundary over which numbers it owns.

**How agents get their inputs: parallel from shared intake, sequential only where needed**

There are two ways to feed the agents. A shared intake step can give every agent the same inputs so they run in parallel, or one agent's output can become the next agent's input so they run in sequence. Use parallel as the default and chain only where the data truly depends on it.

```
Stage 0: intake (runs once)
  deck + founder input → one typed company context, every fact carrying its source
  shared tools: cached search, page fetch, claim verification, competitor discovery
        │
Stage 1: in parallel, each agent reads the same context
  Business Model ‖ Traction & Financials ‖ Market Intelligence ‖ Founder DNA ‖ Tech DD ‖ AI Visibility
        │  barrier: wait for all
Stage 2: sequential, needs every agent's output
  Risk & Consistency → orchestrator combines the results
```

Why parallel from shared inputs:

- **Errors don't snowball.** In a chain, a guess by one agent becomes a "fact" for the next. For example, a benchmarked CAC from Business Model would look like a stated number to Financials. When every agent works from the original inputs, each claim traces to a source, not to another agent's conclusion.
- **Failures stay contained.** If one agent times out, the others still finish and the run is `partial`. In a chain, everything after the failure is lost.
- **Speed.** Total time is about the slowest agent, not the sum of all of them.
- **No duplicate work.** The deck is parsed once, and there is one canonical company name and domain and one search cache. This keeps the free-tier search and Gemini limits from being spent several times over.
- **Loose coupling.** Each agent depends only on the company context schema, not on other agents' output formats.

Where sequential is right:

- **Risk & Consistency** compares agents against each other, so it runs last.
- **Competitor discovery** feeds AI Visibility's comparison queries. Run it as a shared tool in Stage 0 so AI Visibility doesn't have to wait for Market Intelligence.
- When one agent must use another's computed result, pass it as an explicit typed input marked with the agent it came from, and treat it as inferred, not verified.

In LangGraph: an intake node, a `Send` fan-out to the agents, a barrier edge, then the Risk node. Founder DNA's team graph already uses this pattern. The rules for code are in [AGENTS.MD](../AGENTS.MD).

**Suggested build order:**

1. Orchestrator and company profile intake, so agents share one input and can be combined
2. Traction & Financials
3. Risk & Consistency, which needs at least two agents to compare
4. Competitor discovery in Market Intelligence, before the main research runs
5. The remaining specialist agents

## Research paper: how AI models see early-stage startups

Most startups are long-tail entities: little is written about them online. Earlier work shows LLMs are much less accurate about such entities (Mallen et al. 2023, *When Not to Trust Language Models*; Kandpal et al. 2023, *Large Language Models Struggle to Learn Long-Tail Knowledge*). Nobody has measured this systematically for early-stage startups, or asked whether investors should care. That is the gap this paper fills.

| # | Research question | Supported by the current code? |
| --- | --- | --- |
| RQ1 | **Recognition vs. recommendation gap.** Models describe a startup when asked by name but rarely recommend it in category or problem queries. How large is the gap? | Mostly: both query types already exist |
| RQ2 | **Error types.** Made-up founding year or pricing, confusion with a similarly named company, outdated description, credit given to a competitor | Partly: the parser extracts claims but doesn't classify errors |
| RQ3 | **Training data vs. search grounding.** Does Gemini with Google Search grounding see startups the plain model misses? Fits the free tier. | No: needs a grounding setting on the provider |
| RQ4 | **Measurement reliability.** How much do scores vary across repeated runs, reworded queries and temperature? How many samples give a stable score? | No: each query runs once at temperature 0.2 |
| RQ5 | **LLM-as-judge validity.** Gemini scores Gemini's own answers. How well does it agree with human labels (Cohen's κ), and does it favor its own answers? | No: needs a human-labeled sample |
| RQ6 | **Predictive value.** Does AI visibility correlate with funding stage and traction? | Not until the Traction and Financial agents exist |
| RQ7 | **Drift over time.** How does visibility change when the model version changes? | Yes: comparison between runs already exists |

### Weak points a reviewer would raise

- **Arbitrary weights.** The composite score weights in [calculateVisibilityScore.ts](../src/agents/aiVisibility/tools/calculateVisibilityScore.ts) (mention 0.25, position 0.2, accuracy 0.25, sentiment 0.15, competitive fairness 0.15) have no stated justification. Add a sensitivity analysis, or report each component next to the composite.
- **One sample per query.** Without repeats there is no variance or confidence interval.
- **Same model answers and judges.** [parseAIResponse.ts](../src/agents/aiVisibility/tools/parseAIResponse.ts) uses Gemini to judge Gemini. A different Gemini model as judge helps; human validation helps more.
- **One provider.** The provider list only accepts `"gemini"`. With free models only, frame the paper as a deep study of one model family (several Gemini versions, with and without grounding), not a comparison across vendors, and state this as a limitation. Locally run open-weight models are a cheap way to add a second family if hardware allows.
- **Fixed English templates.** Reworded queries test whether results hold beyond the template wording.

### Proposed paper structure

1. **Benchmark dataset:** about 100–300 startups grouped by how often they appear in public sources, with verified ground truth. Possibly a contribution in its own right.
2. **Measurement method** with tested reliability (RQ4, RQ5).
3. **Results:** the recognition vs. recommendation gap, error types and the effect of grounding (RQ1–RQ3).
4. **Implications** for investor due diligence (RQ6) and for founders (the AI visibility advisor).

Related work to cite as well: Aggarwal et al., *GEO: Generative Engine Optimization* (KDD 2024); Zheng et al. 2023, *Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena*.

## Code gaps to close before the research runs

1. Repeated samples per query, configurable temperature, and the seed and model version stored with each response.
2. A grounding on/off setting for the Gemini call, and a separately chosen model for judging.
3. An error-type field in the parser's output.
4. Export of raw runs to CSV or JSON for analysis (`persistVisibilityRun` already stores them).
