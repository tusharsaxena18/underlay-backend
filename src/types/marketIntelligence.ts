// src\types\marketIntelligence.ts
// Market Intelligence agent: input and output contracts (spec §1 and §8, with the extensions listed in
// docs/market.md), the internal records the reconciliation engine works on, and the LLM-read schemas.
import { z } from "zod";
import type { CompetitorRead, CompetitorRecord } from "./competitors";
import type { SearchResult, SourceLogEntry as SharedSourceLogEntry, SourceText } from "./search";

// ==================== Enums ====================

export const STAGES = ["pre_seed", "seed", "series_a", "series_b"] as const;
export const CATEGORY_TYPES = ["horizontal_saas", "vertical_saas", "marketplace", "dev_tools", "other"] as const;
export const METHODOLOGIES = ["top_down_analyst", "bottom_up", "vendor_market_map"] as const;
export const SCOPE_LABELS = ["matches", "broader", "narrower", "different"] as const;
export const VARIANCE_FLAGS = ["low", "moderate", "high", "insufficient_data"] as const;
export const SANITY_RESULTS = ["inside", "above", "below", "no_range"] as const;
/** How a founder's claimed SOM compares with the SAM and, when one is sourced, the stage-norms capture rate. */
export const SOM_VERDICTS = ["within_benchmark", "above_benchmark", "exceeds_sam", "no_benchmark", "not_comparable"] as const;
export const DIRECTIONS = ["up", "flat", "down", "unknown"] as const;
export const LEVELS = ["low", "established", "unknown"] as const;
export const TIMING_CLASSES = ["growing", "declining", "emergent", "stable", "insufficient_data"] as const;
export const TRAFFIC_TRENDS = ["growing", "flat", "declining", "unknown"] as const;
export const TIMING_SIGNALS = ["search_interest", "funding_velocity", "competitor_traffic"] as const;
// lakh (1e5) and crore (1e7) are how Indian sources write counts and amounts ("6.3 crore MSMEs").
export const SCALES = ["thousand", "lakh", "million", "crore", "billion", "trillion", "none"] as const;
export const MI_SOURCES = ["web_search", "news_search", "page_fetch", "tranco", "wikipedia"] as const;
/** Site-copy cues the positioning axes are scored from. The LLM only reports which cues a site shows. */
export const POSITIONING_CUES = [
    "free_tier", "self_serve_signup", "public_pricing", "low_price_point", "contact_sales", "custom_pricing",
    "enterprise_security", "api_or_sdk", "single_product", "multi_product_platform", "many_integrations",
    "single_vertical_focus", "multi_vertical", "end_to_end_workflow", "supply_side_focus", "demand_side_focus",
] as const;

export type Stage = (typeof STAGES)[number];
export type CategoryType = (typeof CATEGORY_TYPES)[number];
export type Methodology = (typeof METHODOLOGIES)[number];
export type ScopeLabel = (typeof SCOPE_LABELS)[number];
export type VarianceFlag = (typeof VARIANCE_FLAGS)[number];
export type SanityResult = (typeof SANITY_RESULTS)[number];
export type Direction = (typeof DIRECTIONS)[number];
export type Level = (typeof LEVELS)[number];
export type TimingClass = (typeof TIMING_CLASSES)[number];
export type TrafficTrend = (typeof TRAFFIC_TRENDS)[number];
export type TimingSignalName = (typeof TIMING_SIGNALS)[number];
export type Scale = (typeof SCALES)[number];
export type MiSourceName = (typeof MI_SOURCES)[number];
export type PositioningCue = (typeof POSITIONING_CUES)[number];
export type MiSourceLogEntry = SharedSourceLogEntry<MiSourceName>;

// ==================== Input (spec §1, plus optional extensions) ====================

const samConstraintSchema = z.object({
    description: z.string().trim().min(1),
    /** Share of the TAM the constraint keeps, 0..1. Provided by the founder, so it is input-sourced. */
    share: z.number().gt(0).max(1),
    source_url: z.string().url().optional(),
});

/**
 * The founder's own SOM. The agent never estimates SOM: the capture share is a forecast, not a sourced fact. It
 * checks this claim against the SAM it built and, when sourced, the stage-norms capture rate.
 */
const claimedSomSchema = z.object({
    value: z.number().positive(),
    currency: z.string().trim().length(3).default("USD"),
    horizon_years: z.number().int().min(1).max(10),
    /** Where the claim was made, e.g. "pitch deck, slide 12". */
    source: z.string().trim().min(1),
});

