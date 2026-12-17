// src\agents\aiVisibility\tools\assembleReport.ts
// Builds the validated output from the run's findings. Everything here is deterministic: the summary, flags, status,
// confidence and source type are computed from the data, never written or rated by an LLM.
import {
    DIMENSIONS,
    KNOWN_MODELS,
    SCORING_VERSION,
    type AccuracyDiffEntry,
    type CompetitorStats,
    type ConsistencyIssue,
    type KnowledgeCutoffFlag,
    type ModelRecommendation,
    type NormalizedGroundTruth,
    type ParsedResponse,
    type RawResponse,
    type RunError,
    type RunStats,
    type ScoreResult,
    type SourceTraceEntry,
    type SurfaceSnapshot,
    type VisibilityFlag,
} from "../../../types/aiVisibility";
import { AIVisibilityOutputSchema, type AIVisibilityOutput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import { computeConfidence, determinable } from "./calculateVisibilityScore";
import type { Deltas } from "./compareLongitudinalRuns";
import { NO_BASELINE } from "./compareLongitudinalRuns";
import type { ProviderStats } from "./executeAIQueries";

export interface AssembleInput {
    runId: string;
    runTimestamp: string;
    startupName: string;
    /** Set when the run could not produce a result at all (invalid input, no model answered). */
    fatalError: string | null;
    groundTruthCompleteness: number;
    groundTruth: NormalizedGroundTruth | null;
    queriesGenerated: number;
    raw: RawResponse[];
    providerStats: ProviderStats[];
    parsed: ParsedResponse[];
    accuracyEntries: AccuracyDiffEntry[];
    cutoffFlags: KnowledgeCutoffFlag[];
    sourceTrace: SourceTraceEntry[];
    surfaces: SurfaceSnapshot[];
    consistencyIssues: ConsistencyIssue[];
    score: ScoreResult | null;
    competitorStats: CompetitorStats[] | null;
    recommendations: ModelRecommendation[];
    deltas: Deltas;
    errors: RunError[];
    limitations: string[];
    budget: { cost_usd: number; cap_hit: boolean; skipped: number };
    escalations: number;
    serpUsed: boolean;
    config: VisibilityConfig;
}

const SOURCE_NAMES: Record<string, string> = {
    gemini: "Google API",
    chatgpt: "OpenAI API",
    claude: "Anthropic API",
    perplexity: "Perplexity API",
    grok: "xAI API",
    gpt_oss: "Groq API (gpt-oss open weights)",
    qwen: "Groq API (Qwen open weights)",
};

/** Answers cut off at a provider's length cap may omit mentions the model would have made later, so they are disclosed per model. */
function truncationNotes(raw: RawResponse[]): string[] {
    const byProvider = new Map<string, number>();
    for (const r of raw) if (r.truncated) byProvider.set(r.provider, (byProvider.get(r.provider) ?? 0) + 1);
    return [...byProvider].map(([provider, n]) => `${n} answer(s) from ${provider} were cut off at the provider's length cap; mentions later in those answers would be missed.`);
}

const pct = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
const round4 = (value: number | null): number | null => (value === null ? null : Number(value.toFixed(4)));

function buildFlags(i: AssembleInput, score: ScoreResult, undetermined: number): VisibilityFlag[] {
    const flags: VisibilityFlag[] = [];
    const flag = (code: string, severity: VisibilityFlag["severity"], message: string, evidence?: string[]): void => {
        flags.push({ code, severity, message, ...(evidence && evidence.length ? { evidence_ids: evidence.slice(0, 10) } : {}) });
    };

    for (const stats of i.providerStats) {
        if (stats.attempted > 0 && stats.failed > 0) {
            flag("provider_partial_failure", stats.succeeded === 0 ? "critical" : "warning", `${stats.provider}: ${stats.failed} of ${stats.attempted} calls failed.`);
        }
        if (stats.skipped > 0) flag("calls_skipped", "warning", `${stats.provider}: ${stats.skipped} calls were skipped.`);
    }
    if (i.budget.cap_hit) flag("cost_cap_hit", "warning", `The run cost cap was reached; ${i.budget.skipped} planned call(s) were skipped, so metrics rest on a partial battery.`);
    if (undetermined > 0) flag("undetermined_responses", "info", `${undetermined} answer(s) could not be determined and were excluded from every metric.`);

    for (const cutoff of i.cutoffFlags) {
        flag("knowledge_cutoff", "warning", `${cutoff.model} describes an outdated ${cutoff.field}: "${cutoff.stale_value}" (now "${cutoff.current_value}").`, [cutoff.query_id]);
    }

    const incorrect = i.accuracyEntries.filter((e) => e.verdict === "incorrect");
    for (const model of [...new Set(incorrect.map((e) => e.model))]) {
        const fields = [...new Set(incorrect.filter((e) => e.model === model).map((e) => e.field))];
        flag("inaccurate_claims", "warning", `${model} states incorrect ${fields.join(", ")}.`, incorrect.filter((e) => e.model === model).map((e) => e.response_id));
    }

    for (const [model, rate] of Object.entries(score.mention_rate_by_model)) {
        if (rate === 0) flag("zero_mentions", "warning", `${model} never mentioned ${i.startupName} in category or problem queries.`);
    }
    for (const rival of i.competitorStats ?? []) {
        if ((rival.their_mention_rate ?? 0) > 0 && (rival.our_mention_rate ?? 0) === 0) {
            flag("competitor_outranks", "warning", `${rival.competitor} is mentioned in ${pct(rival.their_mention_rate)} of discovery answers while ${i.startupName} is not mentioned.`, rival.queries_they_win);
        }
    }

    const pool = determinable(i.parsed);
    const misattributed = pool.filter((r) => r.framing === "misattributed");
    if (pool.length > 0 && misattributed.length / pool.length >= 0.3) {
        flag("misattribution", "warning", `${misattributed.length} of ${pool.length} answers attribute a different product or description to the name.`, misattributed.map((r) => r.response_id));
    }
    if (i.consistencyIssues.length > 0) flag("surface_inconsistency", "warning", `${i.consistencyIssues.length} contradiction(s) between the startup's public surfaces.`);
    for (const dimension of DIMENSIONS) {
        if (score.scores[dimension] === null) flag("dimension_not_evaluable", "info", `${dimension} could not be evaluated for this run.`);
    }
    for (const error of i.errors) flag("run_error", "warning", `${error.node}${error.provider ? `/${error.provider}` : ""}: ${error.message}`);
    return flags;
}

function summarize(i: AssembleInput, score: ScoreResult, confidence: number): string {
    const discovery = determinable(i.parsed).filter((r) => r.query_type === "category" || r.query_type === "problem");
    const mentioned = discovery.filter((r) => r.mentioned === true).length;
    const first = discovery.length === 0
        ? `${i.startupName}: no discovery answers could be evaluated.`
        : `${i.startupName} was mentioned in ${mentioned} of ${discovery.length} category and problem answers (${pct(score.scores.mention_rate)}).`;
    const composite = score.composite === null ? "no composite score could be computed" : `composite visibility score ${score.composite.toFixed(2)} from ${score.dimensions_included.length} of 5 dimensions`;
    const issues: string[] = [];
    if (i.cutoffFlags.length) issues.push(`${i.cutoffFlags.length} outdated claim(s)`);
    if (i.consistencyIssues.length) issues.push(`${i.consistencyIssues.length} surface contradiction(s)`);
    const incorrect = i.accuracyEntries.filter((e) => e.verdict === "incorrect").length;
    if (incorrect) issues.push(`${incorrect} incorrect claim(s)`);
    return `${first} ${composite[0]?.toUpperCase()}${composite.slice(1)} (confidence ${confidence.toFixed(2)})${issues.length ? `; ${issues.join(", ")} found` : ""}.`;
}

function failed(i: AssembleInput, reason: string): AIVisibilityOutput {
    const message = `The AI visibility audit could not be completed: ${reason}`;
    const empty = Object.fromEntries(KNOWN_MODELS.map((m) => [m, null]));
    return AIVisibilityOutputSchema.parse({
        agent_name: "ai_visibility",
        status: "failed",
        run_id: i.runId,
        startup_name: i.startupName || "unknown",
        run_timestamp: i.runTimestamp,
        generated_at: new Date().toISOString(),
        findings: {
            summary: message,
            metrics: {
                mention_rate_by_model: empty,
                mention_rate_by_query_type: { category: null, problem: null, comparison: null },
                avg_position_score: null, accuracy_score: null, sentiment_score: null, competitive_fairness_score: null,
                composite_visibility_score: null, dimensions_included: [], weights_used: {},
            },
            accuracy_diff: [], flags: [message], flag_details: [{ code: "run_failed", severity: "critical", message }],
            knowledge_cutoff_flags: [], source_trace: [], consistency_issues: [], competitive_gap: [], model_recommendations: [],
            deltas_vs_previous_run: NO_BASELINE,
        },
        scoring_details: {
            component_scores: Object.fromEntries(DIMENSIONS.map((d) => [d, null])),
            weights_used: {}, coverage: 0, scoring_version: SCORING_VERSION, limitations: [reason], fairness_basis: "not_evaluable", non_mention_count: 0,
        },
        confidence: 0,
        confidence_breakdown: { ground_truth_completeness: i.groundTruthCompleteness, model_coverage: 0, mean_parse_confidence: 0 },
        run_stats: {
            queries_generated: i.queriesGenerated, calls_attempted: 0, calls_succeeded: 0, undetermined_responses: 0, escalations: 0,
            cost_usd: i.budget.cost_usd, cost_cap_hit: i.budget.cap_hit, cached_responses: 0, calls_skipped_by_cap: i.budget.skipped, models_queried: [],
        },
        source_type: "unverified",
        sources_used: [],
        raw_trace_id: i.runId,
        limitations: [reason, ...i.limitations],
    });
}

export function assembleReport(i: AssembleInput): AIVisibilityOutput {
    const succeeded = i.providerStats.reduce((n, s) => n + s.succeeded, 0);
    if (i.fatalError) return failed(i, i.fatalError);
    if (!i.score || succeeded === 0) return failed(i, "no model returned a usable answer");

    const score = i.score;
    const confidence = computeConfidence({
        groundTruthCompleteness: i.groundTruthCompleteness,
        providerStats: i.providerStats,
        startupResponses: i.parsed,
    }, i.config);
    const undetermined = i.parsed.filter((r) => r.status === "undetermined").length;
    const models = i.providerStats.filter((s) => s.attempted > 0).map((s) => s.provider);
    const flagDetails = buildFlags(i, score, undetermined);

    const incomplete = DIMENSIONS.some((d) => score.scores[d] === null);
    const modelProblem = i.providerStats.some((s) => s.failed > 0 || s.skipped > 0);
    const status: AIVisibilityOutput["status"] = i.errors.length > 0 || i.budget.cap_hit || modelProblem || incomplete ? "partial" : "success";

    const unqueried = KNOWN_MODELS.filter((m) => !models.includes(m));
    const limitations = [
        ...(unqueried.length ? [`Models not queried in this run: ${unqueried.join(", ")}.`] : []),
        ...truncationNotes(i.raw),
        ...score.limitations,
        ...i.limitations,
    ];

    const stats: RunStats = {
        queries_generated: i.queriesGenerated,
        calls_attempted: i.providerStats.reduce((n, s) => n + s.attempted, 0),
        calls_succeeded: succeeded,
        undetermined_responses: undetermined,
        escalations: i.escalations,
        cost_usd: i.budget.cost_usd,
        cost_cap_hit: i.budget.cap_hit,
        cached_responses: i.providerStats.reduce((n, s) => n + s.cached, 0),
        calls_skipped_by_cap: i.budget.skipped,
        models_queried: models,
    };

    const sourceType = confidence.confidence >= 0.75 && confidence.model_coverage >= 0.9
        ? "verified"
        : confidence.confidence < 0.4 || confidence.model_coverage < 0.5 ? "unverified" : "mixed";
    const sourcesUsed = [
        ...models.map((m) => SOURCE_NAMES[m] ?? m),
        ...(i.serpUsed ? ["SerpAPI"] : []),
        ...(i.surfaces.some((s) => s.reachable) ? ["Public surfaces"] : []),
    ];

    return AIVisibilityOutputSchema.parse({
        agent_name: "ai_visibility",
        status,
        run_id: i.runId,
        startup_name: i.startupName,
        run_timestamp: i.runTimestamp,
        generated_at: new Date().toISOString(),
        findings: {
            summary: summarize(i, score, confidence.confidence),
            metrics: {
                mention_rate_by_model: score.mention_rate_by_model,
                mention_rate_by_query_type: score.mention_rate_by_query_type,
                avg_position_score: round4(score.scores.position),
                accuracy_score: round4(score.scores.accuracy),
                sentiment_score: round4(score.scores.sentiment),
                competitive_fairness_score: round4(score.scores.competitive_fairness),
                composite_visibility_score: round4(score.composite),
                dimensions_included: score.dimensions_included,
                weights_used: score.weights_used,
            },
            accuracy_diff: i.accuracyEntries.filter((e) => e.verdict !== "not_stated"),
            flags: flagDetails.map((f) => f.message),
            flag_details: flagDetails,
            knowledge_cutoff_flags: i.cutoffFlags,
            source_trace: i.sourceTrace,
            consistency_issues: i.consistencyIssues,
            competitive_gap: (i.competitorStats ?? []).map((c) => ({
                competitor: c.competitor,
                their_mention_rate: round4(c.their_mention_rate),
                our_mention_rate: round4(c.our_mention_rate),
                queries_they_win: c.queries_they_win,
            })),
            model_recommendations: i.recommendations,
            deltas_vs_previous_run: i.deltas,
        },
        scoring_details: {
            component_scores: score.scores,
            weights_used: score.weights_used,
            coverage: score.dimensions_included.length / DIMENSIONS.length,
            scoring_version: SCORING_VERSION,
            limitations: score.limitations,
            fairness_basis: score.fairness_basis,
            non_mention_count: score.non_mention_count,
        },
        confidence: confidence.confidence,
        confidence_breakdown: {
            ground_truth_completeness: confidence.ground_truth_completeness,
            model_coverage: confidence.model_coverage,
            mean_parse_confidence: confidence.mean_parse_confidence,
        },
        run_stats: stats,
        source_type: sourceType,
        sources_used: sourcesUsed,
        raw_trace_id: i.runId,
        limitations,
    });
}

/** A schema-valid failed report for when the graph itself could not finish (e.g. an unexpected exception). */
export function failedReport(base: { runId: string; runTimestamp: string; startupName: string; reason: string; config: VisibilityConfig; limitations?: string[] }): AIVisibilityOutput {
    return assembleReport({
        runId: base.runId,
        runTimestamp: base.runTimestamp,
        startupName: base.startupName,
        fatalError: base.reason,
        groundTruthCompleteness: 0,
        groundTruth: null,
        queriesGenerated: 0,
        raw: [],
        providerStats: [],
        parsed: [],
        accuracyEntries: [],
        cutoffFlags: [],
        sourceTrace: [],
        surfaces: [],
        consistencyIssues: [],
        score: null,
        competitorStats: null,
        recommendations: [],
        deltas: NO_BASELINE,
        errors: [],
        limitations: base.limitations ?? [],
        budget: { cost_usd: 0, cap_hit: false, skipped: 0 },
        escalations: 0,
        serpUsed: false,
        config: base.config,
    });
}
