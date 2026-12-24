// src\agents\marketIntelligence\config.ts
import path from "path";
import { DEFAULT_GEMINI_MODEL } from "../../services/gemini";

export interface MarketIntelConfig {
    model: string;
    search: { timeout_ms: number; max_results_per_query: number; requests_per_minute: number };
    pages: { timeout_ms: number; max_bytes: number; max_text_chars: number; max_metadata_fetches: number };
    reconciliation: {
        /** max/min spread of comparable figures at or below which variance is "low". */
        low_ratio: number;
        /** At or below this it is "moderate"; above it the spread itself is the finding (spec §6). */
        moderate_ratio: number;
        /** Fewer independent comparable publishers than this is thin data and triggers the retry. */
        min_independent_figures: number;
        /** Figures further than this from the current year are too uncertain to bring forward. */
        max_normalize_years: number;
        max_retry_rounds: number;
    };
    competitors: { max_competitors: number; max_seed_queries: number };
    timing: {
        /** Last-period / first-period ratio at or above which a signal is "up"; its inverse means "down". */
        up_ratio: number;
        /** A ratio at or above this is a steep trajectory, the mark of an emergent market. */
        steep_ratio: number;
        /** Mean monthly Wikipedia views at or above which search interest is "established". */
        established_monthly_views: number;
        /** Category deals found over 24 months at or above which funding is "established". */
        established_deals: number;
        min_deals_for_trend: number;
        /** Tranco rank at or below which a competitor counts as an established site. */
        established_rank: number;
    };
    confidence: {
        variance: Record<"low" | "moderate" | "high" | "insufficient_data", number>;
        high_variance_cap: number;
        signal: Record<"wikipedia" | "news_funding" | "tranco", number>;
        unknown_signal_penalty: number;
    };
    tables: { norms_file: string; cagr_file: string; fx_file: string; max_age_days: number };
    resilience: { attempts: number; backoff_base_ms: number; breaker_failures: number; breaker_cooldown_ms: number };
    budget: { max_calls: number };
}

const dataPath = (name: string): string => path.join(process.cwd(), "data", name);

export const DEFAULT_CONFIG: MarketIntelConfig = {
    model: DEFAULT_GEMINI_MODEL,
    search: { timeout_ms: 20_000, max_results_per_query: 10, requests_per_minute: 30 },
    pages: { timeout_ms: 15_000, max_bytes: 500_000, max_text_chars: 6_000, max_metadata_fetches: 4 },
    reconciliation: { low_ratio: 2, moderate_ratio: 3, min_independent_figures: 2, max_normalize_years: 6, max_retry_rounds: 1 },
    competitors: { max_competitors: 8, max_seed_queries: 2 },
    timing: {
        up_ratio: 1.2,
        steep_ratio: 2,
        established_monthly_views: 10_000,
        established_deals: 10,
        min_deals_for_trend: 4,
        established_rank: 100_000,
    },
    confidence: {
        variance: { low: 0.8, moderate: 0.6, high: 0.3, insufficient_data: 0.2 },
        high_variance_cap: 0.4,
        signal: { wikipedia: 0.5, news_funding: 0.4, tranco: 0.45 },
        unknown_signal_penalty: 0.1,
    },
    tables: {
        norms_file: dataPath("market_stage_norms.json"),
        cagr_file: dataPath("market_cagr.json"),
        fx_file: dataPath("fx_rates.json"),
        max_age_days: 365,
    },
    resilience: { attempts: 2, backoff_base_ms: 500, breaker_failures: 3, breaker_cooldown_ms: 60_000 },
    budget: { max_calls: 120 },
};

export type MarketIntelConfigOverrides = {
    [K in keyof MarketIntelConfig]?: MarketIntelConfig[K] extends object ? Partial<MarketIntelConfig[K]> : MarketIntelConfig[K];
};

function assertValid(config: MarketIntelConfig): void {
    const { low_ratio, moderate_ratio, max_retry_rounds } = config.reconciliation;
    if (!(low_ratio >= 1 && moderate_ratio >= low_ratio)) {
        throw new Error("Market Intelligence config: need 1 <= reconciliation.low_ratio <= moderate_ratio");
    }
    // Spec §4 and §9: the retry is one bounded round, never a loop over metered sources.
    if (max_retry_rounds < 0 || max_retry_rounds > 1) throw new Error("Market Intelligence config: max_retry_rounds must be 0 or 1");
    if (!(config.timing.up_ratio > 1 && config.timing.steep_ratio >= config.timing.up_ratio)) {
        throw new Error("Market Intelligence config: need 1 < timing.up_ratio <= steep_ratio");
    }
}

/** Defaults, then environment, then explicit overrides. Sections are merged one level deep. */
export function resolveConfig(overrides: MarketIntelConfigOverrides = {}): MarketIntelConfig {
    const fromEnv: MarketIntelConfigOverrides = {};
    if (process.env.MARKET_INTEL_TEXT_MODEL) fromEnv.model = process.env.MARKET_INTEL_TEXT_MODEL;
    const tables: Partial<MarketIntelConfig["tables"]> = {};
    if (process.env.MARKET_NORMS_FILE) tables.norms_file = process.env.MARKET_NORMS_FILE;
    if (process.env.MARKET_CAGR_FILE) tables.cagr_file = process.env.MARKET_CAGR_FILE;
    if (process.env.MARKET_FX_FILE) tables.fx_file = process.env.MARKET_FX_FILE;
    if (Object.keys(tables).length > 0) fromEnv.tables = tables;

    const config = { ...DEFAULT_CONFIG } as Record<string, unknown>;
    for (const layer of [fromEnv, overrides] as Record<string, unknown>[]) {
        for (const [key, value] of Object.entries(layer)) {
            if (value === undefined) continue;
            const base = config[key];
            config[key] = typeof base === "object" && base !== null && typeof value === "object" && value !== null && !Array.isArray(value)
                ? { ...base, ...value }
                : value;
        }
    }
    const resolved = config as unknown as MarketIntelConfig;
    assertValid(resolved);
    return resolved;
}
