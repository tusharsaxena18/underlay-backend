// src\agents\aiVisibility\config.ts
// Everything tunable about the AI Visibility audit lives here: weights, thresholds, per-provider limits,
// per-model recommendation heuristics and the cost cap. Logic modules read from this object and never hard-code these.
import {
    DIMENSIONS,
    type Dimension,
    type Framing,
    type GroundTruthField,
    type Surface,
    type Verdict,
} from "../../types/aiVisibility";

export interface ProviderConfig {
    requests_per_minute: number;
    /** Calls in flight at once for this provider only; every provider has its own limiter and breaker. */
    concurrency: number;
    timeout_ms: number;
    max_retries: number;
    backoff_base_ms: number;
    breaker_failure_threshold: number;
    breaker_cooldown_ms: number;
    /** Free-tier providers are 0. Set real prices when running on a paid tier so the cost cap means something. */
    pricing_usd_per_1m_tokens: { input: number; output: number };
    /** ISO date of the model's training cutoff. When set, a stale answer about a field updated after it is "outdated". */
    knowledge_cutoff: string | null;
}

export interface ModelHeuristic {
    label: string;
    /** What this model tends to draw on; used to word recommendations. */
    focus: string;
    actions: string[];
}

export interface VisibilityConfig {
    /** null derives the seed from the input, so identical inputs give identical query sets. */
    seed: string | null;
    battery: {
        category: number;
        problem: number;
        direct: number;
        comparison_per_competitor: number;
        max_competitors: number;
        min_total: number;
        max_total: number;
    };
    weights: Record<Dimension, number>;
    accuracy_field_weights: Record<GroundTruthField, number>;
    /** Scores of the verdicts that count toward accuracy; not_stated and unverified are left out of it. */
    verdict_values: Record<Exclude<Verdict, "not_stated" | "unverified">, number>;
    sentiment_map: Record<Framing, number>;
    parse: {
        escalation_threshold: number;
        escalated_confidence: number;
        escalation_concurrency: number;
        /** Characters around a name occurrence inspected for context cues (collision guard, framing). */
        context_window_chars: number;
        /** A description of the startup that shares less than this with the ground truth is treated as misattributed. */
        misattribution_overlap: number;
    };
    accuracy: {
        description_correct: number;
        description_partial: number;
        differentiator_match: number;
        previous_value_match: number;
    };
    scoring: {
        /** Share of the fairness score taken from the benchmark mention-rate ratio when benchmarking succeeded. */
        fairness_benchmark_blend: number;
        /** A model counts as successful for coverage when at least this share of its calls succeeded. */
        model_success_threshold: number;
    };
    budget: { cost_cap_usd: number; max_calls: number };
    cache: { ttl_ms: number };
    providers: Record<string, ProviderConfig>;
    serpapi: { max_queries: number; results_per_query: number; timeout_ms: number };
    surfaces: {
        fetch_timeout_ms: number;
        max_bytes: number;
        /** Lexical overlap below this between two surfaces' text is reported as a contradiction. */
        contradiction_threshold: number;
        /** Default order in which surfaces are worth updating, per field. */
        update_priority: Record<string, Surface[]>;
    };
    longitudinal: { swing_threshold: number };
    model_heuristics: Record<string, ModelHeuristic>;
    /** Practical advice for getting listed on a domain that models cite. */
    listing_advice: Record<string, string>;
    recommendation_thresholds: { low_mention_rate: number; low_accuracy: number };
}

const FREE_TIER_PROVIDER: ProviderConfig = {
    requests_per_minute: 12,
    concurrency: 2,
    timeout_ms: 60_000,
    max_retries: 3,
    backoff_base_ms: 1_000,
    breaker_failure_threshold: 5,
    breaker_cooldown_ms: 30_000,
    pricing_usd_per_1m_tokens: { input: 0, output: 0 },
    knowledge_cutoff: null,
};

