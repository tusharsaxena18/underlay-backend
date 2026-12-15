// src\agents\aiVisibility\tools\compareLongitudinalRuns.ts
// Deltas between this run and the previous stored run for the same startup: per dimension, per model and per query type,
// with swings above a configurable threshold flagged. Runs are only comparable under the same scoring version.
import { SCORING_VERSION } from "../../../types/aiVisibility";
import type { AIVisibilityOutput } from "../../../types/schema";

export type Deltas = AIVisibilityOutput["findings"]["deltas_vs_previous_run"];

export const NO_BASELINE: Deltas = { baseline_run_id: null, composite: null, by_dimension: {}, by_model: {}, by_query_type: {}, large_swings: [] };

const delta = (current: number | null | undefined, previous: number | null | undefined): number | null =>
    typeof current === "number" && typeof previous === "number" ? Number((current - previous).toFixed(6)) : null;

function deltasOf(current: Record<string, number | null> | undefined, previous: Record<string, number | null> | undefined): Record<string, number | null> {
    const out: Record<string, number | null> = {};
    for (const key of new Set([...Object.keys(current ?? {}), ...Object.keys(previous ?? {})])) out[key] = delta(current?.[key], previous?.[key]);
    return out;
}

export interface LongitudinalResult {
    deltas: Deltas;
    limitations: string[];
}

export function computeDeltas(
    current: Pick<AIVisibilityOutput, "findings" | "scoring_details">,
    previous: { run_id: string; output: AIVisibilityOutput } | null,
    swingThreshold: number,
): LongitudinalResult {
    if (!previous) return { deltas: NO_BASELINE, limitations: ["No previous run is stored for this startup, so there are no deltas yet."] };

    if (previous.output.scoring_details.scoring_version !== SCORING_VERSION) {
        return {
            deltas: { ...NO_BASELINE, baseline_run_id: previous.run_id },
            limitations: [`The previous run used scoring version ${previous.output.scoring_details.scoring_version}, not ${SCORING_VERSION}; deltas were skipped because the scores are not comparable.`],
        };
    }

    const before = previous.output;
    const byDimension = deltasOf(current.scoring_details.component_scores, before.scoring_details.component_scores);
    const byModel = deltasOf(current.findings.metrics.mention_rate_by_model, before.findings.metrics.mention_rate_by_model);
    const byQueryType = deltasOf(current.findings.metrics.mention_rate_by_query_type, before.findings.metrics.mention_rate_by_query_type);
    const composite = delta(current.findings.metrics.composite_visibility_score, before.findings.metrics.composite_visibility_score);

    const swings: Deltas["large_swings"] = [];
    const collect = (scope: string, values: Record<string, number | null>): void => {
        for (const [name, value] of Object.entries(values)) if (value !== null && Math.abs(value) >= swingThreshold) swings.push({ scope, name, delta: value });
    };
    collect("dimension", byDimension);
    collect("model", byModel);
    collect("query_type", byQueryType);
    if (composite !== null && Math.abs(composite) >= swingThreshold) swings.push({ scope: "composite", name: "composite", delta: composite });

    return {
        deltas: {
            baseline_run_id: previous.run_id,
            composite,
            by_dimension: byDimension,
            by_model: byModel,
            by_query_type: byQueryType,
            large_swings: swings.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)),
        },
        limitations: [],
    };
}
