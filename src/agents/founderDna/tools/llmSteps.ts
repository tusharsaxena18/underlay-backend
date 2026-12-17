// src\agents\founderDna\tools\llmSteps.ts
// LLMs only read text here. They never decide identity, verdicts or confidence, and every entry they return
// must quote its source so code can check it. Prompts receive roles, companies and dates only.
import { createGeminiModel } from "../../../services/gemini";
import { invokeStructured } from "../../../services/structuredLlm";
import {
    ClaimExtractionSchema,
    IndustryOverlapSchema,
    NewsReadSchema,
    SnippetEntriesSchema,
    SummarySchema,
    type FounderDnaLlmSteps,
    type SearchResult,
} from "../../../types/founderDna";

const numbered = (results: SearchResult[]): string =>
    results.map((r, i) => `[${i}] ${r.title}\n${r.snippet}${r.published_at ? `\n(published ${r.published_at})` : ""}`).join("\n\n");

export function createGeminiLlmSteps(modelName: string): FounderDnaLlmSteps {
    const model = createGeminiModel(modelName);
    return {
        async extractClaims(founderName, background) {
            const out = await invokeStructured(model, ClaimExtractionSchema, "founder_claims", `Split this founder background into atomic, checkable claims about ${founderName}.
Rules:
- One fact per claim: "co-founded X, acquired by Y in 2021" is a founding claim and an exit claim.
- "quote" must be copied exactly from the text. Do not add anything the text does not say.
- type: role (held a title at a company), company (worked at a company), founding (founded or co-founded), exit (a company was acquired), education, other.
- Fill company/title/years/acquirer/institution only when stated; otherwise null.
- Ignore opinions and adjectives ("visionary", "world-class").

Text:
${background}`);
            return out.claims;
        },

        async structureSnippets(founderName, snippets) {
            const out = await invokeStructured(model, SnippetEntriesSchema, "founder_snippet_entries", `These search results are about ${founderName}. List each job (company, title, years) that a result states for this person.
Rules:
- source_index is the [number] of the result. "quote" must be copied exactly from that result's text.
- Only jobs held by ${founderName}; skip other people. Years only if stated. current=true only if the text says so (e.g. "currently", "present").

Results:
${numbered(snippets)}`);
            return out.entries;
        },

        async readNews(founderName, results) {
            const out = await invokeStructured(model, NewsReadSchema, "founder_news_read", `For each news result, decide:
- about_person: is it about ${founderName} specifically ("yes"), clearly someone else or no person ("no"), or impossible to tell ("unclear")?
- adverse: does it report litigation, regulatory action, criminal charges, fraud allegations or financial distress involving that person?
- category of the adverse matter, and a short exact quote.
Read only what the text says; do not assume.

Results:
${numbered(results)}`);
            return out.results;
        },

        async industryOverlap(startupDescription, companies) {
            const out = await invokeStructured(model, IndustryOverlapSchema, "founder_industry_overlap", `Startup: ${startupDescription}

Which of these companies operate in the same industry or serve the same customers as the startup? Return only those, each with a one-line reason. Use only the company names; if you do not know a company, leave it out.

Companies:
${companies.map((c) => `- ${c}`).join("\n")}`);
            return out.related;
        },

        async summarize(facts) {
            const out = await invokeStructured(model, SummarySchema, "founder_summary", `Write a 1–3 sentence neutral summary for an investor from these structured findings only. Do not add facts. Say plainly what could not be verified. Never describe an employment gap as negative, and never treat an adverse news hit as established fact.

Findings:
${facts}`);
            return out.summary;
        },
    };
}