export const DEFAULT_CONFIG: VisibilityConfig = {
    seed: null,
    battery: {
        category: 12,
        problem: 12,
        direct: 6,
        comparison_per_competitor: 4,
        max_competitors: 3,
        min_total: 40,
        max_total: 80,
    },
    weights: {
        mention_rate: 0.3,
        accuracy: 0.25,
        position: 0.15,
        sentiment: 0.15,
        competitive_fairness: 0.15,
    },
    accuracy_field_weights: {
        product_description: 0.3,
        key_differentiators: 0.25,
        pricing_model: 0.2,
        current_stage: 0.15,
        founding_year: 0.1,
    },
    verdict_values: { correct: 1, partially_correct: 0.5, incorrect: 0, outdated: 0 },
    sentiment_map: { recommended: 1, neutral_listing: 0.6, caveated: 0.4, negative: 0, misattributed: 0 },
    parse: {
        escalation_threshold: 0.6,
        escalated_confidence: 0.8,
        escalation_concurrency: 3,
        context_window_chars: 120,
        misattribution_overlap: 0.08,
    },
    accuracy: { description_correct: 0.45, description_partial: 0.2, differentiator_match: 0.4, previous_value_match: 0.5 },
    scoring: { fairness_benchmark_blend: 0.5, model_success_threshold: 0.5 },
    budget: { cost_cap_usd: 5, max_calls: 1_600 },
    cache: { ttl_ms: 24 * 60 * 60 * 1000 },
    providers: {
        gemini: FREE_TIER_PROVIDER,
        // Only used when AI_VISIBILITY_GROUNDED=true. Free-tier search grounding has its own, smaller quota (and is
        // not offered for every model), so it is spaced out further and runs one call at a time.
        gemini_grounded: { ...FREE_TIER_PROVIDER, requests_per_minute: 6, concurrency: 1 },
        // Only used when AI_VISIBILITY_OPEN_MODEL=true. Qwen's free tier caps output at 1,000 tokens a minute, and answers are
        // capped at 900 (GROQ_AUDIT_MAX_TOKENS), so one answer a minute. Retries wait out the per-minute window rather than
        // failing again at once and tripping the circuit breaker.
        qwen: { ...FREE_TIER_PROVIDER, requests_per_minute: 1, concurrency: 1, backoff_base_ms: 20_000 },
        // The default open model (AI_VISIBILITY_OPEN_MODEL=true). No output cap, but 8K tokens a minute: a live answer used
        // ~2,360 tokens, so 3 a minute. An audit's 42 questions then take ~14 minutes, alongside Gemini's.
        gpt_oss: { ...FREE_TIER_PROVIDER, requests_per_minute: 3, concurrency: 1, backoff_base_ms: 20_000 },
    },
    serpapi: { max_queries: 10, results_per_query: 10, timeout_ms: 15_000 },
    surfaces: {
        fetch_timeout_ms: 10_000,
        max_bytes: 1_500_000,
        contradiction_threshold: 0.12,
        update_priority: {
            product_description: ["website", "g2", "linkedin", "product_hunt", "press"],
            tagline: ["website", "g2", "linkedin", "product_hunt", "press"],
            pricing_model: ["website", "g2", "product_hunt", "press", "linkedin"],
            current_stage: ["linkedin", "press", "website", "product_hunt", "g2"],
            key_differentiators: ["website", "g2", "product_hunt", "linkedin", "press"],
            founding_year: ["linkedin", "website", "press", "g2", "product_hunt"],
        },
    },
    longitudinal: { swing_threshold: 0.15 },
    model_heuristics: {
        perplexity: {
            label: "Perplexity",
            focus: "fresh, indexed web content",
            actions: ["Publish recent articles, documentation and comparison pages that Perplexity can retrieve and cite."],
        },
        gemini: {
            label: "Gemini",
            focus: "Google properties and pages that rank well in Google",
            actions: ["Complete the Google Business Profile, publish on YouTube, and strengthen pages that already rank in Google for your category."],
        },
        chatgpt: {
            label: "ChatGPT",
            focus: "web presence accumulated over time",
            actions: ["Build presence in directories, review sites and third-party mentions; base-model recall grows slowly with accumulated coverage."],
        },
        claude: { label: "Claude", focus: "the sources observed in the source trace", actions: [] },
        grok: { label: "Grok", focus: "the sources observed in the source trace", actions: [] },
        gpt_oss: {
            label: "gpt-oss (OpenAI open weights)",
            focus: "widely mirrored public web text from before its training cutoff",
            actions: ["Open models learn from large public crawls: keep consistent descriptions on pages that are widely copied and archived (your site, directories, Wikipedia-style references)."],
        },
        qwen: {
            label: "Qwen (open weights)",
            focus: "widely mirrored public web text from before its training cutoff",
            actions: ["Open models learn from large public crawls: keep consistent descriptions on pages that are widely copied and archived (your site, directories, Wikipedia-style references)."],
        },
    },
    listing_advice: {
        "g2.com": "Create or claim a vendor profile on G2 and collect customer reviews.",
        "capterra.com": "Submit a vendor listing on Capterra and request reviews.",
        "producthunt.com": "Claim or launch the product page on Product Hunt.",
        "crunchbase.com": "Claim and complete the Crunchbase company profile.",
        "linkedin.com": "Complete the LinkedIn company page and keep its tagline and description current.",
        "reddit.com": "Take part in relevant subreddits where tools in the category are discussed; do not astroturf.",
        "github.com": "Publish a README or awesome-list entry describing the product if it has an open component.",
        "youtube.com": "Publish a product walkthrough and comparison videos with descriptive titles.",
    },
    recommendation_thresholds: { low_mention_rate: 0.3, low_accuracy: 0.6 },
};

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends Record<string, unknown> | object ? DeepPartial<T[K]> : T[K] };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

