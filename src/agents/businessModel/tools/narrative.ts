import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
    CORE_METRICS,
    NarrativeResponseSchema,
    type AgentFlag,
    type NarrativeContext,
    type NarrativeResponse,
    type ResolvedMetrics,
} from "../../../types/businessModel";
import { invokeStructured } from "../../../services/structuredLlm";

const MAX_EXTRA_FLAGS = 3;
// Topics computed and flagged in code. The LLM never flags these, so it cannot contradict a computed value.
const CODE_OWNED_TOPICS = ["payback", "cac", "ltv", "margin", "moat", "wrapper", "provenance", "benchmark", "confidence"];

function describeMetrics(metrics: ResolvedMetrics) {
    return Object.fromEntries(CORE_METRICS.map((k) => {
        const m = metrics[k];
        return [k, {
            value: m.value,
            provenance: m.provenance,
            confidence: m.confidence,
            source: m.source,
            ...(m.notes.length ? { notes: m.notes } : {}),
        }];
    }));
}

export function buildNarrativePrompt(ctx: NarrativeContext): string {
    const { input, moat } = ctx;
    return `You are writing the business-model section of an investor diligence report.
Company: ${input.startup_name} | category: ${input.category} | stage: ${input.stage} | sector: ${input.sector}

Ground rules:
- Use ONLY the data below. Do not invent figures or company facts, and do not do your own arithmetic.
- Be neutral and calibrated: report weaknesses as plainly as strengths. No invest/pass verdict and no score.
- Say plainly when a number is derived or benchmarked rather than stated, and when it carries notes (e.g. a failed realism check).
- Where something is unclear, phrase it as a question to verify, not as a fact.

Resolved metrics (currency: ${ctx.currency}):
${JSON.stringify(describeMetrics(ctx.metrics), null, 2)}

Pricing: ${ctx.pricing ?? "not stated"}
Moat types: ${moat.types.join(", ") || "none supported"} (provenance: ${moat.provenance ?? "n/a"}, thin-wrapper risk: ${moat.thinWrapperRisk})
Moat evidence: ${JSON.stringify(moat.evidence)}

Flags already raised (do NOT repeat these topics): ${JSON.stringify(ctx.ruleFlagCategories)}
Do not raise flags about provenance, CAC, LTV, payback, gross margin or moat: those are checked in code.

Return:
- "summary": 1-3 plain-language sentences on the unit economics and how much of it is stated vs derived or benchmarked.
- "extra_flags": at most ${MAX_EXTRA_FLAGS} genuinely new risks grounded in the data above (e.g. pricing-model or channel risks), or an empty array.`;
}

export function createNarrator(model: BaseChatModel) {
    return (ctx: NarrativeContext): Promise<NarrativeResponse> =>
        invokeStructured(model, NarrativeResponseSchema, "business_model_narrative", buildNarrativePrompt(ctx));
}

/** Keeps only new LLM flags: code-owned topics and categories a rule flag already covers are dropped. */
export function toNarrative(response: NarrativeResponse, ruleFlagCategories: string[]): { summary: string; extraFlags: AgentFlag[] } {
    const covered = ruleFlagCategories.map((c) => c.toLowerCase());
    const overlaps = (category: string) => {
        const c = category.toLowerCase();
        if (CODE_OWNED_TOPICS.some((t) => c.includes(t))) return true;
        // Qualitative topics (e.g. pricing risk) are welcome unless a rule flag on the same topic exists;
        // a rule category's first word is its topic ("Pricing Missing" -> "pricing").
        return covered.some((x) => x === c || c.includes(x.split(/\s+/)[0] ?? x));
    };

    const extraFlags = response.extra_flags
        .filter((f) => f.issue.trim() && f.category.trim() && !overlaps(f.category))
        .slice(0, MAX_EXTRA_FLAGS)
        .map((f) => ({ ...f, category: f.category.trim(), issue: f.issue.trim(), recommendation: f.recommendation.trim() }));

    return { summary: response.summary.trim(), extraFlags };
}

/** Deterministic summary used when the narrative call fails, so the agent still returns one. */
export function fallbackSummary(metrics: ResolvedMetrics, moatTypes: string[], flags: AgentFlag[]): string {
    const resolved = CORE_METRICS.filter((k) => metrics[k].value !== null);
    const stated = CORE_METRICS.filter((k) => metrics[k].provenance === "extracted").length;
    const benchmarked = CORE_METRICS.filter((k) => metrics[k].provenance === "benchmarked").length;
    const high = flags.filter((f) => f.severity === "HIGH").length;
    return `${resolved.length} of 4 unit-economics metrics were resolved (${stated} stated in the deck, ${benchmarked} benchmarked). `
        + `Moat: ${moatTypes.length ? moatTypes.join(", ") : "none supported by the deck"}. `
        + `${high} high-severity flag(s) raised.`;
}
