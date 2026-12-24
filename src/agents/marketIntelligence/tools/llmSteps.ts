// src\agents\marketIntelligence\tools\llmSteps.ts
// LLMs only read text here. They never compute a market size, a variance, a position or a classification, and
// every entry they return must quote its source so tools/figures.ts and the other checks can verify it.
import { createGeminiModel } from "../../../services/gemini";
import { renderSources } from "../../../services/search/sourceText";
import { invokeStructured } from "../../../services/structuredLlm";
import {
    CATEGORY_TYPES,
    CategoryTypeSchema,
    CompetitorReadSchema,
    CueReadSchema,
    FigureReadSchema,
    FundingReadSchema,
    POSITIONING_CUES,
    PopulationReadSchema,
    ScopeReadSchema,
    SummarySchema,
    type MarketIntelInput,
    type MarketLlmSteps,
} from "../../../types/marketIntelligence";

const market = (input: MarketIntelInput): string =>
    `Category: ${input.category}\nCustomers (ICP): ${input.icp}\nProblem: ${input.problem_statement}\nGeography: ${input.geography}`;

export function createGeminiLlmSteps(modelName: string): MarketLlmSteps {
    const model = createGeminiModel(modelName);
    return {
        async classifyCategory(input) {
            return invokeStructured(model, CategoryTypeSchema, "market_category_type", `Classify this startup's market into one type: ${CATEGORY_TYPES.join(", ")}.
- horizontal_saas: software sold to many industries for one function. vertical_saas: software for one industry.
- marketplace: matches a supply side with a demand side. dev_tools: products whose users are software developers.
- other: none of these fits.
"quote" must be copied exactly from the text below and show why. "wikipedia_topic": the general encyclopedia topic for this market (a concept, not a company).

${market(input)}`);
        },

        async readFigures(input, sources) {
            const out = await invokeStructured(model, FigureReadSchema, "market_size_figures", `List every market-size figure (total revenue or spend of a market) stated in these sources.
Rules:
- source_index is the [number] of the source. "quote" must be copied exactly from that source and contain the number.
- amount + scale as written ("$4.2 billion" = 4.2, billion; "₹1,200 crore" = 1200, crore). currency: ISO code ("USD" for $, "INR" for ₹ or Rs).
- market_year: the year the value describes (a forecast "by 2030" is 2030). publish_year: when the source was published, only if the source shows it.
- definition: the market exactly as the source names it. geography: as stated, else null.
- methodology: top_down_analyst (an analyst or research firm's report), bottom_up (built from customer counts × price), vendor_market_map (a vendor's own estimate). Only if the source shows it; methodology_quote must be copied exactly from the source. Otherwise both null.
- cagr_pct: the growth rate the same source states for this market, else null.
- Do not list company revenues, funding amounts or user counts.

Market being researched (for context only; list figures even if they cover a different scope):
${market(input)}

Sources:
${renderSources(sources)}`);
            return out.figures;
        },

        async readPopulation(input, sources) {
            const out = await invokeStructured(model, PopulationReadSchema, "market_population_counts", `List every count of organisations or people stated in these sources that could size this customer group: ${input.icp} (${input.geography}).
Rules:
- source_index is the [number] of the source. "quote" must be copied exactly and contain the number.
- amount + scale as written ("45,000" = 45000, none; "1.2 million" = 1.2, million; "6.3 crore" = 6.3, crore; "45 lakh" = 45, lakh).
- description: what is counted, as the source says. geography and year only if stated.

Sources:
${renderSources(sources)}`);
            return out.counts;
        },

        async labelScope(input, items) {
            const out = await invokeStructured(model, ScopeReadSchema, "market_scope_labels", `Label each item against the startup below. There are two kinds of item, compared differently.

[market_size] items are market definitions. Compare them with the startup's product market (category, customers, geography):
- matches: the same market, or close enough to compare directly.
- broader: includes this market plus adjacent ones, or a wider geography.
- narrower: only part of this market (a sub-segment or smaller geography).
- different: another market.

[customer_count] items count businesses or people. Compare them ONLY with the startup's customers (ICP) and geography, never with the product category: a count of the target customers is not a software market.
- matches: the same customer group in the same geography (e.g. "MSMEs in India" for an ICP of Indian MSMEs).
- broader: a wider group or geography (e.g. all businesses, or people employed rather than businesses).
- narrower: a sub-group (e.g. only medium enterprises, or one state).
- different: another group.

same_category: for [market_size], true when it is the same product category even if geography or customers differ. For [customer_count], true when it counts the ICP itself.
Give a short reason naming what differs.

Startup:
${market(input)}

Items:
${items.map((i) => `${i.id} [${i.kind}]: ${i.definition} (geography: ${i.geography})`).join("\n")}`);
            return out.labels;
        },

        async readCompetitors(input, sources) {
            const out = await invokeStructured(model, CompetitorReadSchema, "market_competitor_names", `List companies or products these sources present as offering ${input.category} for ${input.icp}, or as alternatives or competitors to those named.
Rules:
- source_index is the [number] of the source. "quote" must be copied exactly from that source and contain the name.
- Company or product names only, as written. Skip publishers, review sites, investors and generic terms.

Sources:
${renderSources(sources)}`);
            return out.names;
        },

        async readFunding(sources) {
            const out = await invokeStructured(model, FundingReadSchema, "market_funding_deals", `List every funding round these sources announce (a company raising money from investors).
Rules:
- source_index is the [number] of the source. "quote" must be copied exactly from that source and name the company.
- company as written. amount + scale only if stated, else amount null and scale "none". currency ISO code if stated.
- round: e.g. "Seed", "Series A", if stated. year and month of the announcement only if the source shows them.
- Skip acquisitions, IPOs, grants and debt facilities.

Sources:
${renderSources(sources)}`);
            return out.deals;
        },

        async readCues(sites) {
            const out = await invokeStructured(model, CueReadSchema, "market_positioning_cues", `For each website text, list which of these cues it shows: ${POSITIONING_CUES.join(", ")}.
Meanings: free_tier (a free plan), self_serve_signup (sign up without talking to sales), public_pricing (prices shown), low_price_point (a plan under about $50/month), contact_sales ("contact sales", "book a demo"), custom_pricing ("custom" or "contact us" pricing), enterprise_security (SSO, SOC 2, audit logs), api_or_sdk, single_product (one focused product), multi_product_platform (several products or modules), many_integrations (a large integration list), single_vertical_focus (built for one industry), multi_vertical (serves many industries), end_to_end_workflow (covers a whole workflow), supply_side_focus / demand_side_focus (a marketplace aimed mainly at sellers/providers or at buyers).
Rules: only cues the text shows. "quote" must be copied exactly from that site's text.

${sites.map((s) => `--- site_id ${s.site_id} (${s.name}) ---\n${s.text}`).join("\n\n")}`);
            return out.cues;
        },

        async summarize(facts) {
            const out = await invokeStructured(model, SummarySchema, "market_summary", `Write a 2-3 sentence neutral verdict on this market for an investor, using only these facts. Do not add numbers, judgements or advice that the facts do not contain. Say plainly where the evidence is thin or contested.

${facts}`);
            return out.summary;
        },
    };
}
