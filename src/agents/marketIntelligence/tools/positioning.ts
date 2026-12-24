// src\agents\marketIntelligence\tools\positioning.ts
// The positioning grid mapper (spec §7). The LLM only reports which cues a competitor's own site shows, each with
// a quote from that site; positions are computed from the axis template's cue weights in code.
import { normalizeText } from "../../founderDna/tools/matching";
import type { CueRead, PositioningCue, SiteCues } from "../../../types/marketIntelligence";
import type { AxisTemplate } from "./categories";

export function checkCueReads(reads: CueRead[], sites: { site_id: string; text: string }[]): Map<string, { cue: PositioningCue; quote: string }[]> {
    const texts = new Map(sites.map((s) => [s.site_id, normalizeText(s.text)]));
    const out = new Map<string, { cue: PositioningCue; quote: string }[]>();
    for (const read of reads) {
        const text = texts.get(read.site_id);
        const quote = normalizeText(read.quote);
        if (!text || !quote || !text.includes(quote)) continue;
        const cues = out.get(read.site_id) ?? [];
        if (!cues.some((c) => c.cue === read.cue)) cues.push({ cue: read.cue, quote: read.quote });
        out.set(read.site_id, cues);
    }
    return out;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Null when neither axis has a single cue: an unplaced competitor is reported as such, not put in the middle. */
export function placeOnAxes(site: SiteCues, axes: [AxisTemplate, AxisTemplate]): [number, number] | null {
    const present = new Set(site.cues.map((c) => c.cue));
    let used = 0;
    const position = axes.map((axis) => {
        let value = 0.5;
        for (const [cue, weight] of Object.entries(axis.weights) as [PositioningCue, number][]) {
            if (present.has(cue)) {
                value += weight;
                used++;
            }
        }
        return round2(Math.min(1, Math.max(0, value)));
    }) as [number, number];
    return used > 0 ? position : null;
}
