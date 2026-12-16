// src\agents\aiVisibility\tools\accuracy.ts
// Structured, field-by-field diff of what a model claimed against the ground truth. Structured fields (year, stage,
// pricing) are compared exactly; free-text fields (description, differentiators) by word overlap with configurable
// thresholds. Overlap can confirm a free-text claim but never refute it, so low overlap is `unverified`, not
// `incorrect`. No LLM is involved in any verdict.
import type {
    AccuracyDiffEntry,
    GroundTruthField,
    NormalizedGroundTruth,
    ParsedResponse,
    Verdict,
} from "../../../types/aiVisibility";
import { FACT_QUERY_TYPES, GROUND_TRUTH_FIELDS } from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";
import { describePricing, extractPricing, normalizeStage, pricingTypesCompatible, stageRank } from "./facts";
import { dice, recall } from "./text";

export interface FieldDiff {
    verdict: Verdict;
    claimed: string | null;
    truth: string | null;
    quote?: string;
    method: "structured" | "lexical";
    /** Why a verdict is "outdated", when it is. */
    outdated_reason?: "matches_previous_value" | "model_cutoff_precedes_update" | "earlier_stage";
}

export interface AccuracyContext {
    groundTruth: NormalizedGroundTruth;
    config: VisibilityConfig;
}

const NOT_STATED = (truth: string | null, method: FieldDiff["method"]): FieldDiff => ({ verdict: "not_stated", claimed: null, truth, method });

/** True when the ground-truth field changed after the model's training cutoff, so the model cannot know the new value. */
function updatedAfterCutoff(field: string, provider: string, ctx: AccuracyContext): boolean {
    const cutoff = ctx.config.providers[provider]?.knowledge_cutoff;
    const updated = ctx.groundTruth.field_last_updated[field as keyof NormalizedGroundTruth["field_last_updated"]];
    if (!cutoff || !updated) return false;
    return Date.parse(updated) > Date.parse(cutoff);
}

function asOutdatedIfStale(diff: FieldDiff, field: string, provider: string, ctx: AccuracyContext): FieldDiff {
    if ((diff.verdict === "incorrect" || diff.verdict === "partially_correct") && updatedAfterCutoff(field, provider, ctx)) {
        return { ...diff, verdict: "outdated", outdated_reason: "model_cutoff_precedes_update" };
    }
    return diff;
}

