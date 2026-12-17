// src\agents\founderDna\tools\timeline.ts
// Gaps are reported neutrally as data points (spec §3): sabbaticals, health and caregiving are common reasons.
// They never become flags and never change confidence or the archetype.
import type { FounderRecord, TimelineGap, YearMonth } from "../../../types/founderDna";
import { GAP_NOTE } from "./wording";

interface Interval {
    start: number;
    /** Null when the source gives no end and no "current" flag: the role may still be running. */
    end: number | null;
    isRole: boolean;
}

const monthIndex = (ym: YearMonth, fallbackMonth: number): number => ym.year * 12 + ((ym.month ?? fallbackMonth) - 1);
const label = (index: number): string => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;

export function findTimelineGaps(record: FounderRecord, minGapMonths: number, now: Date): TimelineGap[] {
    const nowIndex = now.getFullYear() * 12 + now.getMonth();
    const intervals: Interval[] = [];

    // Year-only dates are too coarse: "2018 to 2019" could hide or invent a gap of up to two years.
    for (const e of record.experience) {
        if (!e.start || e.start.month === null) continue;
        const end = e.current ? nowIndex : e.end && e.end.month !== null ? monthIndex(e.end, 12) : null;
        intervals.push({ start: monthIndex(e.start, 1), end, isRole: true });
    }
    for (const ed of record.education) {
        if (ed.start_year !== null && ed.end_year !== null) intervals.push({ start: ed.start_year * 12, end: ed.end_year * 12 + 11, isRole: false });
    }
    intervals.sort((a, b) => a.start - b.start);

    const gaps: TimelineGap[] = [];
    let coveredUntil: number | null = null;
    let seenRole = false;
    for (const interval of intervals) {
        // The time before the first role is not a gap.
        if (seenRole && coveredUntil !== null) {
            const months = interval.start - coveredUntil - 1;
            if (months >= minGapMonths) gaps.push({ period: `${label(coveredUntil + 1)} to ${label(interval.start - 1)}`, months, note: GAP_NOTE });
        }
        seenRole ||= interval.isRole;
        // An open-ended role may cover anything after it, so no later gap can be claimed.
        if (interval.end === null) break;
        coveredUntil = coveredUntil === null ? interval.end : Math.max(coveredUntil, interval.end);
    }
    return gaps;
}
