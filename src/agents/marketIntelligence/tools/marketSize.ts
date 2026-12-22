// src\agents\marketIntelligence\tools\marketSize.ts
// The TAM / SAM / SOM builder (spec §5). Bottom-up is the primary estimate; the reconciled external range is a
// sanity check, never blended in. Every factor is a quoted count, an input value or a sourced table entry.
// SOM is never estimated here: it is the founder's claim, checked against the SAM and any sourced capture rate.
import type {
    CategoryType,
    MarketIntelInput,
    MarketSize,
    MarketTables,
    PopulationCount,
    ReconciliationResult,
    SanityResult,
    ScopeRead,
    SomCheck,
} from "../../../types/marketIntelligence";

const ANNUALIZE: [RegExp, number, string][] = [
    [/month|monthly|\bmo\b|\/mo\b/i, 12, "monthly price × 12"],
    [/quarter/i, 4, "quarterly price × 4"],
    [/week/i, 52, "weekly price × 52"],
    [/year|annual|\byr\b|\bacv\b|\barr\b/i, 1, "annual price"],
];

/** Null when the pricing model cannot be turned into an annual amount per customer (usage, one-time, take rate). */
export function annualPrice(price: number, pricingModel: string): { annual: number; assumption: string } | null {
    if (price <= 0) return null;
    const rule = ANNUALIZE.find(([pattern]) => pattern.test(pricingModel));
    return rule ? { annual: price * rule[1], assumption: `${rule[2]} (pricing model "${pricingModel}")` } : null;
}

/**
 * The population must describe the ICP itself. Among matching counts the most recent wins; on a tie the smaller
 * one, so the TAM is never inflated by the loosest count.
 */
export function choosePopulation(counts: PopulationCount[], scopes: ScopeRead[]): PopulationCount | null {
    const matching = new Set(scopes.filter((s) => s.label === "matches").map((s) => s.id));
    return counts
        .filter((c) => matching.has(c.id))
        .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.count - b.count)[0] ?? null;
}

/** Without comparable figures, broader and narrower figures are still hard limits: a TAM above a broader market is wrong. */
export function sanityCheck(
    tam: number | null,
    range: [number, number] | null,
    bounds: { lower: number | null; upper: number | null } = { lower: null, upper: null },
): { result: SanityResult; ratio: number | null } {
    if (tam === null) return { result: "no_range", ratio: null };
    if (range === null) {
        if (bounds.upper !== null && tam > bounds.upper) return { result: "above", ratio: tam / bounds.upper };
        if (bounds.lower !== null && tam < bounds.lower) return { result: "below", ratio: bounds.lower / tam };
        return { result: "no_range", ratio: null };
    }
    if (tam > range[1]) return { result: "above", ratio: tam / range[1] };
    if (tam < range[0]) return { result: "below", ratio: range[0] / tam };
    return { result: "inside", ratio: null };
}

export interface MarketSizeResult {
    size: MarketSize;
    assumptions: string[];
    limitations: string[];
    staleNorm: boolean;
}

export function buildMarketSize(
    input: MarketIntelInput,
    categoryType: CategoryType,
    population: PopulationCount | null,
    reconciliation: ReconciliationResult,
    tables: MarketTables,
): MarketSizeResult {
    const assumptions: string[] = [];
    const limitations: string[] = [];
    const price = annualPrice(input.unit_economics.target_price_point, input.unit_economics.pricing_model);
    const empty: MarketSize = {
        tam: null, sam: null, som: null, currency: "USD", population, annual_price: price?.annual ?? null,
        constraints_applied: [], som_check: null, sanity_check: "no_range", sanity_ratio: null,
    };

    if (!price) {
        limitations.push(`No bottom-up market size: the price point (${input.unit_economics.target_price_point}) and pricing model ("${input.unit_economics.pricing_model}") do not give an annual price per customer.`);
    }
    if (!population) limitations.push("No bottom-up market size: no quoted count of the ICP population in the target geography was found.");
    if (!price || !population) {
        const claim = checkClaimedSom(input, categoryType, { tam: null, sam: null, currency: "USD" }, tables);
        return {
            size: { ...empty, som: claim.som, som_check: claim.check },
            assumptions: [...assumptions, ...claim.assumptions],
            limitations: [...limitations, ...claim.limitations],
            staleNorm: false,
        };
    }

    const tamLocal = population.count * price.annual;
    const tamUsd = tables.toUsd(tamLocal, input.unit_economics.currency);
    const currency = tamUsd === null ? input.unit_economics.currency : "USD";
    const tam = tamUsd ?? tamLocal;
    if (tamUsd === null) limitations.push(`${input.unit_economics.currency} is not in the FX table, so the TAM is in ${currency} and is not compared with the external range.`);
    assumptions.push(`TAM = ${population.count.toLocaleString("en-US")} (${population.description}, ${population.url}) × ${price.annual.toLocaleString("en-US")} ${input.unit_economics.currency} per year (${price.assumption}).`);
    if (/seat|agent|user|licen[cs]e/i.test(input.unit_economics.pricing_model)) {
        // The population counts customers, not seats, so this is one seat per customer: a floor, not the full spend.
        limitations.push(`The price is per ${/agent/i.test(input.unit_economics.pricing_model) ? "agent" : "seat"}, and the TAM assumes one per customer; it is a lower estimate.`);
    }

    // SAM: only constraints the founder provided; an unsourced share would be an invented number.
    let sam = tam;
    for (const c of input.sam_constraints) {
        sam *= c.share;
        assumptions.push(`SAM constraint: ${c.description} keeps ${(c.share * 100).toFixed(0)}%${c.source_url ? ` (${c.source_url})` : " (founder input)"}.`);
    }
    if (input.sam_constraints.length === 0) limitations.push("No SAM constraints were provided, so SAM equals TAM.");

    const claim = checkClaimedSom(input, categoryType, { tam, sam, currency }, tables);
    assumptions.push(...claim.assumptions);
    limitations.push(...claim.limitations);

    const sanity = currency === "USD" ? sanityCheck(tam, reconciliation.external_range, reconciliation.bounds) : { result: "no_range" as const, ratio: null };
    return {
        size: { ...empty, tam, sam, som: claim.som, currency, constraints_applied: input.sam_constraints, som_check: claim.check, sanity_check: sanity.result, sanity_ratio: sanity.ratio },
        assumptions,
        limitations,
        staleNorm: claim.staleNorm,
    };
}

