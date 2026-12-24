// src\agents\marketIntelligence\tools\reconcile.ts
// The reconciliation engine (spec §6): year normalization, scope alignment and variance, always in that order,
// on figures that already passed the metadata check. It never averages figures: the output is a bounded range
// plus a variance verdict, and a wide spread is reported as the finding.
import type {
    MarketFigure,
    MarketIntelInput,
    MarketTables,
    NormalizedFigure,
    ReconciliationResult,
    ScopeRead,
    VarianceFlag,
} from "../../../types/marketIntelligence";
import type { MarketIntelConfig } from "../config";

const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** Growth rate to bring a figure to the current year: its own source first, then the table, then other sources. */
function growthRate(figure: MarketFigure, all: MarketFigure[], input: MarketIntelInput, tables: MarketTables): { rate: number; source: NormalizedFigure["cagr_source"] } | null {
    if (figure.stated_cagr !== null) return { rate: figure.stated_cagr, source: "same_source" };
    const table = tables.cagr(input.category);
    if (table) return { rate: table.entry.cagr, source: "cagr_table" };
    // Rates from at least two other publishers, so one outlier report cannot set the rate for everyone.
    const others = new Map<string, number>();
    for (const f of all) if (f.publisher !== figure.publisher && f.stated_cagr !== null && !others.has(f.publisher)) others.set(f.publisher, f.stated_cagr);
    return others.size >= 2 ? { rate: median([...others.values()]), source: "median_of_sources" } : null;
}

export function normalizeFigure(
    figure: MarketFigure,
    all: MarketFigure[],
    scope: ScopeRead | undefined,
    input: MarketIntelInput,
    tables: MarketTables,
    currentYear: number,
    config: MarketIntelConfig,
): NormalizedFigure {
    const base = {
        figure_id: figure.id,
        original_value: figure.value,
        publisher: figure.publisher,
        url: figure.url,
        quote: figure.quote,
        scope: scope?.label ?? ("different" as const),
        scope_reason: scope?.reason ?? "Scope was not assessed.",
    };
    const excluded = (reason: string, extra: Partial<NormalizedFigure> = {}): NormalizedFigure => ({
        ...base, value_usd: 0, normalized_value: null, cagr_used: null, cagr_source: null, role: "excluded", excluded_reason: reason, ...extra,
    });

    const valueUsd = tables.toUsd(figure.value, figure.currency);
    if (valueUsd === null) return excluded(`${figure.currency} is not in the FX table, so it cannot be compared.`);
    if (!scope) return excluded("Scope was not assessed.", { value_usd: valueUsd });

    // Step 2: year normalization.
    const years = currentYear - figure.market_year;
    let normalized = valueUsd;
    let cagr: ReturnType<typeof growthRate> = { rate: 0, source: "not_needed" };
    if (years !== 0) {
        if (Math.abs(years) > config.reconciliation.max_normalize_years) {
            return excluded(`Market year ${figure.market_year} is too far from ${currentYear} to normalize.`, { value_usd: valueUsd });
        }
        cagr = growthRate(figure, all, input, tables);
        if (!cagr) return excluded("No growth rate to bring it to the current year (not normalized).", { value_usd: valueUsd });
        // Forecasts (market_year in the future) are brought back by the same rate.
        normalized = valueUsd * (1 + cagr.rate) ** years;
    }

    // Step 3: scope alignment. A broader definition can only bound the market from above, a narrower one from below.
    const role = { matches: "comparable", broader: "upper_bound", narrower: "lower_bound", different: "excluded" } as const;
    return {
        ...base,
        value_usd: valueUsd,
        normalized_value: normalized,
        cagr_used: cagr.source === "not_needed" ? null : cagr.rate,
        cagr_source: cagr.source,
        role: role[scope.label],
        excluded_reason: scope.label === "different" ? "Defines a different market." : null,
    };
}

export function varianceFlag(ratio: number | null, config: MarketIntelConfig): VarianceFlag {
    if (ratio === null) return "insufficient_data";
    if (ratio <= config.reconciliation.low_ratio) return "low";
    if (ratio <= config.reconciliation.moderate_ratio) return "moderate";
    return "high";
}

export function reconcile(
    figures: MarketFigure[],
    scopes: ScopeRead[],
    input: MarketIntelInput,
    tables: MarketTables,
    currentYear: number,
    retryRound: number,
    config: MarketIntelConfig,
): ReconciliationResult {
    const byId = new Map(scopes.map((s) => [s.id, s]));
    const normalized = figures.map((f) => normalizeFigure(f, figures, byId.get(f.id), input, tables, currentYear, config));

    // Independence: one comparable figure per publisher, the most recently published.
    const figureById = new Map(figures.map((f) => [f.id, f]));
    const bestPerPublisher = new Map<string, NormalizedFigure>();
    for (const n of normalized.filter((x) => x.role === "comparable")) {
        const current = bestPerPublisher.get(n.publisher);
        if (!current || figureById.get(n.figure_id)!.publish_year > figureById.get(current.figure_id)!.publish_year) bestPerPublisher.set(n.publisher, n);
    }
    for (const n of normalized) {
        if (n.role === "comparable" && bestPerPublisher.get(n.publisher) !== n) {
            n.role = "excluded";
            n.excluded_reason = "Same publisher as a more recent figure; counted once.";
        }
    }

    // Step 4: variance on the comparable figures only.
    const comparable = [...bestPerPublisher.values()].map((n) => n.normalized_value!);
    const external_range: [number, number] | null = comparable.length > 0 ? [Math.min(...comparable), Math.max(...comparable)] : null;
    const spread_ratio = comparable.length >= config.reconciliation.min_independent_figures && external_range
        ? external_range[1] / external_range[0]
        : null;
    const variance_flag = varianceFlag(spread_ratio, config);

    const lowers = normalized.filter((n) => n.role === "lower_bound").map((n) => n.normalized_value!);
    const uppers = normalized.filter((n) => n.role === "upper_bound").map((n) => n.normalized_value!);

    const thin = comparable.length < config.reconciliation.min_independent_figures;
    const retryable = (variance_flag === "high" || thin) && retryRound < config.reconciliation.max_retry_rounds;
    const assessed = normalized.filter((n) => byId.has(n.figure_id));

    return {
        figures: normalized,
        comparable_publishers: comparable.length,
        external_range,
        bounds: { lower: lowers.length ? Math.max(...lowers) : null, upper: uppers.length ? Math.min(...uppers) : null },
        variance_flag,
        spread_ratio,
        needs_retry: retryable,
        retry_reason: retryable ? (thin ? `only ${comparable.length} independent comparable figure(s)` : `spread of ${spread_ratio!.toFixed(1)}x`) : null,
        // Figures were found, but none is about this product category: reports define the market differently (spec §9).
        category_drift: assessed.length > 0 && !assessed.some((n) => byId.get(n.figure_id)!.same_category),
    };
}
