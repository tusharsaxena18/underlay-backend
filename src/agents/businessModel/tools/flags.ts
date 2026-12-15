import type {
    AgentFlag,
    CoreMetric,
    MappedFields,
    MoatResult,
    ResolvedInputs,
    ResolvedMetrics,
} from "../../../types/businessModel";
import { CORE_METRICS } from "../../../types/businessModel";
import { round } from "./confidence";

const LABELS: Record<CoreMetric, string> = {
    cac: "CAC",
    ltv: "LTV",
    payback_period_months: "Payback period",
    gross_margin_pct: "Gross margin",
};

const SEVERITY_ORDER: Record<AgentFlag["severity"], number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

/** A value that fails a realism check is not trustworthy even when the deck states it. */
export const REALISM_CONFIDENCE_CAP = 0.4;

export function formatFlag(flag: AgentFlag): string {
    return `[${flag.severity}] ${flag.category}: ${flag.issue} Recommendation: ${flag.recommendation}`;
}

export function sortFlags(flags: AgentFlag[]): AgentFlag[] {
    return [...flags].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/**
 * Sanity checks on resolved values. Failing metrics have their confidence capped here,
 * before the rollup, so the agent-level confidence reflects the problem.
 */
export function applyRealismChecks(metrics: ResolvedMetrics): { metrics: ResolvedMetrics; flags: AgentFlag[] } {
    const next: ResolvedMetrics = {
        cac: { ...metrics.cac, notes: [...metrics.cac.notes] },
        ltv: { ...metrics.ltv, notes: [...metrics.ltv.notes] },
        payback_period_months: { ...metrics.payback_period_months, notes: [...metrics.payback_period_months.notes] },
        gross_margin_pct: { ...metrics.gross_margin_pct, notes: [...metrics.gross_margin_pct.notes] },
    };
    const flags: AgentFlag[] = [];
    const cap = (key: CoreMetric, note: string) => {
        next[key].confidence = Math.min(next[key].confidence, REALISM_CONFIDENCE_CAP);
        next[key].notes.push(note);
    };

    const gm = next.gross_margin_pct.value;
    if (gm !== null && (gm > 100 || gm < -100)) {
        cap("gross_margin_pct", "Value is outside the possible range for a gross margin.");
        flags.push({
            severity: "HIGH",
            category: "Gross Margin Realism",
            issue: `Gross margin of ${gm}% is outside the possible range, which points to a unit or extraction error.`,
            recommendation: "Confirm revenue and COGS figures with the founders.",
        });
    }

    const payback = next.payback_period_months.value;
    if (payback !== null && payback < 1) {
        cap("payback_period_months", "Value failed a realism check (under one month).");
        flags.push({
            severity: "HIGH",
            category: "Payback Realism",
            issue: `Payback of ${payback} months (about ${Math.round(payback * 30)} days) is implausibly short and may be a per-transaction ratio rather than a time to recover CAC.`,
            recommendation: "Recompute payback from monthly gross contribution per customer and ask for cohort evidence.",
        });
    }

    const cac = next.cac.value;
    const ltv = next.ltv.value;
    if (cac !== null && ltv !== null && cac > 0) {
        const ratio = round(ltv / cac, 1);
        if (ratio < 1) {
            flags.push({
                severity: "HIGH",
                category: "LTV:CAC",
                issue: `LTV:CAC is ${ratio}x: on these figures each customer costs more to acquire than they return.`,
                recommendation: "Ask how acquisition cost or retention will change before scaling spend.",
            });
        } else if (ratio < 3) {
            flags.push({
                severity: "MEDIUM",
                category: "LTV:CAC",
                issue: `LTV:CAC is ${ratio}x, below the commonly cited 3x threshold for efficient growth.`,
                recommendation: "Ask for the path to a higher ratio (pricing, retention or cheaper channels).",
            });
        }
    }

    return { metrics: next, flags };
}

export interface RuleFlagContext {
    metrics: ResolvedMetrics;
    inputs: ResolvedInputs;
    mapped: MappedFields;
    moat: MoatResult;
    moatFailed: boolean;
    visionFailed: boolean;
    /** True when the benchmark dataset is missing or invalid (details go to the trace, not the output). */
    benchmarksUnavailable: boolean;
}

/** Deterministic flags. Provenance flags come first: they are the point of this agent. */
export function buildRuleFlags(ctx: RuleFlagContext): AgentFlag[] {
    const flags: AgentFlag[] = [];

    for (const key of CORE_METRICS) {
        const m = ctx.metrics[key];
        const label = LABELS[key];
        const notes = m.notes.length ? ` ${m.notes.join(" ")}` : "";

        if (m.provenance === "benchmarked") {
            flags.push({
                severity: "HIGH",
                category: `${label} Provenance`,
                issue: `${label} is benchmarked, not stated: the deck has no usable figure, so the value comes from ${m.source}. It does not describe this startup.${notes}`,
                recommendation: "Get the real figure from the founders before any scenario modelling.",
            });
        } else if (m.provenance === "inferred") {
            flags.push({
                severity: "MEDIUM",
                category: `${label} Provenance`,
                issue: `${label} is derived, not stated (${m.source}).${notes}`,
                recommendation: "Review the derivation steps and confirm the inputs with the founders.",
            });
        } else if (m.provenance === null) {
            flags.push({
                severity: "MEDIUM",
                category: `${label} Missing`,
                issue: `${label} is not stated, cannot be derived from other figures in the deck, and no benchmark exists for this sector and stage.`,
                recommendation: "Request this metric from the founders.",
            });
        } else if (m.method === "chart") {
            const range = m.range ? ` (estimated range ${m.range.low} to ${m.range.high})` : "";
            flags.push({
                severity: "LOW",
                category: `${label} Chart Read`,
                issue: `${label} was read off a chart (${m.source}), so it is approximate${range}.`,
                recommendation: "Confirm the exact figure with the founders.",
            });
        }
    }

    if (!ctx.mapped.pricing.value) {
        flags.push({
            severity: "MEDIUM",
            category: "Pricing Missing",
            issue: "The deck does not describe how the product is priced.",
            recommendation: "Request the pricing model and price points.",
        });
    }

    // Headline margin vs the deck's own P&L: a gap usually means one of them is aspirational.
    const statedGm = ctx.metrics.gross_margin_pct.provenance === "extracted" ? ctx.metrics.gross_margin_pct.value : null;
    const revenue = ctx.inputs.annual_revenue?.value;
    const grossProfit = ctx.inputs.annual_gross_profit?.value
        ?? (revenue !== undefined && ctx.inputs.annual_cogs ? revenue - ctx.inputs.annual_cogs.value : undefined);
    if (statedGm !== null && revenue !== undefined && revenue > 0 && grossProfit !== undefined) {
        const plGm = round((grossProfit / revenue) * 100);
        if (Math.abs(statedGm - plGm) >= 5) {
            flags.push({
                severity: "MEDIUM",
                category: "Margin Discrepancy",
                issue: `Stated gross margin is ${statedGm}%, but the deck's own annual figures give ${plGm}%.`,
                recommendation: "Reconcile the headline margin with the P&L and explain the difference.",
            });
        }
    }

    const hasMoney = (["cac", "ltv"] as const).some((k) => ctx.metrics[k].provenance === "extracted");
    if (hasMoney && /^unknown$/i.test(ctx.mapped.currency)) {
        flags.push({
            severity: "LOW",
            category: "Currency Unknown",
            issue: "Monetary values were found but the deck does not make the currency clear.",
            recommendation: "Confirm the currency before comparing figures with other startups.",
        });
    }

    if (ctx.moatFailed) {
        flags.push({
            severity: "LOW",
            category: "Moat Not Assessed",
            issue: "The moat classification step failed, so defensibility was not assessed.",
            recommendation: "Re-run the analysis.",
        });
    } else if (ctx.moat.types.length === 0) {
        flags.push({
            severity: "MEDIUM",
            category: "Moat Missing",
            issue: "The deck does not support any defensibility type from the fixed taxonomy.",
            recommendation: "Ask what stops a well-funded competitor from replicating the product.",
        });
    } else if (ctx.moat.provenance === "inferred") {
        flags.push({
            severity: "LOW",
            category: "Moat Inferred",
            issue: `Defensibility (${ctx.moat.types.join(", ")}) was inferred from the product description; the deck does not claim it.`,
            recommendation: "Ask the founders to state and evidence their moat.",
        });
    }
    if (!ctx.moatFailed && ctx.moat.thinWrapperRisk === "high") {
        flags.push({
            severity: "HIGH",
            category: "Thin-Wrapper Risk",
            issue: "The product looks replicable with a general-purpose LLM and a prompt or agent workflow.",
            recommendation: "Ask which proprietary data, integrations or switching costs a competitor could not copy quickly.",
        });
    }

    if (ctx.visionFailed) {
        flags.push({
            severity: "MEDIUM",
            category: "Vision Pass Failed",
            issue: "The chart and table extraction pass failed or was skipped (e.g. the PDF is too large to send inline), so figures shown only in graphs or tables may be missing.",
            recommendation: "Re-run the analysis or supply the figures directly.",
        });
    }

    const anyUnresolved = CORE_METRICS.some((k) => ctx.metrics[k].provenance === null);
    if (ctx.benchmarksUnavailable && anyUnresolved) {
        flags.push({
            severity: "LOW",
            category: "Benchmarks Unavailable",
            issue: "No benchmark dataset is configured, so metrics the deck does not support were left unresolved.",
            recommendation: "Provide a sourced sector/stage benchmark dataset to enable the fallback.",
        });
    }

    return flags;
}