export const MarketIntelInputSchema = z.object({
    company_id: z.string().trim().min(1),
    stage: z.enum(STAGES),
    category: z.string().trim().min(1),
    icp: z.string().trim().min(1),
    problem_statement: z.string().trim().min(1),
    geography: z.string().trim().min(1),
    known_competitors: z.array(z.string().trim().min(1)).default([]),
    unit_economics: z.object({
        target_price_point: z.number().nonnegative(),
        pricing_model: z.string().trim().default(""),
        currency: z.string().trim().length(3).default("USD"),
    }),
    // Extensions (docs/market.md): name and site keep the startup out of its own competitor list and place it
    // on the grid; constraints narrow TAM to SAM.
    company_name: z.string().trim().min(1).optional(),
    website_url: z.string().url().optional(),
    sam_constraints: z.array(samConstraintSchema).max(5).default([]),
    claimed_som: claimedSomSchema.optional(),
});

export type MarketIntelInput = z.infer<typeof MarketIntelInputSchema>;
export type SamConstraint = z.infer<typeof samConstraintSchema>;
export type SomVerdict = (typeof SOM_VERDICTS)[number];

// ==================== Collected records ====================

/** A market-size figure that passed the metadata check. Values are in whole currency units. */
export interface MarketFigure {
    id: string;
    value: number;
    currency: string;
    market_year: number;
    publish_year: number;
    definition: string;
    geography: string;
    methodology: Methodology;
    /** Annual growth as a fraction (0.12 = 12%), when the same source states one. */
    stated_cagr: number | null;
    quote: string;
    url: string;
    publisher: string;
    round: number;
}

export interface DiscardedFigure {
    url: string;
    quote: string;
    reason: string;
}

export interface PopulationCount {
    id: string;
    count: number;
    description: string;
    geography: string;
    year: number | null;
    quote: string;
    url: string;
    publisher: string;
}

export interface FundingDeal {
    company: string;
    amount_usd: number | null;
    round: string | null;
    /** "YYYY-MM" or "YYYY". */
    date: string;
    quote: string;
    url: string;
}

export interface TrancoReading {
    domain: string;
    latest_rank: number | null;
    /** Rank change over the history Tranco returns (about 30 days); negative = rank number fell = more traffic. */
    rank_change_ratio: number | null;
    days: number;
}

export interface MonthlyViews {
    article: string;
    months: { month: string; views: number }[];
}

export interface SiteCues {
    name: string;
    is_subject: boolean;
    cues: { cue: PositioningCue; quote: string }[];
    fetched: boolean;
}

export interface CompanySignals {
    competitor: string;
    funding: FundingDeal[];
    traffic: TrancoReading | null;
}

// ==================== Reconciliation and market size ====================

export interface NormalizedFigure {
    figure_id: string;
    original_value: number;
    value_usd: number;
    normalized_value: number | null;
    cagr_used: number | null;
    cagr_source: "same_source" | "cagr_table" | "median_of_sources" | "not_needed" | null;
    scope: ScopeLabel;
    scope_reason: string;
    role: "comparable" | "upper_bound" | "lower_bound" | "excluded";
    excluded_reason: string | null;
    publisher: string;
    url: string;
    quote: string;
}

export interface ReconciliationResult {
    figures: NormalizedFigure[];
    comparable_publishers: number;
    external_range: [number, number] | null;
    bounds: { lower: number | null; upper: number | null };
    variance_flag: VarianceFlag;
    spread_ratio: number | null;
    needs_retry: boolean;
    retry_reason: string | null;
    category_drift: boolean;
}

export const SomCheckSchema = z.object({
    claimed_value: z.number().positive(),
    claimed_currency: z.string(),
    horizon_years: z.number().int().positive(),
    source: z.string(),
    /** The claim as a share of the SAM and TAM, when they exist in a comparable currency. */
    share_of_sam: z.number().nonnegative().nullable(),
    share_of_tam: z.number().nonnegative().nullable(),
    benchmark: z.object({ capture_rate: z.number(), horizon_years: z.number(), source: z.string() }).nullable(),
    verdict: z.enum(SOM_VERDICTS),
});
export type SomCheck = z.infer<typeof SomCheckSchema>;

export interface MarketSize {
    tam: number | null;
    sam: number | null;
    som: number | null;
    currency: string;
    population: PopulationCount | null;
    annual_price: number | null;
    constraints_applied: SamConstraint[];
    som_check: SomCheck | null;
    sanity_check: SanityResult;
    sanity_ratio: number | null;
}

