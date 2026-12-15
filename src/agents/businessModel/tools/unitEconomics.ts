import type {
    BenchmarkHit,
    CoreMetric,
    DerivationStep,
    FieldCandidate,
    MappedFields,
    Provenance,
    Quantity,
    ResolvedInputs,
    ResolvedMetric,
    ResolvedMetrics,
    TraceEvent,
} from "../../../types/businessModel";
import { FIELD_NAMES } from "../../../types/businessModel";
import type { BenchmarkProvider } from "./benchmarks";
import { round, scoreConfidence } from "./confidence";
import { traceEvent } from "./trace";

export interface Derivation {
    value: number;
    steps: DerivationStep[];
    inputs: Quantity[];
    inputNames: string[];
    notes: string[];
}

export function candidateToQuantity(c: FieldCandidate): Quantity {
    return {
        value: c.value,
        provenance: "extracted",
        confidence: scoreConfidence("extracted", c.readFrom),
        source: c.page !== null ? `Slide ${c.page}` : "deck (slide not identified)",
        method: c.readFrom,
        range: c.range,
    };
}

function metricToQuantity(m: ResolvedMetric): Quantity | null {
    if (m.value === null || m.provenance === null) return null;
    return {
        value: m.value,
        provenance: m.provenance,
        confidence: m.confidence,
        source: m.source,
        method: m.method ?? "derived",
        range: m.range,
    };
}

// ==================== Derivations ====================
// Each returns null when its inputs are not all available, so the resolver can fall through.

export function deriveGrossMargin(i: ResolvedInputs): Derivation | null {
    const price = i.price_per_unit;
    const cogs = i.cogs_per_unit;
    if (price && cogs && price.value > 0) {
        const gm = round(((price.value - cogs.value) / price.value) * 100);
        return {
            value: gm,
            inputs: [price, cogs],
            inputNames: ["price_per_unit", "cogs_per_unit"],
            notes: [],
            steps: [{
                step: 1,
                description: "Gross margin from unit price and unit COGS",
                formula: "(price_per_unit - cogs_per_unit) / price_per_unit x 100",
                inputs: { price_per_unit: price.value, cogs_per_unit: cogs.value },
                result: gm,
            }],
        };
    }

    const revenue = i.annual_revenue;
    const grossProfitQ = i.annual_gross_profit;
    const cogsTotal = i.annual_cogs;
    const second = grossProfitQ ?? cogsTotal;
    if (revenue && revenue.value > 0 && second) {
        const grossProfit = grossProfitQ ? grossProfitQ.value : revenue.value - second.value;
        const gm = round((grossProfit / revenue.value) * 100);
        return {
            value: gm,
            inputs: [revenue, second],
            inputNames: ["annual_revenue", grossProfitQ ? "annual_gross_profit" : "annual_cogs"],
            notes: [],
            steps: [{
                step: 1,
                description: "Gross margin from annual P&L figures",
                formula: grossProfitQ ? "annual_gross_profit / annual_revenue x 100" : "(annual_revenue - annual_cogs) / annual_revenue x 100",
                inputs: { annual_revenue: revenue.value, gross_profit: grossProfit },
                result: gm,
            }],
        };
    }
    return null;
}

export function deriveCac(i: ResolvedInputs): Derivation | null {
    const spend = i.marketing_spend;
    const customers = i.new_customers;
    if (!spend || !customers || customers.value <= 0) return null;

    const cac = round(spend.value / customers.value);
    return {
        value: cac,
        inputs: [spend, customers],
        inputNames: ["marketing_spend", "new_customers"],
        notes: ["Assumes the stated marketing spend and new-customer count cover the same period."],
        steps: [{
            step: 1,
            description: "CAC from acquisition spend and new customers",
            formula: "marketing_spend / new_customers",
            inputs: { marketing_spend: spend.value, new_customers: customers.value },
            result: cac,
        }],
    };
}

