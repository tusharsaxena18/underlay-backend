// src\agents\marketIntelligence\tools\timing.ts
// The timing signal detector (spec §7): three independent trend lines, each with a direction and a level. A
// missing signal is "unknown" and lowers confidence; it is never read as flat (spec §9).
import type {
    FundingDeal,
    MonthlyViews,
    TimingClass,
    TimingSignal,
    TrafficTrend,
    TrancoReading,
} from "../../../types/marketIntelligence";
import type { MarketIntelConfig } from "../config";
import { monthsAgo } from "./funding";

const mean = (values: number[]): number => values.reduce((s, v) => s + v, 0) / values.length;

const unknown = (name: TimingSignal["name"], source: string, detail: string): TimingSignal =>
    ({ name, direction: "unknown", level: "unknown", steep: false, source, detail, confidence: 0 });

function direction(ratio: number, config: MarketIntelConfig): TimingSignal["direction"] {
    if (ratio >= config.timing.up_ratio) return "up";
    if (ratio <= 1 / config.timing.up_ratio) return "down";
    return "flat";
}

/** Mean of the newest six months against the oldest six of a 24-month series. */
export function searchInterestSignal(views: MonthlyViews | null, config: MarketIntelConfig): TimingSignal {
    const source = "Wikipedia pageviews";
    if (!views) return unknown("search_interest", source, "No Wikipedia article matched the category.");
    if (views.months.length < 12) return unknown("search_interest", source, `Only ${views.months.length} months of pageviews for "${views.article}".`);
    const first = mean(views.months.slice(0, 6).map((m) => m.views));
    const last = mean(views.months.slice(-6).map((m) => m.views));
    if (first <= 0) return unknown("search_interest", source, `No baseline pageviews for "${views.article}".`);
    const ratio = last / first;
    return {
        name: "search_interest",
        direction: direction(ratio, config),
        level: last >= config.timing.established_monthly_views ? "established" : "low",
        steep: ratio >= config.timing.steep_ratio,
        source,
        detail: `"${views.article}": ${Math.round(first).toLocaleString("en-US")} → ${Math.round(last).toLocaleString("en-US")} views/month (first vs last 6 of ${views.months.length} months, ${ratio.toFixed(2)}x).`,
        confidence: config.confidence.signal.wikipedia,
    };
}

/** Deal count in the last 12 months against the 12 before. News search favours recent items, so this is weak. */
export function fundingSignal(deals: FundingDeal[], now: Date, config: MarketIntelConfig): TimingSignal {
    const source = "Funding announcements in news search";
    const inWindow = deals.filter((d) => {
        const age = monthsAgo(d.date, now);
        return age >= 0 && age < 24;
    });
    if (inWindow.length < config.timing.min_deals_for_trend) {
        return unknown("funding_velocity", source, `${inWindow.length} dated deals in the last 24 months; at least ${config.timing.min_deals_for_trend} are needed for a trend.`);
    }
    const recent = inWindow.filter((d) => monthsAgo(d.date, now) < 12).length;
    const prior = inWindow.length - recent;
    // With no earlier deals the ratio is unbounded: a steep rise from a near-zero base.
    const ratio = prior === 0 ? Number.POSITIVE_INFINITY : recent / prior;
    const dollars = inWindow.reduce((s, d) => s + (d.amount_usd ?? 0), 0);
    return {
        name: "funding_velocity",
        direction: direction(ratio, config),
        level: inWindow.length >= config.timing.established_deals ? "established" : "low",
        steep: ratio >= config.timing.steep_ratio,
        source,
        detail: `${recent} deals in the last 12 months vs ${prior} in the 12 before${dollars > 0 ? `; $${(dollars / 1e6).toFixed(0)}M disclosed over 24 months` : ""}.`,
        confidence: config.confidence.signal.news_funding,
    };
}

/** Tranco rank ratio < 1 means the rank number fell, i.e. the site gained traffic. */
export function competitorTrend(reading: TrancoReading | null, config: MarketIntelConfig): TrafficTrend {
    if (!reading || reading.rank_change_ratio === null) return "unknown";
    if (reading.rank_change_ratio <= 1 / config.timing.up_ratio) return "growing";
    if (reading.rank_change_ratio >= config.timing.up_ratio) return "declining";
    return "flat";
}

export function trafficSignal(readings: TrancoReading[], config: MarketIntelConfig): TimingSignal {
    const source = "Tranco rank (about 30 days)";
    if (readings.length === 0) return unknown("competitor_traffic", source, "No competitor domains to check.");
    const ranked = readings.filter((r) => r.latest_rank !== null);
    const withTrend = ranked.filter((r) => r.rank_change_ratio !== null);
    // Sites outside the top 1M are small, which is a level reading even without a trend.
    const established = ranked.filter((r) => r.latest_rank! <= config.timing.established_rank).length;
    const level: TimingSignal["level"] = established > 0 && established >= readings.length / 2 ? "established" : "low";
    if (withTrend.length < 2) {
        return { ...unknown("competitor_traffic", source, `${withTrend.length} of ${readings.length} competitor domains have a Tranco rank history.`), level };
    }
    const ratios = withTrend.map((r) => r.rank_change_ratio!).sort((a, b) => a - b);
    const medianRatio = ratios[Math.floor(ratios.length / 2)]!;
    return {
        name: "competitor_traffic",
        direction: direction(1 / medianRatio, config),
        level,
        // About 30 days is too short to call any trajectory steep.
        steep: false,
        source,
        detail: `Median rank change ${medianRatio.toFixed(2)}x over ~30 days across ${withTrend.length} ranked competitors (${readings.length - ranked.length} outside the top 1M).`,
        confidence: config.confidence.signal.tranco,
    };
}

/**
 * Emergent: low volume on at least two signals with a steep rise. Growing: more signals rising than falling.
 * Declining: most known signals fall. Stable: none of these (an extension; the spec has no flat class).
 */
export function classifyTiming(signals: TimingSignal[]): TimingClass {
    const known = signals.filter((s) => s.direction !== "unknown");
    if (known.length < 2) return "insufficient_data";
    const ups = known.filter((s) => s.direction === "up").length;
    const downs = known.filter((s) => s.direction === "down").length;
    if (downs > known.length / 2) return "declining";
    const lows = signals.filter((s) => s.level === "low").length;
    if (lows >= 2 && known.some((s) => s.steep && s.direction === "up") && ups > downs) return "emergent";
    if (ups > downs) return "growing";
    return "stable";
}