export interface TimingSignal {
    name: TimingSignalName;
    direction: Direction;
    level: Level;
    steep: boolean;
    source: string;
    detail: string;
    confidence: number;
}

// ==================== LLM read schemas (every entry must quote its source) ====================
// Gemini rejects "exclusiveMinimum" in a response schema, so amounts use min(0) here and code drops zero amounts.

export const CategoryTypeSchema = z.object({
    category_type: z.enum(CATEGORY_TYPES),
    quote: z.string(),
    wikipedia_topic: z.string().describe("A general encyclopedia topic for this market, e.g. 'Customer relationship management'"),
});
export type CategoryTypeRead = z.infer<typeof CategoryTypeSchema>;

export const FigureReadSchema = z.object({
    figures: z.array(z.object({
        source_index: z.number().int().min(0),
        amount: z.number().min(0),
        scale: z.enum(SCALES),
        currency: z.string(),
        market_year: z.number().int().nullable(),
        publish_year: z.number().int().nullable(),
        definition: z.string(),
        geography: z.string().nullable(),
        methodology: z.enum(METHODOLOGIES).nullable(),
        methodology_quote: z.string().nullable(),
        cagr_pct: z.number().nullable(),
        quote: z.string(),
    })),
});
export type FigureRead = z.infer<typeof FigureReadSchema>["figures"][number];

export const PopulationReadSchema = z.object({
    counts: z.array(z.object({
        source_index: z.number().int().min(0),
        amount: z.number().min(0),
        scale: z.enum(SCALES),
        description: z.string(),
        geography: z.string().nullable(),
        year: z.number().int().nullable(),
        quote: z.string(),
    })),
});
export type PopulationRead = z.infer<typeof PopulationReadSchema>["counts"][number];

export const ScopeReadSchema = z.object({
    labels: z.array(z.object({
        id: z.string(),
        label: z.enum(SCOPE_LABELS),
        /** Same product category, ignoring geography and customer segment. Drift is about category, not scope. */
        same_category: z.boolean(),
        reason: z.string(),
    })),
});
export type ScopeRead = z.infer<typeof ScopeReadSchema>["labels"][number];

export const FundingReadSchema = z.object({
    deals: z.array(z.object({
        source_index: z.number().int().min(0),
        company: z.string(),
        amount: z.number().min(0).nullable(),
        scale: z.enum(SCALES),
        currency: z.string().nullable(),
        round: z.string().nullable(),
        year: z.number().int().nullable(),
        month: z.number().int().min(1).max(12).nullable(),
        quote: z.string(),
    })),
});
export type FundingRead = z.infer<typeof FundingReadSchema>["deals"][number];

export const CueReadSchema = z.object({
    cues: z.array(z.object({ site_id: z.string(), cue: z.enum(POSITIONING_CUES), quote: z.string() })),
});
export type CueRead = z.infer<typeof CueReadSchema>["cues"][number];

export const SummarySchema = z.object({ summary: z.string() });

/** Every LLM step, injectable so tests run the whole graph offline. */
/**
 * Something to compare with the startup's market. A market-size figure is compared with the product market; a
 * customer count with the ICP and geography, since "6.3 crore MSMEs" is a customer group, not a software market.
 */
export interface ScopeItem {
    id: string;
    kind: "market_size" | "customer_count";
    definition: string;
    geography: string;
}

export interface MarketLlmSteps {
    classifyCategory(input: MarketIntelInput): Promise<CategoryTypeRead>;
    readFigures(input: MarketIntelInput, sources: SourceText[]): Promise<FigureRead[]>;
    readPopulation(input: MarketIntelInput, sources: SourceText[]): Promise<PopulationRead[]>;
    labelScope(input: MarketIntelInput, items: ScopeItem[]): Promise<ScopeRead[]>;
    readCompetitors(input: MarketIntelInput, sources: SourceText[]): Promise<CompetitorRead[]>;
    readFunding(sources: SourceText[]): Promise<FundingRead[]>;
    readCues(sites: { site_id: string; name: string; text: string }[]): Promise<CueRead[]>;
    summarize(facts: string): Promise<string>;
}

export type { CompetitorRecord, SearchResult, SourceText };
export { CompetitorReadSchema } from "./competitors";
export type { CompetitorRead };

// ==================== Output (spec §8, with the extensions in docs/market.md) ====================