export function deriveLtv(i: ResolvedInputs, grossMargin: Quantity | null): Derivation | null {
    const arpu = i.arpu_monthly;
    if (!arpu) return null;

    const steps: DerivationStep[] = [];
    const inputs: Quantity[] = [arpu];
    const inputNames = ["arpu_monthly"];
    const notes: string[] = [];

    let lifetime: number | null = null;
    if (i.customer_lifetime_months) {
        lifetime = i.customer_lifetime_months.value;
        inputs.push(i.customer_lifetime_months);
        inputNames.push("customer_lifetime_months");
    } else if (i.monthly_churn_pct && i.monthly_churn_pct.value > 0) {
        lifetime = round(100 / i.monthly_churn_pct.value);
        inputs.push(i.monthly_churn_pct);
        inputNames.push("monthly_churn_pct");
        steps.push({
            step: 1,
            description: "Average customer lifetime from monthly churn",
            formula: "100 / monthly_churn_pct",
            inputs: { monthly_churn_pct: i.monthly_churn_pct.value },
            result: lifetime,
        });
    }
    if (lifetime === null || lifetime <= 0) return null;

    let ltv = arpu.value * lifetime;
    let formula = "arpu_monthly x lifetime_months";
    const stepInputs: Record<string, number> = { arpu_monthly: arpu.value, lifetime_months: lifetime };
    if (grossMargin) {
        ltv *= grossMargin.value / 100;
        formula += " x gross_margin_pct / 100";
        stepInputs.gross_margin_pct = grossMargin.value;
        inputs.push(grossMargin);
        inputNames.push("gross_margin_pct");
    } else {
        notes.push("LTV is revenue-based, not margin-adjusted, because gross margin is unavailable; it overstates value.");
    }
    ltv = round(ltv);

    steps.push({ step: steps.length + 1, description: "Customer lifetime value", formula, inputs: stepInputs, result: ltv });
    return { value: ltv, steps, inputs, inputNames, notes };
}

export function derivePayback(i: ResolvedInputs, cac: Quantity | null, grossMargin: Quantity | null): Derivation | null {
    const arpu = i.arpu_monthly;
    if (!cac || !arpu || !grossMargin) return null;

    const monthlyContribution = round(arpu.value * (grossMargin.value / 100));
    if (monthlyContribution <= 0) return null;

    const months = round(cac.value / monthlyContribution);
    return {
        value: months,
        inputs: [cac, arpu, grossMargin],
        inputNames: ["cac", "arpu_monthly", "gross_margin_pct"],
        notes: [],
        steps: [
            {
                step: 1,
                description: "Monthly gross contribution per customer",
                formula: "arpu_monthly x gross_margin_pct / 100",
                inputs: { arpu_monthly: arpu.value, gross_margin_pct: grossMargin.value },
                result: monthlyContribution,
            },
            {
                step: 2,
                description: "Months to recover CAC",
                formula: "cac / monthly_contribution",
                inputs: { cac: cac.value, monthly_contribution: monthlyContribution },
                result: months,
            },
        ],
    };
}

// ==================== Per-field decision tree ====================

const UNRESOLVED: ResolvedMetric = {
    value: null,
    provenance: null,
    confidence: 0,
    source: "not found",
    method: null,
    range: null,
    derivation: [],
    notes: [],
};

/**
 * Resolves one metric: extracted -> derivable from adjacent fields -> sector/stage benchmark -> unresolved.
 * Run per field so one field can be extracted while another is benchmarked.
 */
