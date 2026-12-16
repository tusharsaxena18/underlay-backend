// Contracts for the AI Visibility Advisor: the founder-facing action plan built from a stored audit.
// It is a separate output from AIVisibilityOutput so the investor-facing audit stays neutral.
import { z } from "zod";
import { GROUND_TRUTH_FIELDS, QUERY_TYPES } from "./aiVisibility";
import { AIVisibilityOutputSchema } from "./schema";

export const ADVISOR_VERSION = "a1";

export const DIAGNOSIS_TYPES = [
    "weak_measurement",
    "invisible_in_discovery",
    "recognized_not_recommended",
    "wrong_facts",
    "stale_facts",
    "inconsistent_surfaces",
    "missing_from_cited_sources",
    "losing_to_competitor",
    "negative_or_caveated_framing",
    "misattributed",
    "surfaces_unreachable",
] as const;
export type DiagnosisType = (typeof DIAGNOSIS_TYPES)[number];

export const ACTION_CATEGORIES = [
    "fix_facts",
    "refresh_stale",
    "fix_consistency",
    "get_listed",
    "create_content",
    "structured_data",
    "competitive_content",
    "technical_access",
    "improve_measurement",
] as const;
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];

export const ACTION_STATUSES = ["todo", "done", "skipped", "not_applicable"] as const;
export const SEVERITIES = ["critical", "warning", "info"] as const;
export const IMPACTS = ["high", "medium", "low"] as const;
export const EFFORTS = ["S", "M", "L"] as const;
export const TIMES_TO_EFFECT = ["retrieval_days_to_weeks", "training_months", "measurement_only"] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Impact = (typeof IMPACTS)[number];
export type Effort = (typeof EFFORTS)[number];
export type TimeToEffect = (typeof TIMES_TO_EFFECT)[number];

// ==================== Input ====================

export const AdvisorInputSchema = z.object({
    run_id: z.string().trim().min(1),
    capacity_hours_per_week: z.number().positive().max(168).optional(),
    /** Surface key (website, g2, linkedin, product_hunt, ...) to whether the startup already has a profile there. */
    surfaces_owned: z.record(z.string(), z.enum(["has_profile", "none"])).optional(),
    exclusions: z.array(z.enum(ACTION_CATEGORIES)).optional(),
    previous_plan_id: z.string().trim().min(1).optional(),
    /** false skips LLM drafting for this plan (saves free-tier quota); deterministic drafts are still added. */
    drafts: z.boolean().optional(),
});
export type AdvisorInput = z.infer<typeof AdvisorInputSchema>;

// ==================== Plan ====================

const unit = z.number().min(0).max(1);