export function mergeDeep<T>(base: T, overrides: unknown): T {
    if (!isPlainObject(base) || !isPlainObject(overrides)) return (overrides === undefined ? base : overrides) as T;
    const out: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) continue;
        out[key] = mergeDeep((base as Record<string, unknown>)[key], value);
    }
    return out as T;
}

function assertValid(config: VisibilityConfig): void {
    const weights = Object.values(config.weights);
    if (weights.some((w) => !Number.isFinite(w) || w < 0) || weights.every((w) => w === 0)) {
        throw new Error("AI visibility config: weights must be finite, non-negative and not all zero");
    }
    for (const dimension of DIMENSIONS) {
        if (!(dimension in config.weights)) throw new Error(`AI visibility config: missing weight for ${dimension}`);
    }
    const { min_total, max_total } = config.battery;
    if (min_total > max_total) throw new Error("AI visibility config: battery.min_total exceeds battery.max_total");
    if (config.budget.cost_cap_usd < 0 || config.budget.max_calls < 0) throw new Error("AI visibility config: budget must be non-negative");
    const { escalation_threshold } = config.parse;
    if (escalation_threshold < 0 || escalation_threshold > 1) throw new Error("AI visibility config: parse.escalation_threshold must be within 0..1");
}

/** Defaults, then environment overrides for the knobs operators change most, then explicit overrides. */
export function resolveConfig(overrides: DeepPartial<VisibilityConfig> = {}): VisibilityConfig {
    const fromEnv: DeepPartial<VisibilityConfig> = {};
    const costCap = Number(process.env.AI_VISIBILITY_COST_CAP_USD);
    const maxCalls = Number(process.env.AI_VISIBILITY_MAX_CALLS);
    if (process.env.AI_VISIBILITY_COST_CAP_USD && Number.isFinite(costCap)) fromEnv.budget = { cost_cap_usd: costCap };
    if (process.env.AI_VISIBILITY_MAX_CALLS && Number.isFinite(maxCalls)) fromEnv.budget = { ...fromEnv.budget, max_calls: maxCalls };
    if (process.env.AI_VISIBILITY_SEED) fromEnv.seed = process.env.AI_VISIBILITY_SEED;

    const merged = mergeDeep(mergeDeep(DEFAULT_CONFIG, fromEnv), overrides);
    // A provider added through overrides may be partial; anything it omits comes from the free-tier template.
    const providers = Object.fromEntries(
        Object.entries(merged.providers).map(([id, provider]) => [
            id,
            { ...FREE_TIER_PROVIDER, ...provider, pricing_usd_per_1m_tokens: { ...FREE_TIER_PROVIDER.pricing_usd_per_1m_tokens, ...provider.pricing_usd_per_1m_tokens } },
        ]),
    );
    const config: VisibilityConfig = { ...merged, providers };
    assertValid(config);
    return config;
}