const confidence = z.number().min(0).max(1);

export const MarketIntelligenceOutputSchema = z.object({
    agent_name: z.literal("market_intelligence"),
    status: z.enum(["success", "partial", "failed"]),
    findings: z.object({
        summary: z.string(),
        tam_sam_som: z.object({
            tam: z.number().nonnegative().nullable(),
            sam: z.number().nonnegative().nullable(),
            /** The founder's claimed SOM in the market currency, never an estimate by this agent. */
            som: z.number().nonnegative().nullable(),
            som_check: SomCheckSchema.nullable(),
            currency: z.string(),
            methodology: z.literal("bottom_up"),
            external_range: z.tuple([z.number(), z.number()]).nullable(),
            variance_flag: z.enum(VARIANCE_FLAGS),
            sanity_check: z.enum(SANITY_RESULTS),
            assumptions: z.array(z.string()),
            figures: z.array(z.object({
                value: z.number(),
                normalized_value_usd: z.number().nullable(),
                scope: z.enum(SCOPE_LABELS),
                role: z.enum(["comparable", "upper_bound", "lower_bound", "excluded"]),
                publisher: z.string(),
                url: z.string(),
                quote: z.string(),
            })),
            confidence,
        }),
        competitive_landscape: z.object({
            category_type: z.enum(CATEGORY_TYPES),
            positioning_axes: z.tuple([z.string(), z.string()]),
            competitors: z.array(z.object({
                name: z.string(),
                domain: z.string().nullable(),
                is_subject: z.boolean(),
                position: z.tuple([z.number(), z.number()]).nullable(),
                funding_stage: z.string().nullable(),
                traffic_trend: z.enum(TRAFFIC_TRENDS),
                evidence: z.array(z.string()),
            })),
            confidence,
        }),
        market_timing: z.object({
            classification: z.enum(TIMING_CLASSES),
            signals: z.array(z.object({
                name: z.enum(TIMING_SIGNALS),
                direction: z.enum(DIRECTIONS),
                level: z.enum(LEVELS),
                source: z.string(),
                detail: z.string(),
            })),
            confidence,
        }),
        flags: z.array(z.string()),
        limitations: z.array(z.string()),
    }),
    confidence,
    source_type: z.enum(["verified", "inferred"]),
    sources_used: z.array(z.string()),
    raw_trace_id: z.string(),
    generated_at: z.string(),
});

export type MarketIntelligenceOutput = z.infer<typeof MarketIntelligenceOutputSchema>;

// ==================== Sourced reference tables (data/*.json) ====================

const tableEntry = { source: z.string().min(1), as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) };

/** SOM capture rates by stage and category type (spec §5: "versioned stage-norms table"). "*" matches any. */
export const StageNormsFileSchema = z.object({
    notes: z.array(z.string()).optional(),
    entries: z.array(z.object({
        stage: z.string().min(1),
        category_type: z.string().min(1),
        capture_rate: z.number().gt(0).max(1),
        horizon_years: z.number().int().min(1).max(10),
        ...tableEntry,
    })),
});

/** Category growth rates used to bring older market-size figures forward (spec §6 step 2). */
export const CagrFileSchema = z.object({
    notes: z.array(z.string()).optional(),
    entries: z.array(z.object({
        category: z.string().min(1),
        aliases: z.array(z.string()).default([]),
        cagr: z.number().gt(-1).lt(5),
        ...tableEntry,
    })),
});

/** USD value of one unit of each currency, so figures in different currencies can be compared. */
export const FxFileSchema = z.object({
    notes: z.array(z.string()).optional(),
    entries: z.array(z.object({ currency: z.string().length(3), usd_per_unit: z.number().positive(), ...tableEntry })),
});

export type StageNormEntry = z.infer<typeof StageNormsFileSchema>["entries"][number];
export type CagrEntry = z.infer<typeof CagrFileSchema>["entries"][number];
export type FxEntry = z.infer<typeof FxFileSchema>["entries"][number];

export interface TableHit<T> {
    entry: T;
    stale: boolean;
}

/** Read access to the three tables; injected so tests use fixtures instead of files. */
export interface MarketTables {
    norm(stage: Stage, categoryType: CategoryType): TableHit<StageNormEntry> | null;
    cagr(category: string): TableHit<CagrEntry> | null;
    /** USD value of an amount, or null when the currency is not in the FX table. */
    toUsd(amount: number, currency: string): number | null;
    warnings: string[];
}
