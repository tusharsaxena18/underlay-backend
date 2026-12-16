// Everything tunable about the AI Visibility Advisor: diagnosis thresholds, per-category effort and impact, priority
// weights and re-check timing. Logic modules read from this object and never hard-code these values.
import { mergeDeep, type DeepPartial } from "../config";
import type { ActionCategory, Effort, Impact, Severity } from "../../../types/aiVisibilityAdvisor";

export interface CategoryDefaults {
    effort: Effort;
    impact: Impact;
}

export interface AdvisorConfig {
    thresholds: {
        /** Discovery (category + problem) mention rate below this is a visibility problem. */
        low_discovery_mention_rate: number;
        /** ...and below this it is critical. */
        critical_discovery_mention_rate: number;
        /** "Known but not recommended" needs direct-query mention rate and accuracy at least this high. */
        recognized_direct_mention_rate: number;
        recognized_accuracy: number;
        /** Share of the startup's mentions framed negative or caveated that warrants action. */
        negative_framing_share: number;
        /** Ground-truth completeness below the first is critical, below the second a warning. */
        critical_ground_truth_completeness: number;
        min_ground_truth_completeness: number;
        min_mean_parse_confidence: number;
        /** Share of answers the audit could not determine, above which the measurement is weak. */
        max_undetermined_share: number;
        /** A cited domain whose competitor citations reach this count makes getting listed there high impact. */
        high_impact_competitor_citations: number;
        /**
         * A website that refuses our fetch (401/403/429) is not reported when some query type's mention rate reaches
         * this: AI answers clearly know the startup, so the refusal is bot protection, not a crawler problem.
         */
        visible_mention_rate: number;
        /** A competitor mentioned less often than the startup is still a gap once it wins this many answers. */
        competitor_wins_when_ahead: number;
    };
    categories: Record<ActionCategory, CategoryDefaults>;
    priority: {
        severity: Record<Severity, number>;
        impact: Record<Impact, number>;
        effort_cost: Record<Effort, number>;
        /** Added to reach for every affected model beyond the first. */
        extra_model_reach: number;
        /** Multiplier for advice that targets a model the audit did not query. */
        unmeasured_factor: number;
    };
    /** Hours assumed per effort size when fitting actions into the founder's weekly capacity. */
    effort_hours: Record<Effort, number>;
    default_capacity_hours_per_week: number;
    /** Models whose answers come from live search (grounded); fixes show up there in days to weeks, not months. */
    grounded_models: string[];
    recheck_days: { grounded: number; training: number };
    max_actions: number;
    max_evidence_per_diagnosis: number;
    max_listing_actions: number;
    /** Comparison pages are written for the competitors that win the most answers; near-duplicates beyond this are cut. */
    max_competitor_actions: number;
    drafts: {
        /** Off by default when AI_VISIBILITY_ADVISOR_DRAFTS=false; a request can also turn drafts off. */
        enabled: boolean;
        /** LLM drafts per plan (each may use one regeneration), to keep a plan within free-tier quota. */
        max_llm_drafts: number;
        concurrency: number;
        timeout_ms: number;
        /** Attempts per call inside the shared LLM helper (transport and schema errors), not fact-check regenerations. */
        attempts: number;
        min_chars: number;
        max_chars: number;
        /** A longer heading is usually several questions or a paragraph run together (FAQ questions are exempt). */
        max_heading_chars: number;
        /** Claims no profile fact can back up. Matched as whole words, case-insensitive, outside quoted questions. */
        banned_phrases: string[];
    };
    /** Where the startup's own pages live, used to name the surfaces to correct. Keys are ground-truth fields. */
    fact_surfaces: Record<string, string[]>;
    progress: {
        /**
         * Below this many days since an action was done (or since the baseline), a training-time fix that has not
         * improved is reported as too early rather than unchanged or worse: the model has likely not been retrained yet.
         */
        min_days_for_training_effect: number;
        /** Same meaning as the audit's longitudinal swing threshold, for the report's metric deltas. */
        swing_threshold: number;
    };
}

