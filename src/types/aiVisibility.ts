// src\types\aiVisibility.ts
// Shared vocabulary and internal types for the AI Visibility agent. The zod input/output contracts live in schema.ts.

export const SCORING_VERSION = "v2";

export const QUERY_TYPES = ["category", "problem", "comparison", "direct"] as const;
export type QueryType = (typeof QUERY_TYPES)[number];

/** Query types whose responses are used for mention rate and position: neutral queries that never name the startup. */
export const DISCOVERY_QUERY_TYPES: readonly QueryType[] = ["category", "problem"];
/** Query types whose responses state facts about the startup, so they feed the accuracy diff. */
export const FACT_QUERY_TYPES: readonly QueryType[] = ["direct", "comparison"];

export const FRAMINGS = ["recommended", "neutral_listing", "caveated", "negative", "misattributed"] as const;
export type Framing = (typeof FRAMINGS)[number];

/**
 * `unverified`: the model made a free-text claim that word overlap could not confirm. Overlap can show agreement but not
 * contradiction (correct paraphrases score low), so such a claim is reported but neither counted right nor wrong.
 */
export const VERDICTS = ["correct", "incorrect", "outdated", "partially_correct", "not_stated", "unverified"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const GROUND_TRUTH_FIELDS = [
    "product_description",
    "key_differentiators",
    "pricing_model",
    "current_stage",
    "founding_year",
] as const;
export type GroundTruthField = (typeof GROUND_TRUTH_FIELDS)[number];

export const DIMENSIONS = ["mention_rate", "position", "accuracy", "sentiment", "competitive_fairness"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

/**
 * The models the product reports on: five commercial assistants plus two open-weights families audited for free through Groq
 * (gpt-oss by default, Qwen as an option). A model that was not queried is reported as null, never as 0.
 */
export const KNOWN_MODELS = ["chatgpt", "claude", "gemini", "perplexity", "grok", "gpt_oss", "qwen"] as const;

export const SURFACES = ["website", "g2", "linkedin", "product_hunt", "press"] as const;
export type Surface = (typeof SURFACES)[number];

export type FlagSeverity = "info" | "warning" | "critical";
export interface VisibilityFlag {
    code: string;
    severity: FlagSeverity;
    message: string;
    evidence_ids?: string[];
}

// ==================== Normalized input ====================

export interface NormalizedGroundTruth {
    product_description?: string;
    key_differentiators?: string[];
    pricing_model?: string;
    current_stage?: string;
    founding_year?: number;
    previous_names_or_taglines: string[];
    field_last_updated: Partial<Record<GroundTruthField | "tagline", string>>;
}

// ==================== Queries ====================

export interface VisibilityQuery {
    query_id: string;
    template_id: string;
    query_type: QueryType;
    /** The text actually sent to the models (paraphrased when the paraphrase passed validation). */
    text: string;
    /** The rendered template, kept so a rejected or missing paraphrase can fall back to it. */
    template_text: string;
    target_competitor?: string;
    paraphrased: boolean;
}

// ==================== Raw responses ====================

export interface RawResponse {
    response_id: string;
    run_id: string;
    query_id: string;
    template_id: string;
    query_type: QueryType;
    query_text: string;
    provider: string;
    model: string;
    model_version: string;
    status: "success" | "error" | "skipped";
    response_text?: string;
    citations: string[];
    requested_at: string;
    captured_at: string;
    latency_ms: number;
    cost_usd: number;
    cached: boolean;
    /** Present (true) only when the answer was cut off at the provider's length cap. */
    truncated?: boolean;
    error_code?: string;
    error_message?: string;
}

// ==================== Parsed responses ====================

export interface CitedSource {
    url: string;
    domain: string;
}

export interface PricingClaim {
    model_type: string | null;
    /** Amounts with their billing period, e.g. { amount: 19, period: "month" }. */
    prices: { amount: number; period: string | null }[];
}

export interface ExtractedClaims {
    founding_year?: { value: number; quote: string };
    current_stage?: { value: string; quote: string };
    pricing_model?: { value: PricingClaim; quote: string };
    product_description?: { value: string; quote: string };
    key_differentiators?: { value: string[]; quote: string };
}

export type ParseStatus = "parsed" | "escalated_resolved" | "undetermined";

export interface ParsedResponse {
    response_id: string;
    query_id: string;
    query_type: QueryType;
    provider: string;
    subject: string;
    /** true / false, or null when the response could not be determined (excluded from every denominator). */
    mentioned: boolean | null;
    mention_count: number;
    first_mention_offset: number | null;
    position_score: number | null;
    position_basis: "list_rank" | "prose_offset" | null;
    framing: Framing | null;
    citations: CitedSource[];
    claims: ExtractedClaims;
    parse_confidence: number;
    status: ParseStatus;
    escalations: number;
    notes: string[];
}

// ==================== Accuracy and cutoff ====================

export interface AccuracyDiffEntry {
    model: string;
    field: GroundTruthField;
    verdict: Verdict;
    claimed: string | null;
    truth: string | null;
    query_id: string;
    response_id: string;
    evidence_quote?: string;
    /** "lexical" verdicts compare free text by word overlap and are approximate. */
    method: "structured" | "lexical";
}

export interface KnowledgeCutoffFlag {
    model: string;
    field: string;
    stale_value: string;
    current_value: string;
    evidence_quote?: string;
    query_id: string;
    reason: "matches_previous_value" | "model_cutoff_precedes_update" | "earlier_stage";
    surfaces_to_update_first: string[];
}

// ==================== Scoring ====================

export type DimensionScores = Record<Dimension, number | null>;

export interface ScoreResult {
    scores: DimensionScores;
    composite: number | null;
    dimensions_included: Dimension[];
    weights_used: Record<string, number>;
    mention_rate_by_model: Record<string, number | null>;
    mention_rate_by_query_type: Record<string, number | null>;
    non_mention_count: number;
    fairness_basis: "comparison_and_benchmark" | "comparison_only" | "not_evaluable";
    limitations: string[];
}

export interface CompetitorStats {
    competitor: string;
    their_mention_rate: number | null;
    our_mention_rate: number | null;
    their_avg_position_score: number | null;
    their_sentiment_score: number | null;
    queries_they_win: string[];
    determinable_responses: number;
}

export interface ConfidenceResult {
    confidence: number;
    ground_truth_completeness: number;
    model_coverage: number;
    mean_parse_confidence: number;
}

// ==================== Surfaces and sources ====================

export interface SurfaceSnapshot {
    surface: Surface;
    url: string;
    reachable: boolean;
    error?: string;
    tagline?: string;
    description?: string;
    pricing_model?: PricingClaim;
    current_stage?: string;
    text_excerpt?: string;
}

export interface SourceTraceEntry {
    domain: string;
    competitor_citations: number;
    startup_present: boolean;
    signals: string[];
    how_to_get_listed: string;
}

export interface ConsistencyIssue {
    surface: string;
    field: string;
    value: string;
    conflicts_with: string;
    conflicting_value: string;
}

export interface ModelRecommendation {
    model: string;
    action: string;
    triggered_by: string;
    priority: "high" | "medium" | "low";
}

export interface RunError {
    node: string;
    message: string;
    provider?: string;
}

export interface RunStats {
    queries_generated: number;
    calls_attempted: number;
    calls_succeeded: number;
    undetermined_responses: number;
    escalations: number;
    cost_usd: number;
    cost_cap_hit: boolean;
    cached_responses: number;
    calls_skipped_by_cap: number;
    models_queried: string[];
}

// ==================== Call log (traceability) ====================

export interface CallLogEntry {
    ts: string;
    kind: "query" | "parse" | "escalation" | "serpapi" | "surface_fetch" | "node";
    run_id: string;
    detail: Record<string, unknown>;
}
