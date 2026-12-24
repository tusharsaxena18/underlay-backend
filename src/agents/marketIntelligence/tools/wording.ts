// src\agents\marketIntelligence\tools\wording.ts
// Fixed phrasings for flags, so investor-facing text stays neutral and the same on every run.

export function formatUsd(value: number): string {
    if (value >= 1e12) return `$${(value / 1e12).toFixed(1)}T`;
    if (value >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
    if (value >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e3) return `$${(value / 1e3).toFixed(0)}K`;
    return `$${value.toFixed(0)}`;
}

export const highVarianceFlag = (low: number, high: number, ratio: number): string =>
    `Market-size figures disagree by ${ratio.toFixed(1)}x (${formatUsd(low)} to ${formatUsd(high)}) even after year and scope normalization. The category is contested or too new for stable sizing; the figures were not averaged.`;

export const thinDataFlag = (count: number): string =>
    `${count === 0 ? "No" : `Only ${count}`} independently published market-size ${count === 1 ? "figure" : "figures"} with a stated methodology matched this market, so there is no reliable external range.`;

export const categoryDriftFlag = (category: string): string =>
    `No market report found defines the market as "${category}". The figures found cover broader or different categories (category definition drift), so they are bounds at best.`;

export const sanityFlag = (direction: "above" | "below", ratio: number): string =>
    `The bottom-up TAM is ${ratio.toFixed(1)}x ${direction} the reconciled external range. Check the population count and the price point.`;

const pct = (share: number): string => `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}%`;

export const somExceedsSamFlag = (som: number, sam: number, years: number): string =>
    `The founder's SOM (${formatUsd(som)} within ${years} years) is larger than the bottom-up SAM (${formatUsd(sam)}): it claims more than the reachable market.`;

export const somAboveBenchmarkFlag = (shareOfSam: number, rate: number, years: number, source: string): string =>
    `The founder's SOM is ${pct(shareOfSam)} of SAM within ${years} years, above the ${pct(rate)} capture rate in the stage-norms table (${source}).`;

export const DEFAULT_AXES_FLAG = "No positioning template fits this category, so the horizontal SaaS axes (price tier, feature breadth) were used.";

export const staleTableFlag = (table: string, asOf: string): string =>
    `The ${table} entry used is older than a year (as of ${asOf}).`;