export interface ClaimedSomResult {
    /** The claim in the market's currency, or null when there is no claim or it cannot be converted. */
    som: number | null;
    check: SomCheck | null;
    assumptions: string[];
    limitations: string[];
    staleNorm: boolean;
}

/**
 * Checks the founder's SOM. A claim larger than the SAM is impossible by definition; below that, it is compared
 * with the stage-norms capture rate only when one is sourced for the same horizon, since scaling a rate to
 * another horizon would be an invented number.
 */
export function checkClaimedSom(
    input: MarketIntelInput,
    categoryType: CategoryType,
    market: { tam: number | null; sam: number | null; currency: string },
    tables: MarketTables,
): ClaimedSomResult {
    const claim = input.claimed_som;
    if (!claim) {
        return {
            som: null, check: null, assumptions: [], staleNorm: false,
            limitations: ["No SOM: the founder did not state one. This agent does not estimate SOM, because the share a startup will capture is a forecast, not a sourced fact."],
        };
    }
    const claimCurrency = claim.currency.toUpperCase();
    const som = claimCurrency === market.currency.toUpperCase()
        ? claim.value
        : market.currency === "USD" ? tables.toUsd(claim.value, claimCurrency) : null;
    const assumptions = [`SOM is the founder's claim (${claim.source}): ${claim.value.toLocaleString("en-US")} ${claimCurrency} within ${claim.horizon_years} years. It is checked here, not estimated.`];
    const limitations: string[] = [];
    const base: SomCheck = {
        claimed_value: claim.value, claimed_currency: claimCurrency, horizon_years: claim.horizon_years, source: claim.source,
        share_of_sam: null, share_of_tam: null, benchmark: null, verdict: "not_comparable",
    };

    if (som === null) {
        limitations.push(`The claimed SOM is in ${claimCurrency}, which is not in the FX table, so it was not compared with the SAM.`);
        return { som: null, check: base, assumptions, limitations, staleNorm: false };
    }
    if (market.sam === null || market.tam === null || market.sam <= 0) {
        limitations.push("The claimed SOM could not be checked, because no bottom-up SAM was built.");
        return { som, check: base, assumptions, limitations, staleNorm: false };
    }

    const check: SomCheck = { ...base, share_of_sam: som / market.sam, share_of_tam: som / market.tam };
    if (som > market.sam) return { som, check: { ...check, verdict: "exceeds_sam" }, assumptions, limitations, staleNorm: false };

    const norm = tables.norm(input.stage, categoryType);
    if (!norm) {
        limitations.push(`No sourced capture-rate benchmark for ${input.stage} / ${categoryType}, so the claimed SOM is reported only as a share of SAM and TAM.`);
        return { som, check: { ...check, verdict: "no_benchmark" }, assumptions, limitations, staleNorm: false };
    }
    if (norm.entry.horizon_years !== claim.horizon_years) {
        limitations.push(`The stage-norms capture rate covers ${norm.entry.horizon_years} years and the claimed SOM covers ${claim.horizon_years}, so they were not compared.`);
        return { som, check: { ...check, verdict: "no_benchmark" }, assumptions, limitations, staleNorm: false };
    }
    const benchmark = { capture_rate: norm.entry.capture_rate, horizon_years: norm.entry.horizon_years, source: `${norm.entry.source} (as of ${norm.entry.as_of})` };
    const verdict = check.share_of_sam! <= norm.entry.capture_rate ? "within_benchmark" : "above_benchmark";
    return { som, check: { ...check, benchmark, verdict }, assumptions, limitations, staleNorm: norm.stale };
}