export const DEFAULT_ADVISOR_CONFIG: AdvisorConfig = {
    thresholds: {
        low_discovery_mention_rate: 0.3,
        critical_discovery_mention_rate: 0.1,
        recognized_direct_mention_rate: 0.5,
        recognized_accuracy: 0.6,
        negative_framing_share: 0.25,
        critical_ground_truth_completeness: 0.4,
        min_ground_truth_completeness: 0.7,
        min_mean_parse_confidence: 0.5,
        max_undetermined_share: 0.2,
        high_impact_competitor_citations: 3,
        visible_mention_rate: 0.5,
        competitor_wins_when_ahead: 3,
    },
    categories: {
        fix_facts: { effort: "S", impact: "high" },
        refresh_stale: { effort: "S", impact: "high" },
        fix_consistency: { effort: "S", impact: "medium" },
        structured_data: { effort: "S", impact: "medium" },
        technical_access: { effort: "S", impact: "medium" },
        improve_measurement: { effort: "S", impact: "medium" },
        get_listed: { effort: "M", impact: "medium" },
        create_content: { effort: "M", impact: "high" },
        competitive_content: { effort: "M", impact: "medium" },
    },
    priority: {
        severity: { critical: 3, warning: 2, info: 1 },
        impact: { high: 3, medium: 2, low: 1 },
        effort_cost: { S: 1, M: 2, L: 4 },
        extra_model_reach: 0.25,
        unmeasured_factor: 0.5,
    },
    effort_hours: { S: 1, M: 4, L: 12 },
    default_capacity_hours_per_week: 5,
    // The audit's optional grounded provider (AI_VISIBILITY_GROUNDED=true); only matters when a run measured it.
    grounded_models: ["gemini_grounded"],
    recheck_days: { grounded: 21, training: 75 },
    max_actions: 15,
    max_evidence_per_diagnosis: 5,
    max_listing_actions: 3,
    max_competitor_actions: 2,
    drafts: {
        enabled: true,
        max_llm_drafts: 6,
        concurrency: 2,
        timeout_ms: 60_000,
        attempts: 2,
        min_chars: 40,
        max_chars: 4_000,
        max_heading_chars: 120,
        banned_phrases: ["best", "#1", "number one", "leading", "industry-leading", "world-class", "guaranteed", "cheapest", "fastest", "only solution", "revolutionary"],
    },
    fact_surfaces: {
        product_description: ["website homepage", "G2", "LinkedIn", "Product Hunt"],
        key_differentiators: ["website homepage", "G2", "Product Hunt"],
        pricing_model: ["website pricing page", "G2", "Product Hunt"],
        current_stage: ["LinkedIn", "Crunchbase", "press releases", "website About page"],
        founding_year: ["LinkedIn", "Crunchbase", "website About page"],
        tagline: ["website homepage", "G2", "LinkedIn", "Product Hunt"],
    },
    progress: { min_days_for_training_effect: 60, swing_threshold: 0.15 },
};

function assertValid(config: AdvisorConfig): void {
    const numbers = [
        ...Object.values(config.priority.severity),
        ...Object.values(config.priority.impact),
        ...Object.values(config.priority.effort_cost),
        ...Object.values(config.effort_hours),
    ];
    if (numbers.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error("AI visibility advisor config: priority weights and effort hours must be positive");
    if (config.max_actions < 1 || config.max_evidence_per_diagnosis < 1) throw new Error("AI visibility advisor config: max_actions and max_evidence_per_diagnosis must be at least 1");
    const t = config.thresholds;
    if (t.critical_discovery_mention_rate > t.low_discovery_mention_rate) throw new Error("AI visibility advisor config: critical_discovery_mention_rate exceeds low_discovery_mention_rate");
    if (t.critical_ground_truth_completeness > t.min_ground_truth_completeness) throw new Error("AI visibility advisor config: critical_ground_truth_completeness exceeds min_ground_truth_completeness");
    const d = config.drafts;
    if (d.max_llm_drafts < 0 || d.concurrency < 1 || d.attempts < 1 || d.min_chars > d.max_chars) throw new Error("AI visibility advisor config: invalid drafts settings");
    const p = config.progress;
    if (p.min_days_for_training_effect < 0 || p.swing_threshold <= 0) throw new Error("AI visibility advisor config: invalid progress settings");
}

/** Defaults, then the environment switch for drafts, then explicit overrides. */
export function resolveAdvisorConfig(overrides: DeepPartial<AdvisorConfig> = {}): AdvisorConfig {
    const fromEnv: DeepPartial<AdvisorConfig> = process.env.AI_VISIBILITY_ADVISOR_DRAFTS === "false" ? { drafts: { enabled: false } } : {};
    const config = mergeDeep(mergeDeep(DEFAULT_ADVISOR_CONFIG, fromEnv), overrides);
    assertValid(config);
    return config;
}
