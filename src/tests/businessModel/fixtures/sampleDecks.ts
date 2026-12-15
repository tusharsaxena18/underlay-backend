// Mock startups and stubbed LLM responses so the Business Model graph can run offline.
import path from "path";
import type {
    BusinessModelInput,
    BusinessModelLlmSteps,
    FieldMapperResponse,
    MoatClassifierResponse,
    NarrativeResponse,
} from "../../../types/businessModel";

export const BENCHMARK_FIXTURE = path.join(__dirname, "benchmarks.test.json");

export const baseInput = (document: string, overrides: Partial<BusinessModelInput> = {}): BusinessModelInput => ({
    startup_name: "Acme Analytics",
    document,
    category: "B2B analytics",
    stage: "seed",
    sector: "test_saas",
    ...overrides,
});

/** Every core metric stated explicitly. */
export const STATED_DECK = `Slide 1
Acme Analytics: self-serve analytics for mid-market retailers.
Slide 5
Pricing: $200 per seat per month, annual contracts.
Slide 8
Unit economics: CAC $1,200 | LTV $7,200 | payback 8 months | gross margin 75%.
Slide 9
Proprietary purchase-data network: every new retailer improves benchmarks for all others.`;

export const STATED_MAPPER: FieldMapperResponse = {
    currency: "USD",
    pricing_strategy: { value: "Per-seat SaaS, $200/seat/month on annual contracts", slide: 5, evidence: "$200 per seat per month" },
    fields: [
        { field: "cac", value: 1200, unit: "USD", slide: 8, read_from: "text", evidence: "CAC $1,200", low: null, high: null },
        { field: "ltv", value: 7200, unit: "USD", slide: 8, read_from: "text", evidence: "LTV $7,200", low: null, high: null },
        { field: "payback_period_months", value: 8, unit: "months", slide: 8, read_from: "text", evidence: "payback 8 months", low: null, high: null },
        { field: "gross_margin_pct", value: 75, unit: "%", slide: 8, read_from: "text", evidence: "gross margin 75%", low: null, high: null },
    ],
};

/** No core metric stated, but all are derivable from adjacent figures. */
export const DERIVABLE_DECK = `Slide 3
ARPU of $100 per customer per month; monthly churn 4%.
Slide 4
Last quarter we spent $60,000 on sales and marketing and signed 120 new customers.
Slide 6
Price $100/month, hosting and support cost $25 per customer per month.`;

export const DERIVABLE_MAPPER: FieldMapperResponse = {
    currency: "USD",
    pricing_strategy: { value: "Flat $100/month subscription", slide: 6, evidence: "Price $100/month" },
    fields: [
        { field: "arpu_monthly", value: 100, unit: "USD", slide: 3, read_from: "text", evidence: "ARPU $100/month", low: null, high: null },
        { field: "monthly_churn_pct", value: 4, unit: "%", slide: 3, read_from: "text", evidence: "monthly churn 4%", low: null, high: null },
        { field: "marketing_spend", value: 60000, unit: "USD", slide: 4, read_from: "text", evidence: "$60,000 S&M last quarter", low: null, high: null },
        { field: "new_customers", value: 120, unit: "count", slide: 4, read_from: "text", evidence: "120 new customers", low: null, high: null },
        { field: "price_per_unit", value: 100, unit: "USD", slide: 6, read_from: "text", evidence: "Price $100/month", low: null, high: null },
        { field: "cogs_per_unit", value: 25, unit: "USD", slide: 6, read_from: "text", evidence: "$25 cost per customer", low: null, high: null },
    ],
};

/** Vision-only style deck: no numbers at all. */
export const EMPTY_DECK = `Slide 1
We are building the future of retail with AI.
Slide 2
Our mission is to empower every shop owner.`;

export const EMPTY_MAPPER: FieldMapperResponse = {
    currency: "Unknown",
    pricing_strategy: { value: null, slide: null, evidence: null },
    fields: [],
};

/** No figures at all, but the deck's currency is known, so monetary benchmarks can apply. */
export const EMPTY_USD_MAPPER: FieldMapperResponse = { ...EMPTY_MAPPER, currency: "USD" };

export const STATED_MOAT: MoatClassifierResponse = {
    moats: [{ type: "network_effects", stated: true, slide: 9, evidence: "Each new retailer improves benchmarks for all others." }],
    thin_wrapper_risk: "low",
};

export const NO_MOAT: MoatClassifierResponse = { moats: [], thin_wrapper_risk: "medium" };

export const NARRATIVE: NarrativeResponse = {
    summary: "Unit economics are stated in the deck and internally consistent; moat claims rest on a data network effect.",
    extra_flags: [
        { severity: "LOW", category: "Customer Concentration", issue: "Early revenue may depend on a few retailers.", recommendation: "Ask for revenue by customer." },
        // Duplicates a rule-flag topic and must be filtered out.
        { severity: "HIGH", category: "CAC Provenance", issue: "dup", recommendation: "dup" },
    ],
};

export function stubSteps(mapper: FieldMapperResponse, moat: MoatClassifierResponse, overrides: Partial<BusinessModelLlmSteps> = {}): BusinessModelLlmSteps {
    return {
        extractVision: async () => { throw new Error("vision should not run for text decks"); },
        mapFields: async () => mapper,
        classifyMoat: async () => moat,
        narrate: async () => NARRATIVE,
        ...overrides,
    };
}
