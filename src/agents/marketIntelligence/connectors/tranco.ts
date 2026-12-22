// src\agents\marketIntelligence\connectors\tranco.ts
// Tranco research ranking (free, no key): https://tranco-list.eu. The API returns only about the last 30 days of
// daily ranks and covers the top 1M domains, so it gives scale and a short-term trend, not a 12-month trend.
import { z } from "zod";
import type { TrancoReading } from "../../../types/marketIntelligence";
import type { TrafficSource } from "./types";

const ResponseSchema = z.object({
    ranks: z.array(z.object({ date: z.string(), rank: z.number() })).default([]),
}).loose();

const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
};

/** Median rank of the newest week against the oldest week, so one noisy day does not decide the trend. */
export function readRanks(domain: string, ranks: { date: string; rank: number }[]): TrancoReading {
    if (ranks.length === 0) return { domain, latest_rank: null, rank_change_ratio: null, days: 0 };
    const ordered = [...ranks].sort((a, b) => a.date.localeCompare(b.date));
    const window = Math.min(7, Math.floor(ordered.length / 2));
    const oldest = window > 0 ? median(ordered.slice(0, window).map((r) => r.rank)) : null;
    const newest = window > 0 ? median(ordered.slice(-window).map((r) => r.rank)) : null;
    return {
        domain,
        latest_rank: ordered.at(-1)!.rank,
        rank_change_ratio: oldest !== null && newest !== null ? newest / oldest : null,
        days: ordered.length,
    };
}

export function createTrancoSource(options: { timeoutMs: number }, fetchFn: typeof fetch = fetch): TrafficSource {
    return {
        async rank(domain: string): Promise<TrancoReading> {
            const response = await fetchFn(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(domain)}`, {
                signal: AbortSignal.timeout(options.timeoutMs),
                headers: { "user-agent": "UnderlayMarketIntel/1.0" },
            });
            if (!response.ok) throw new Error(`Tranco HTTP ${response.status}`);
            const parsed = ResponseSchema.safeParse(await response.json());
            if (!parsed.success) throw new Error("Tranco returned an unexpected response shape");
            return readRanks(domain, parsed.data.ranks);
        },
    };
}