export function resolveMetric(
    metric: CoreMetric,
    extracted: Quantity | undefined,
    derive: () => Derivation | null,
    lookupBenchmark: () => BenchmarkHit | null,
): { resolved: ResolvedMetric; event: TraceEvent } {
    if (extracted) {
        return {
            resolved: {
                value: extracted.value,
                provenance: "extracted",
                confidence: extracted.confidence,
                source: extracted.source,
                method: extracted.method,
                range: extracted.range,
                derivation: [],
                notes: extracted.method === "chart" ? ["Read off a chart; treat as approximate."] : [],
            },
            event: traceEvent("unit-economics", `${metric}: EXTRACTED`, {
                value: extracted.value,
                source: extracted.source,
                method: extracted.method,
            }),
        };
    }

    const derived = derive();
    if (derived) {
        // A value built on a benchmark is still a benchmark number, not a fact about this startup.
        const provenance: Provenance = derived.inputs.some((q) => q.provenance === "benchmarked") ? "benchmarked" : "inferred";
        // A derived value can never be more confident than its weakest input.
        const confidence = round(Math.min(scoreConfidence(provenance, "derived"), ...derived.inputs.map((q) => q.confidence)));
        const chartInputs = derived.inputs.filter((q) => q.method === "chart").map((q) => q.source);
        const notes = chartInputs.length
            ? [...derived.notes, `Uses chart-read input(s) (${chartInputs.join(", ")}), so the result is approximate.`]
            : derived.notes;

        return {
            resolved: {
                value: derived.value,
                provenance,
                confidence,
                source: `derived from ${derived.inputNames.join(", ")}`,
                method: "derived",
                range: null,
                derivation: derived.steps,
                notes,
            },
            event: traceEvent("unit-economics", `${metric}: ${provenance.toUpperCase()} (derived)`, {
                value: derived.value,
                inputs: derived.inputNames,
                steps: derived.steps,
            }),
        };
    }

    const hit = lookupBenchmark();
    if (hit) {
        return {
            resolved: {
                value: hit.value,
                provenance: "benchmarked",
                confidence: scoreConfidence("benchmarked", "benchmark"),
                source: `benchmark: ${hit.label}`,
                method: "benchmark",
                range: hit.range,
                derivation: [],
                notes: hit.stale ? ["Benchmark entry is past its refresh window and may be out of date."] : [],
            },
            event: traceEvent("unit-economics", `${metric}: BENCHMARKED`, { value: hit.value, benchmark_set: hit.label, stale: hit.stale }),
        };
    }

    return {
        resolved: { ...UNRESOLVED, derivation: [], notes: [] },
        event: traceEvent("unit-economics", `${metric}: UNRESOLVED (not stated, not derivable, no benchmark)`),
    };
}

export function resolveUnitEconomics(
    mapped: MappedFields,
    context: { sector: string; stage: string },
    benchmarks: BenchmarkProvider,
): { metrics: ResolvedMetrics; inputs: ResolvedInputs; events: TraceEvent[] } {
    const inputs: ResolvedInputs = {};
    for (const name of FIELD_NAMES) {
        const candidate = mapped.fields[name];
        if (candidate) inputs[name] = candidateToQuantity(candidate);
    }

    const events: TraceEvent[] = [];
    const resolve = (metric: CoreMetric, derive: () => Derivation | null): ResolvedMetric => {
        const { resolved, event } = resolveMetric(
            metric,
            inputs[metric],
            derive,
            () => benchmarks.lookup(context.sector, context.stage, metric, mapped.currency),
        );
        events.push(event);
        return resolved;
    };

    // Dependency order: LTV and payback can use gross margin; payback also uses CAC.
    const grossMargin = resolve("gross_margin_pct", () => deriveGrossMargin(inputs));
    const grossMarginQ = metricToQuantity(grossMargin);
    const cac = resolve("cac", () => deriveCac(inputs));
    const cacQ = metricToQuantity(cac);
    const ltv = resolve("ltv", () => deriveLtv(inputs, grossMarginQ));
    const payback = resolve("payback_period_months", () => derivePayback(inputs, cacQ, grossMarginQ));

    return {
        metrics: { cac, ltv, payback_period_months: payback, gross_margin_pct: grossMargin },
        inputs,
        events,
    };
}
