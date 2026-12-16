// src\agents\aiVisibility\tools\calculateVisibilityScore.ts
// The visibility score. Every dimension has an explicit formula over parsed responses; the composite is a weighted
// sum with configurable weights, renormalised over the dimensions that can be evaluated. No LLM is involved.
import {
    DIMENSIONS,
    DISCOVERY_QUERY_TYPES,
    GROUND_TRUTH_FIELDS,
    KNOWN_MODELS,
    type AccuracyDiffEntry,
    type CompetitorStats,
    type ConfidenceResult,
    type Dimension,
    type DimensionScores,
    type NormalizedGroundTruth,
    type ParsedResponse,
    type QueryType,
    type ScoreResult,
} from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";

const mean = (values: number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const rate = (hits: number, total: number): number | null => (total === 0 ? null : hits / total);

/** Responses that could be determined: `undetermined` ones are excluded from every denominator. */
export const determinable = (responses: ParsedResponse[]): ParsedResponse[] => responses.filter((r) => r.mentioned !== null);

export function mentionRate(responses: ParsedResponse[], types: readonly QueryType[]): number | null {
    const pool = determinable(responses).filter((r) => types.includes(r.query_type));
    return rate(pool.filter((r) => r.mentioned === true).length, pool.length);
}

/** Share of the determinable discovery responses in which `mentioned` holds, per query id (for "queries they win"). */
function positionScore(responses: ParsedResponse[]): { score: number | null; nonMentions: number } {
    const pool = determinable(responses).filter((r) => DISCOVERY_QUERY_TYPES.includes(r.query_type));
    const mentioned = pool.filter((r) => r.mentioned === true && r.position_score !== null);
    return { score: mean(mentioned.map((r) => r.position_score as number)), nonMentions: pool.filter((r) => r.mentioned === false).length };
}

function sentimentScore(responses: ParsedResponse[], config: VisibilityConfig): number | null {
    const framed = determinable(responses).filter((r) => r.mentioned === true && r.framing !== null);
    return mean(framed.map((r) => config.sentiment_map[r.framing as keyof typeof config.sentiment_map]));
}

/** Weighted share of correct fields; `not_stated` and `unverified` are excluded, and a field with no evidence is not evaluable. */
export function accuracyScore(entries: AccuracyDiffEntry[], groundTruth: NormalizedGroundTruth, config: VisibilityConfig): number | null {
    let weighted = 0;
    let totalWeight = 0;
    for (const field of GROUND_TRUTH_FIELDS) {
        if (groundTruth[field] === undefined) continue;
        const stated = entries.filter((e) => e.field === field && e.verdict !== "not_stated" && e.verdict !== "unverified");
        if (stated.length === 0) continue;
        const values = stated.map((e) => config.verdict_values[e.verdict as keyof typeof config.verdict_values]);
        const weight = config.accuracy_field_weights[field];
        weighted += weight * (mean(values) as number);
        totalWeight += weight;
    }
    return totalWeight === 0 ? null : weighted / totalWeight;
}

/** Startup share of voice in each comparison answer, against the competitor named in that query. */
function comparisonShare(responses: ParsedResponse[], competitorResponses: ParsedResponse[]): number | null {
    const byQuery = new Map(competitorResponses.map((r) => [r.query_id, r]));
    const shares: number[] = [];
    for (const startup of determinable(responses).filter((r) => r.query_type === "comparison")) {
        const rival = byQuery.get(startup.query_id);
        if (!rival || rival.mentioned === null) continue;
        const total = startup.mention_count + rival.mention_count;
        if (total > 0) shares.push(startup.mention_count / total);
    }
    return mean(shares);
}

export interface FairnessInputs {
    startupResponses: ParsedResponse[];
    /** The competitor's parse of each comparison answer (same query ids), when available. */
    competitorComparisons: ParsedResponse[];
    competitorStats: CompetitorStats[] | null;
}

/**
 * Competitive fairness = (startup share of voice ÷ average competitor share of voice, capped at 1) × (1 − misattribution rate),
 * blended with the benchmark mention-rate ratio when benchmarking succeeded.
 */
export function fairnessScore(inputs: FairnessInputs, config: VisibilityConfig): { score: number | null; basis: ScoreResult["fairness_basis"] } {
    const startupShare = comparisonShare(inputs.startupResponses, inputs.competitorComparisons);
    if (startupShare === null) return { score: null, basis: "not_evaluable" };

    const competitorShare = 1 - startupShare;
    const comparisonPart = competitorShare === 0 ? 1 : Math.min(1, startupShare / competitorShare);

    const pool = determinable(inputs.startupResponses);
    const misattribution = rate(pool.filter((r) => r.framing === "misattributed").length, pool.length) ?? 0;

    const stats = inputs.competitorStats?.filter((s) => s.their_mention_rate !== null) ?? [];
    const ours = mentionRate(inputs.startupResponses, DISCOVERY_QUERY_TYPES);
    if (stats.length === 0 || ours === null) {
        return { score: clamp01(comparisonPart * (1 - misattribution)), basis: "comparison_only" };
    }

    const theirs = mean(stats.map((s) => s.their_mention_rate as number)) as number;
    const benchmarkRatio = theirs === 0 ? 1 : Math.min(1, ours / theirs);
    const blend = config.scoring.fairness_benchmark_blend;
    return { score: clamp01(((1 - blend) * comparisonPart + blend * benchmarkRatio) * (1 - misattribution)), basis: "comparison_and_benchmark" };
}

export function compositeScore(scores: DimensionScores, config: VisibilityConfig): { composite: number | null; included: Dimension[]; weights: Record<string, number> } {
    const included = DIMENSIONS.filter((d) => scores[d] !== null && config.weights[d] > 0);
    const totalWeight = included.reduce((sum, d) => sum + config.weights[d], 0);
    if (included.length === 0 || totalWeight === 0) return { composite: null, included: [], weights: {} };

    const weights = Object.fromEntries(included.map((d) => [d, config.weights[d] / totalWeight]));
    const composite = included.reduce((sum, d) => sum + (scores[d] as number) * (weights[d] as number), 0);
    return { composite: clamp01(composite), included, weights };
}

function rateByModel(responses: ParsedResponse[], queried: string[]): Record<string, number | null> {
    const out: Record<string, number | null> = Object.fromEntries(KNOWN_MODELS.map((m) => [m, null]));
    for (const provider of queried) out[provider] = mentionRate(responses.filter((r) => r.provider === provider), DISCOVERY_QUERY_TYPES);
    return out;
}

export interface ScoreInputs extends FairnessInputs {
    accuracyEntries: AccuracyDiffEntry[];
    groundTruth: NormalizedGroundTruth;
    /** Models that were actually queried this run. */
    queriedModels: string[];
}

export function computeScores(inputs: ScoreInputs, config: VisibilityConfig): ScoreResult {
    const { startupResponses } = inputs;
    const limitations: string[] = [];
    const position = positionScore(startupResponses);
    const fairness = fairnessScore(inputs, config);

    const scores: DimensionScores = {
        mention_rate: mentionRate(startupResponses, DISCOVERY_QUERY_TYPES),
        position: position.score,
        accuracy: accuracyScore(inputs.accuracyEntries, inputs.groundTruth, config),
        sentiment: sentimentScore(startupResponses, config),
        competitive_fairness: fairness.score,
    };
    for (const dimension of DIMENSIONS) {
        if (scores[dimension] === null) limitations.push(`${dimension} is not evaluable for this run and was left out of the composite.`);
    }

    const { composite, included, weights } = compositeScore(scores, config);
    const byType: Record<string, number | null> = {};
    for (const type of ["category", "problem", "comparison"] as const) {
        byType[type] = mentionRate(startupResponses, [type]);
    }

    return {
        scores,
        composite,
        dimensions_included: included,
        weights_used: weights,
        mention_rate_by_model: rateByModel(startupResponses, inputs.queriedModels),
        mention_rate_by_query_type: byType,
        non_mention_count: position.nonMentions,
        fairness_basis: fairness.basis,
        limitations,
    };
}

export interface ConfidenceInputs {
    groundTruthCompleteness: number;
    /** Per queried model: calls attempted and succeeded. */
    providerStats: { provider: string; attempted: number; succeeded: number }[];
    startupResponses: ParsedResponse[];
}

/** Confidence = ground-truth completeness × model coverage × mean parse confidence. Nothing is hard-coded: thin inputs lower it. */
export function computeConfidence(inputs: ConfidenceInputs, config: VisibilityConfig): ConfidenceResult {
    const attempted = inputs.providerStats.filter((p) => p.attempted > 0);
    const successful = attempted.filter((p) => p.succeeded / p.attempted >= config.scoring.model_success_threshold);
    const modelCoverage = attempted.length === 0 ? 0 : successful.length / attempted.length;

    const parseValues = determinable(inputs.startupResponses).map((r) => r.parse_confidence);
    const meanParse = mean(parseValues) ?? 0;

    return {
        confidence: Number((inputs.groundTruthCompleteness * modelCoverage * meanParse).toFixed(4)),
        ground_truth_completeness: inputs.groundTruthCompleteness,
        model_coverage: modelCoverage,
        mean_parse_confidence: Number(meanParse.toFixed(4)),
    };
}
