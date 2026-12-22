// src\agents\marketIntelligence\tools\funding.ts
// Funding announcements read from news. Every deal must quote its source, name its company and carry a date the
// source shows; the amount is optional because many announcements do not state one.
import { normalizeText } from "../../founderDna/tools/matching";
import { quoteInSource, sourceAt } from "../../../services/search/sourceText";
import type { FundingDeal, FundingRead, MarketTables, SourceText } from "../../../types/marketIntelligence";
import { amountInText, currencyCode, scaleInText, scaled } from "./figures";

const yearMonthOf = (date: string | null): { year: number; month: number | null } | null => {
    const match = date ? /\b((?:19|20)\d{2})(?:-(\d{2}))?/.exec(date) : null;
    return match ? { year: Number(match[1]), month: match[2] ? Number(match[2]) : null } : null;
};

export function checkFundingReads(reads: FundingRead[], sources: SourceText[], tables: MarketTables): { deals: FundingDeal[]; rejected: number } {
    const deals: FundingDeal[] = [];
    let rejected = 0;
    for (const read of reads) {
        const source = sourceAt(sources, read.source_index);
        const company = read.company.trim();
        const ok = source && company && quoteInSource(read.quote, source) && normalizeText(read.quote).includes(normalizeText(company));
        if (!ok) {
            rejected++;
            continue;
        }
        // The publish date is the most reliable deal date; a year the model read must appear in the source.
        const published = yearMonthOf(source.published_at);
        const body = `${source.title} ${source.text}`;
        const date = published ?? (read.year !== null && body.includes(String(read.year)) ? { year: read.year, month: read.month } : null);
        if (!date) {
            rejected++;
            continue;
        }
        const amountOk = read.amount !== null && read.amount > 0 && amountInText(read.amount, read.quote) && scaleInText(read.scale, read.quote);
        const currency = currencyCode(read.currency, read.quote);
        deals.push({
            company,
            amount_usd: amountOk && currency ? tables.toUsd(scaled(read.amount!, read.scale), currency) : null,
            round: read.round?.trim() || null,
            date: date.month ? `${date.year}-${String(date.month).padStart(2, "0")}` : String(date.year),
            quote: read.quote,
            url: source.url,
        });
    }
    return { deals: dedupeDeals(deals), rejected };
}

/** The same round is often reported by several outlets; one company + round + year is one deal. */
export function dedupeDeals(deals: FundingDeal[]): FundingDeal[] {
    const seen = new Set<string>();
    return deals.filter((d) => {
        const key = `${normalizeText(d.company)}|${normalizeText(d.round ?? "")}|${d.date.slice(0, 4)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Months between the deal and now. A year-only date is placed mid-year. */
export function monthsAgo(date: string, now: Date): number {
    const [year, month] = date.split("-").map(Number);
    return (now.getUTCFullYear() - year!) * 12 + (now.getUTCMonth() + 1) - (month ?? 7);
}

/** The latest round a competitor announced, e.g. "Series B", reported as its funding stage. */
export function latestRound(deals: FundingDeal[]): string | null {
    const withRound = deals.filter((d) => d.round).sort((a, b) => b.date.localeCompare(a.date));
    return withRound[0]?.round ?? null;
}
