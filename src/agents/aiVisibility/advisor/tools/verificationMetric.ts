// Reads an action's verification metric (as planActions writes it) from an audit output, as one number plus which
// direction is better. Counts of problems (flags, conflicts, lost answers) are lower-is-better; rates are higher-is-better.
// A metric the audit did not measure reads as null, never as 0, so it cannot pass for an improvement.
import type { ParsedResponse, Verdict } from "../../../../types/aiVisibility";
import type { AIVisibilityOutput } from "../../../../types/schema";
import { websiteFetchError } from "./diagnose";

export interface MetricReading {
    value: number | null;
    better: "higher" | "lower";
}

const higher = (value: number | null | undefined): MetricReading => ({ value: value ?? null, better: "higher" });
const lower = (value: number | null): MetricReading => ({ value, better: "lower" });

// Partially correct answers are half right: moving from wrong to partly right should register as progress.
const VERDICT_SCORE: Partial<Record<Verdict, number>> = { correct: 1, partially_correct: 0.5, incorrect: 0, outdated: 0 };

function fieldAccuracy(output: AIVisibilityOutput, field: string): number | null {
    const scores = output.findings.accuracy_diff
        .filter((d) => d.field === field)
        .map((d) => VERDICT_SCORE[d.verdict])
        .filter((score): score is number => score !== undefined);
    return scores.length === 0 ? null : scores.reduce((sum, s) => sum + s, 0) / scores.length;
}

/** The part of `metric` between a prefix and a suffix; names such as "g2.com" or "Monday.com" contain dots. */
function between(metric: string, prefix: string, suffix: string): string | null {
    return metric.startsWith(prefix) && metric.endsWith(suffix) && metric.length > prefix.length + suffix.length
        ? metric.slice(prefix.length, metric.length - suffix.length)
        : null;
}

export function readVerificationMetric(output: AIVisibilityOutput, metric: string): MetricReading {
    const f = output.findings;
    const m = f.metrics;

    if (metric === "confidence_breakdown.ground_truth_completeness") return higher(output.confidence_breakdown.ground_truth_completeness);
    if (metric === "consistency_audit.website.reachable") return higher(websiteFetchError(f.flag_details) ? 0 : 1);
    if (metric === "findings.flag_details.misattribution") return lower(f.flag_details.filter((d) => d.code === "misattribution").length);

    const dimension = between(metric, "scoring_details.component_scores.", "");
    if (dimension !== null) return higher(output.scoring_details.component_scores[dimension]);
    const byModel = between(metric, "metrics.mention_rate_by_model.", "");
    if (byModel !== null) return higher(m.mention_rate_by_model[byModel]);
    const byType = between(metric, "metrics.mention_rate_by_query_type.", "");
    if (byType !== null) return higher(m.mention_rate_by_query_type[byType]);
    if (metric === "metrics.accuracy_score") return higher(m.accuracy_score);
    if (metric === "metrics.sentiment_score") return higher(m.sentiment_score);
    if (metric === "metrics.competitive_fairness_score") return higher(m.competitive_fairness_score);
    if (metric === "metrics.composite_visibility_score") return higher(m.composite_visibility_score);

    const accuracyField = between(metric, "accuracy_diff.", "");
    if (accuracyField !== null) return higher(fieldAccuracy(output, accuracyField));
    const cutoffField = between(metric, "knowledge_cutoff_flags.", "");
    if (cutoffField !== null) return lower(f.knowledge_cutoff_flags.filter((k) => k.field === cutoffField).length);
    const consistencyField = between(metric, "consistency_issues.", "");
    if (consistencyField !== null) return lower(f.consistency_issues.filter((c) => c.field === consistencyField).length);

    const domain = between(metric, "source_trace.", ".startup_present");
    if (domain !== null) {
        const trace = f.source_trace.find((t) => t.domain === domain);
        return higher(trace ? (trace.startup_present ? 1 : 0) : null);
    }
    const competitor = between(metric, "competitive_gap.", ".queries_they_win");
    if (competitor !== null) {
        // The audit lists every competitor it benchmarked, so an absent one was not measured (not "wins nothing").
        const gap = f.competitive_gap.find((g) => g.competitor === competitor);
        return lower(gap ? gap.queries_they_win.length : null);
    }
    return higher(null);
}

/** Metrics that are mention rates, which can be re-measured on just the questions an action targeted. */
export function mentionModelOf(metric: string): { model?: string } | null {
    if (metric === "scoring_details.component_scores.mention_rate") return {};
    const model = between(metric, "metrics.mention_rate_by_model.", "");
    return model === null ? null : { model };
}

/** Share of the startup's determined answers to the given questions that mention it; null when there are none. */
export function watchedMentionRate(parsed: ParsedResponse[], o: { subject: string; queryIds: string[]; model?: string }): number | null {
    const ids = new Set(o.queryIds);
    const rows = parsed.filter((r) => r.subject === o.subject && ids.has(r.query_id) && r.mentioned !== null && (o.model === undefined || r.provider === o.model));
    return rows.length === 0 ? null : rows.filter((r) => r.mentioned === true).length / rows.length;
}
