// src\types\schema.ts
import { z } from "zod";
import { DIMENSIONS, GROUND_TRUTH_FIELDS, VERDICTS } from "./aiVisibility";

// ==================== AI Visibility input ====================

/**
 * Every ground-truth field is optional: a missing field must lower confidence and mark the checks that depend
 * on it as not evaluable, never crash the run. Empty strings are treated as missing when the input is normalized.
 */
const groundTruthSchema = z.object({
    product_description: z.string().trim().optional(),
    pricing_model: z.string().trim().optional(),
    founding_year: z.number().int().positive().optional(),
    key_differentiators: z.array(z.string().trim()).optional(),
    current_stage: z.string().trim().optional(),
    previous_names_or_taglines: z.array(z.string().trim()).optional(),
    // Kept lenient: a malformed date must not reject the whole run; normalization drops entries it cannot parse.
    field_last_updated: z.record(z.string(), z.string()).optional(),
    website_url: z.url().optional(),
    last_verified_at: z.iso.datetime().optional(),
});

const publicSurfacesSchema = z.object({
    website: z.url().nullable().optional(),
    g2: z.url().nullable().optional(),
    linkedin: z.url().nullable().optional(),
    product_hunt: z.url().nullable().optional(),
    press: z.array(z.url()).optional(),
});

// A legacy `tier` field is accepted and ignored: unknown keys are stripped, and the validation step logs a
// deprecation warning when it sees one. Every run is the same full audit.
export const AIVisibilityInputSchema = z.object({
    startup_name: z.string().trim().min(1),
    icp: z.string().trim().min(1),
    problem_statement: z.string().trim().min(1),
    category: z.string().trim().min(1),
    competitors: z.array(z.string().trim().min(1)),
    ground_truth: groundTruthSchema,
    public_surfaces: publicSurfacesSchema.optional(),
});

export type AIVisibilityInput = z.infer<typeof AIVisibilityInputSchema>;

// ==================== AI Visibility output ====================

const unit = z.number().min(0).max(1);
const nullableUnit = unit.nullable();

const metricsSchema = z.object({
    mention_rate_by_model: z.record(z.string(), nullableUnit),
    mention_rate_by_query_type: z.record(z.string(), nullableUnit),
    avg_position_score: nullableUnit,
    accuracy_score: nullableUnit,
    sentiment_score: nullableUnit,
    competitive_fairness_score: nullableUnit,
    composite_visibility_score: nullableUnit,
    dimensions_included: z.array(z.enum(DIMENSIONS)),
    weights_used: z.record(z.string(), z.number()),
}).strict();

const scoringDetailsSchema = z.object({
    component_scores: z.record(z.string(), z.number().nullable()),
    weights_used: z.record(z.string(), z.number()),
    coverage: z.number().min(0).max(1),
    scoring_version: z.string().min(1),
    limitations: z.array(z.string()),
    fairness_basis: z.string(),
    non_mention_count: z.number().int().nonnegative(),
});

const flagDetailSchema = z.object({
    code: z.string(),
    severity: z.enum(["info", "warning", "critical"]),
    message: z.string(),
    evidence_ids: z.array(z.string()).optional(),
});

const accuracyDiffSchema = z.object({
    model: z.string(),
    field: z.enum(GROUND_TRUTH_FIELDS),
    verdict: z.enum(VERDICTS),
    claimed: z.string().nullable(),
    truth: z.string().nullable(),
    query_id: z.string(),
    response_id: z.string(),
    evidence_quote: z.string().optional(),
    method: z.enum(["structured", "lexical"]),
});

const knowledgeCutoffFlagSchema = z.object({
    model: z.string(),
    field: z.string(),
    stale_value: z.string(),
    current_value: z.string(),
    evidence_quote: z.string().optional(),
    query_id: z.string(),
    reason: z.enum(["matches_previous_value", "model_cutoff_precedes_update", "earlier_stage"]),
    surfaces_to_update_first: z.array(z.string()),
});

const sourceTraceSchema = z.object({
    domain: z.string(),
    competitor_citations: z.number().int().nonnegative(),
    startup_present: z.boolean(),
    signals: z.array(z.string()),
    how_to_get_listed: z.string(),
});

const consistencyIssueSchema = z.object({
    surface: z.string(),
    field: z.string(),
    value: z.string(),
    conflicts_with: z.string(),
    conflicting_value: z.string(),
});

const competitiveGapSchema = z.object({
    competitor: z.string(),
    their_mention_rate: nullableUnit,
    our_mention_rate: nullableUnit,
    queries_they_win: z.array(z.string()),
});

const modelRecommendationSchema = z.object({
    model: z.string(),
    action: z.string(),
    triggered_by: z.string(),
    priority: z.enum(["high", "medium", "low"]),
});

const deltasSchema = z.object({
    baseline_run_id: z.string().nullable(),
    composite: z.number().nullable(),
    by_dimension: z.record(z.string(), z.number().nullable()),
    by_model: z.record(z.string(), z.number().nullable()),
    by_query_type: z.record(z.string(), z.number().nullable()),
    large_swings: z.array(z.object({ scope: z.string(), name: z.string(), delta: z.number() })),
});

const runStatsSchema = z.object({
    queries_generated: z.number().int().nonnegative(),
    calls_attempted: z.number().int().nonnegative(),
    calls_succeeded: z.number().int().nonnegative(),
    undetermined_responses: z.number().int().nonnegative(),
    escalations: z.number().int().nonnegative(),
    cost_usd: z.number().nonnegative(),
    cost_cap_hit: z.boolean(),
    cached_responses: z.number().int().nonnegative(),
    calls_skipped_by_cap: z.number().int().nonnegative(),
    models_queried: z.array(z.string()),
});

export const AIVisibilityOutputSchema = z.object({
    agent_name: z.literal("ai_visibility"),
    status: z.enum(["success", "partial", "failed"]),
    run_id: z.string().min(1),
    startup_name: z.string().min(1),
    run_timestamp: z.iso.datetime(),
    generated_at: z.iso.datetime(),
    findings: z.object({
        summary: z.string(),
        metrics: metricsSchema,
        accuracy_diff: z.array(accuracyDiffSchema),
        flags: z.array(z.string()),
        flag_details: z.array(flagDetailSchema),
        knowledge_cutoff_flags: z.array(knowledgeCutoffFlagSchema),
        source_trace: z.array(sourceTraceSchema),
        consistency_issues: z.array(consistencyIssueSchema),
        competitive_gap: z.array(competitiveGapSchema),
        model_recommendations: z.array(modelRecommendationSchema),
        deltas_vs_previous_run: deltasSchema,
    }),
    scoring_details: scoringDetailsSchema,
    confidence: unit,
    confidence_breakdown: z.object({
        ground_truth_completeness: unit,
        model_coverage: unit,
        mean_parse_confidence: unit,
    }),
    run_stats: runStatsSchema,
    source_type: z.enum(["verified", "unverified", "mixed"]),
    sources_used: z.array(z.string()),
    raw_trace_id: z.string(),
    limitations: z.array(z.string()),
});

export type AIVisibilityOutput = z.infer<typeof AIVisibilityOutputSchema>;
