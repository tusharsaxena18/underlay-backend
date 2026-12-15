import type { CoreMetric, ExtractionMethod, Provenance } from "../../../types/businessModel";

/**
 * Confidence is computed from provenance and extraction method, never rated by the LLM:
 * extracted 0.9 > inferred 0.6 > benchmarked 0.3, minus a penalty for values read off a chart.
 */
const BASE_CONFIDENCE: Record<Provenance, number> = { extracted: 0.9, inferred: 0.6, benchmarked: 0.3 };
export const CHART_PENALTY = 0.15;

export const round = (n: number, dp = 2): number => Math.round(n * 10 ** dp) / 10 ** dp;

export function scoreConfidence(provenance: Provenance, method: ExtractionMethod): number {
    const penalty = method === "chart" ? CHART_PENALTY : 0;
    return round(Math.max(0, BASE_CONFIDENCE[provenance] - penalty));
}

export type OutputField = CoreMetric | "pricing_strategy" | "moat_type";

/** How central each field is to downstream agents (Financial Forensics needs CAC most). Sums to 1. */
export const FIELD_WEIGHTS: Record<OutputField, number> = {
    cac: 0.25,
    ltv: 0.2,
    payback_period_months: 0.2,
    gross_margin_pct: 0.2,
    pricing_strategy: 0.05,
    moat_type: 0.1,
};

const CORE_FIELDS: OutputField[] = ["cac", "ltv", "payback_period_months", "gross_margin_pct"];

/**
 * Agent-level confidence: half the weighted average (missing fields count as 0) and half the
 * weakest present field, so one strong extracted field cannot mask several benchmarked ones.
 * Each missing core metric lowers the ceiling further (0.6 for one, 0.5 for two, ...).
 */
export function rollupConfidence(confidences: Record<OutputField, number>): number {
    const fields = Object.keys(FIELD_WEIGHTS) as OutputField[];
    const present = fields.map((f) => confidences[f]).filter((c) => c > 0);
    if (present.length === 0) return 0;

    const weighted = fields.reduce((sum, f) => sum + FIELD_WEIGHTS[f] * confidences[f], 0);
    let score = 0.5 * weighted + 0.5 * Math.min(...present);

    const missingCore = CORE_FIELDS.filter((f) => !(confidences[f] > 0)).length;
    if (missingCore > 0) score = Math.min(score, 0.6 - 0.1 * (missingCore - 1));

    return round(Math.max(0, score));
}

/** The weakest provenance wins: any benchmarked field makes the whole agent "benchmark". */
export function rollupSourceType(provenances: (Provenance | null)[]): "verified" | "inferred" | "benchmark" {
    const present = provenances.filter((p): p is Provenance => p !== null);
    if (present.includes("benchmarked")) return "benchmark";
    if (present.length === 0 || present.includes("inferred")) return "inferred";
    return "verified";
}