export const EvidenceSchema = z.object({
    kind: z.enum(["ai_answer", "accuracy_diff", "cutoff_flag", "consistency_issue", "source_trace", "competitive_gap", "metric", "audit_flag"]),
    /** response_id, query_id, surface/field, domain, competitor or metric path. */
    ref: z.string(),
    quote: z.string().optional(),
    claimed: z.string().optional(),
    truth: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const DiagnosisSchema = z.object({
    diagnosis_id: z.string().min(1),
    type: z.enum(DIAGNOSIS_TYPES),
    severity: z.enum(SEVERITIES),
    summary: z.string().min(1),
    affected_models: z.array(z.string()),
    affected_fields: z.array(z.string()).optional(),
    affected_query_types: z.array(z.enum(QUERY_TYPES)).optional(),
    evidence: z.array(EvidenceSchema).min(1),
});
export type Diagnosis = z.infer<typeof DiagnosisSchema>;

export const DraftSchema = z.object({
    kind: z.enum(["fact_sheet", "faq", "comparison_outline", "listing_copy", "correction_note", "json_ld"]),
    content: z.string().min(1),
    /** Every fact in the draft, traced to the founder's ground truth. */
    facts_used: z.array(z.object({ field: z.string(), value: z.string() })),
    generated_by: z.enum(["deterministic", "llm"]),
    validation: z.object({ passed: z.boolean(), problems: z.array(z.string()) }),
    needs_review: z.literal(true),
});
export type Draft = z.infer<typeof DraftSchema>;

export const AdvisorActionSchema = z.object({
    action_id: z.string().min(1),
    title: z.string().min(1),
    category: z.enum(ACTION_CATEGORIES),
    diagnosis_ids: z.array(z.string()),
    surface: z.string().nullable(),
    steps: z.array(z.string().min(1)).min(1),
    effort: z.enum(EFFORTS),
    expected_impact: z.enum(IMPACTS),
    impact_basis: z.string().min(1),
    time_to_effect: z.enum(TIMES_TO_EFFECT),
    priority_score: z.number().nonnegative(),
    models: z.array(z.string()),
    measured: z.boolean(),
    draft: DraftSchema.optional(),
    verification: z.object({
        metric: z.string().min(1),
        query_ids: z.array(z.string()),
        how_to_check: z.string().min(1),
    }),
    status: z.enum(ACTION_STATUSES),
    /** Set when a previous plan's status was overridden, e.g. a "done" action whose problem is still present. */
    history_note: z.string().optional(),
    /** The audit's model_recommendations[].triggered_by this action expands on, when one matches. */
    source_recommendation: z.string().optional(),
});
export type AdvisorAction = z.infer<typeof AdvisorActionSchema>;

export const AdvisorPlanSchema = z.object({
    agent_name: z.literal("ai_visibility_advisor"),
    advisor_version: z.string().min(1),
    plan_id: z.string().min(1),
    run_id: z.string(),
    startup_name: z.string(),
    generated_at: z.iso.datetime(),
    status: z.enum(["success", "partial", "failed"]),
    baseline: z.object({
        composite_visibility_score: unit.nullable(),
        mention_rate_by_query_type: z.record(z.string(), unit.nullable()),
        accuracy_score: unit.nullable(),
        sentiment_score: unit.nullable(),
        competitive_fairness_score: unit.nullable(),
        audit_confidence: unit,
        models_measured: z.array(z.string()),
    }),
    headline: z.string().min(1),
    diagnoses: z.array(DiagnosisSchema),
    actions: z.array(AdvisorActionSchema),
    schedule: z.object({ this_week: z.array(z.string()), later: z.array(z.string()) }),
    not_measured: z.array(z.object({ model: z.string(), note: z.string() })),
    next_check: z.object({ after_days: z.number().int().nonnegative(), reason: z.string() }),
    limitations: z.array(z.string()),
    raw_trace_id: z.string().min(1),
});
export type AdvisorPlan = z.infer<typeof AdvisorPlanSchema>;

/** Human-readable names for ground-truth fields (and the tagline), used in summaries and steps. */
export const FIELD_LABELS: Record<(typeof GROUND_TRUTH_FIELDS)[number] | "tagline", string> = {
    product_description: "product description",
    key_differentiators: "key differentiators",
    pricing_model: "pricing",
    current_stage: "funding stage",
    founding_year: "founding year",
    tagline: "tagline",
};

export const fieldLabel = (field: string): string => (FIELD_LABELS as Record<string, string>)[field] ?? field.replace(/_/g, " ");

// ==================== LLM drafts ====================

export const LLM_DRAFT_KINDS = ["fact_sheet", "faq", "comparison_outline", "listing_copy"] as const;
export type LlmDraftKind = (typeof LLM_DRAFT_KINDS)[number];

/** Everything the drafting model is given. Facts come only from the founder's ground truth. */
export interface DraftRequest {
    action_id: string;
    kind: LlmDraftKind;
    startup_name: string;
    category: string;
    icp: string;
    problem_statement: string;
    facts: { field: string; value: string }[];
    /** Exact audit questions the draft should answer (FAQ, comparison). */
    questions: string[];
    /** The competitor a comparison is about; null for every other kind. */
    competitor: string | null;
    /** The listing site, for listing copy. */
    surface: string | null;
    /** Problems the fact check found in the previous attempt; empty on the first attempt. */
    problems: string[];
}

/**
 * The model returns structure, not markdown: the advisor renders it (renderDraft), so line breaks and heading levels
 * never depend on the model. Every field is required (empty when unused) because Gemini's response schema handles
 * required fields most reliably.
 */
export const DraftSectionSchema = z.object({
    heading: z.string(),
    body: z.string(),
    bullets: z.array(z.string()),
});
export type DraftSection = z.infer<typeof DraftSectionSchema>;

export const DraftResponseSchema = z.object({
    sections: z.array(DraftSectionSchema),
    facts_used: z.array(z.object({ field: z.string(), value: z.string() })),
});
export type DraftResponse = z.infer<typeof DraftResponseSchema>;

/** A draft after rendering: what the fact check reads and what is stored in the plan. */
export interface RenderedDraft {
    content: string;
    facts_used: DraftResponse["facts_used"];
}

export type DraftFn = (request: DraftRequest) => Promise<DraftResponse>;

// ==================== Progress tracking ====================

/** Why a tracking request was refused; the HTTP layer maps these to 400, 404 and 409. */
export type AdvisorErrorCode = "invalid_input" | "not_found" | "conflict";

export const ActionStatusUpdateSchema = z.object({
    status: z.enum(ACTION_STATUSES),
    note: z.string().trim().min(1).max(2000).optional(),
    /** Where the founder published the fix, so a reviewer can check it. */
    published_url: z.url({ protocol: /^https?$/ }).optional(),
}).strict();
export type ActionStatusUpdate = z.infer<typeof ActionStatusUpdateSchema>;

/** One status change. Events are append-only; the plan holds only the current status. */
export const ActionEventSchema = z.object({
    event_id: z.string().min(1),
    plan_id: z.string().min(1),
    action_id: z.string().min(1),
    ts: z.iso.datetime(),
    from_status: z.enum(ACTION_STATUSES),
    to_status: z.enum(ACTION_STATUSES),
    note: z.string().optional(),
    published_url: z.string().optional(),
});
export type ActionEvent = z.infer<typeof ActionEventSchema>;

export const ProgressRequestSchema = z.object({ followup_run_id: z.string().trim().min(1) }).strict();
export type ProgressRequest = z.infer<typeof ProgressRequestSchema>;

export const PROGRESS_OUTCOMES = ["improved", "unchanged", "worse", "too_early", "not_evaluable"] as const;
export type ProgressOutcome = (typeof PROGRESS_OUTCOMES)[number];

export const ProgressActionSchema = z.object({
    action_id: z.string().min(1),
    title: z.string(),
    status: z.enum(ACTION_STATUSES),
    /** When the action was last marked done; absent unless its current status is done. */
    completed_at: z.string().optional(),
    published_url: z.string().optional(),
    verification_metric: z.string(),
    direction: z.enum(["higher_is_better", "lower_is_better"]),
    before: z.number().nullable(),
    after: z.number().nullable(),
    outcome: z.enum(PROGRESS_OUTCOMES),
    note: z.string(),
});
export type ProgressAction = z.infer<typeof ProgressActionSchema>;

export const ProgressReportSchema = z.object({
    plan_id: z.string().min(1),
    baseline_run_id: z.string().min(1),
    followup_run_id: z.string().min(1),
    generated_at: z.iso.datetime(),
    days_between: z.number().int(),
    /** false when the runs used different query sets or scoring versions: no action is then judged. */
    comparable: z.boolean(),
    model_versions: z.object({ baseline: z.record(z.string(), z.string()), followup: z.record(z.string(), z.string()) }),
    /** When true, deltas may come from the model update rather than the founder's work. */
    model_changed: z.boolean(),
    metric_deltas: AIVisibilityOutputSchema.shape.findings.shape.deltas_vs_previous_run,
    actions: z.array(ProgressActionSchema),
    summary: z.string().min(1),
    attribution_note: z.string().min(1),
    limitations: z.array(z.string()),
});
export type ProgressReport = z.infer<typeof ProgressReportSchema>;

// ==================== Research export ====================

/** One action of one plan, against one follow-up audit (or none yet): the unit of the intervention study. */
export interface ResearchRow {
    /** Startup id, or a pseudonym (S001, ...) in an anonymous export. */
    startup: string;
    plan_id: string;
    plan_generated_at: string;
    baseline_run_id: string;
    followup_run_id: string | null;
    days_between: number | null;
    action_id: string;
    category: ActionCategory;
    /** Position in the plan's ranking, 1 = first. */
    priority_rank: number;
    effort: Effort;
    expected_impact: Impact;
    time_to_effect: TimeToEffect;
    measured: boolean;
    /** Whether the baseline measured a live-search (grounded) model. */
    grounded_measured: boolean;
    /** Models measured at baseline, ";"-separated. */
    models_measured: string;
    status: AdvisorAction["status"];
    completed_at: string | null;
    /** Days from completion to the follow-up audit; negative when it was marked done after that audit. */
    days_since_done: number | null;
    published: boolean;
    /** Only in a named export: a URL can identify the startup. */
    published_url: string | null;
    verification_metric: string;
    direction: ProgressAction["direction"] | null;
    before: number | null;
    after: number | null;
    /** after - before, signed so that positive is always better. */
    improvement: number | null;
    outcome: ProgressOutcome | null;
    comparable: boolean | null;
    model_changed: boolean | null;
}

export interface ResearchSummaryRow {
    category: ActionCategory;
    grounded_measured: boolean;
    actions: number;
    done: number;
    /** Done actions with a comparable follow-up and no model change: the rows the outcome counts below are over. */
    done_with_followup: number;
    improved: number;
    unchanged: number;
    worse: number;
    too_early: number;
    not_evaluable: number;
    /** improved / (improved + unchanged + worse); null when none of those. */
    improved_share: number | null;
    /** Done actions whose follow-up ran on a different model version, set aside from the counts above. */
    excluded_model_changed: number;
}

export interface ResearchExport {
    export_version: string;
    generated_at: string;
    anonymized: boolean;
    startups: number;
    plans: number;
    rows: ResearchRow[];
    summary: ResearchSummaryRow[];
    notes: string[];
}