function diffFoundingYear(parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff {
    const truth = ctx.groundTruth.founding_year;
    const claim = parsed.claims.founding_year;
    if (truth === undefined) return NOT_STATED(null, "structured");
    if (!claim) return NOT_STATED(String(truth), "structured");
    return {
        verdict: claim.value === truth ? "correct" : "incorrect",
        claimed: String(claim.value),
        truth: String(truth),
        quote: claim.quote,
        method: "structured",
    };
}

function diffStage(parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff {
    const truthText = ctx.groundTruth.current_stage;
    const claim = parsed.claims.current_stage;
    if (!truthText) return NOT_STATED(null, "structured");
    if (!claim) return NOT_STATED(truthText, "structured");

    const truthStage = normalizeStage(truthText);
    const claimed = claim.value;
    const base = { claimed, truth: truthText, quote: claim.quote, method: "structured" as const };
    if (!truthStage) return { ...base, verdict: claimed.toLowerCase() === truthText.toLowerCase() ? "correct" : "incorrect" };

    const claimedRank = stageRank(claimed as ReturnType<typeof normalizeStage> & string);
    const truthRank = stageRank(truthStage);
    if (claimedRank === truthRank) return { ...base, verdict: "correct" };
    // An earlier stage than today's is what a model with older training data would say.
    if (claimedRank >= 0 && claimedRank < truthRank) return { ...base, verdict: "outdated", outdated_reason: "earlier_stage" };
    return { ...base, verdict: "incorrect" };
}

function diffPricing(parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff {
    const truthText = ctx.groundTruth.pricing_model;
    const claim = parsed.claims.pricing_model;
    if (!truthText) return NOT_STATED(null, "structured");
    if (!claim) return NOT_STATED(truthText, "structured");

    const truth = extractPricing(truthText);
    const base = { claimed: describePricing(claim.value), truth: truthText, quote: claim.quote, method: "structured" as const };
    if (!truth) return { ...base, verdict: "not_stated", claimed: null, method: "lexical" };

    const parts: boolean[] = [];
    if (claim.value.model_type && truth.model_type) parts.push(pricingTypesCompatible(claim.value.model_type, truth.model_type));
    if (claim.value.prices.length > 0 && truth.prices.length > 0) {
        parts.push(claim.value.prices.every((claimed) =>
            truth.prices.some((real) => real.amount === claimed.amount && (!claimed.period || !real.period || claimed.period === real.period))));
    }
    if (parts.length === 0) return { ...base, verdict: "not_stated", claimed: null };
    if (parts.every(Boolean)) return { ...base, verdict: "correct" };
    return { ...base, verdict: parts.some(Boolean) ? "partially_correct" : "incorrect" };
}

function lexicalVerdict(score: number, correct: number, partial: number): Verdict {
    if (score >= correct) return "correct";
    return score >= partial ? "partially_correct" : "unverified";
}

function diffDescription(parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff {
    const truth = ctx.groundTruth.product_description;
    const claim = parsed.claims.product_description;
    if (!truth) return NOT_STATED(null, "lexical");
    if (!claim) return NOT_STATED(truth, "lexical");

    const { description_correct, description_partial, previous_value_match } = ctx.config.accuracy;
    const base = { claimed: claim.value, truth, quote: claim.quote, method: "lexical" as const };
    const matchesCurrent = recall(claim.value, truth);

    // Closer to an old tagline than to today's description means the model learned the old positioning.
    const previous = ctx.groundTruth.previous_names_or_taglines.find((old) =>
        recall(claim.value, old) >= previous_value_match && dice(claim.value, old) > dice(claim.value, truth));
    if (previous && matchesCurrent < description_correct) return { ...base, verdict: "outdated", outdated_reason: "matches_previous_value" };

    return { ...base, verdict: lexicalVerdict(matchesCurrent, description_correct, description_partial) };
}

function diffDifferentiators(parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff {
    const truth = ctx.groundTruth.key_differentiators;
    const claim = parsed.claims.key_differentiators;
    if (!truth) return NOT_STATED(null, "lexical");
    if (!claim) return NOT_STATED(truth.join("; "), "lexical");

    const claimedText = claim.value.join(" ");
    const matched = truth.filter((item) => recall(claimedText, item) >= ctx.config.accuracy.differentiator_match).length;
    const verdict: Verdict = matched === truth.length ? "correct" : matched > 0 ? "partially_correct" : "unverified";
    return { verdict, claimed: claim.value.join("; "), truth: truth.join("; "), quote: claim.quote, method: "lexical" };
}

const DIFFERS: Record<GroundTruthField, (parsed: ParsedResponse, ctx: AccuracyContext) => FieldDiff> = {
    product_description: diffDescription,
    key_differentiators: diffDifferentiators,
    pricing_model: diffPricing,
    current_stage: diffStage,
    founding_year: diffFoundingYear,
};

export function diffResponse(parsed: ParsedResponse, ctx: AccuracyContext): { field: GroundTruthField; diff: FieldDiff }[] {
    return GROUND_TRUTH_FIELDS.map((field) => ({ field, diff: asOutdatedIfStale(DIFFERS[field](parsed, ctx), field, parsed.provider, ctx) }));
}

/** Diffs every direct and comparison response that mentions the startup. Fields the model did not state get `not_stated`. */
export function buildAccuracyDiff(responses: ParsedResponse[], ctx: AccuracyContext): AccuracyDiffEntry[] {
    const entries: AccuracyDiffEntry[] = [];
    for (const parsed of responses) {
        if (parsed.mentioned !== true || !FACT_QUERY_TYPES.includes(parsed.query_type)) continue;
        for (const { field, diff } of diffResponse(parsed, ctx)) {
            entries.push({
                model: parsed.provider,
                field,
                verdict: diff.verdict,
                claimed: diff.claimed,
                truth: diff.truth,
                query_id: parsed.query_id,
                response_id: parsed.response_id,
                ...(diff.quote ? { evidence_quote: diff.quote } : {}),
                method: diff.method,
            });
        }
    }
    return entries;
}

/** The reason an entry is outdated, recomputed so the cutoff step does not need the full diff context stored. */
export function outdatedReason(entry: AccuracyDiffEntry, parsed: ParsedResponse, ctx: AccuracyContext): FieldDiff["outdated_reason"] | undefined {
    return diffResponse(parsed, ctx).find((d) => d.field === entry.field)?.diff.outdated_reason;
}
