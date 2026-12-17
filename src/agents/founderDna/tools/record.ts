// src\agents\founderDna\tools\record.ts
// Builds one Founder Record from the sources that answered. A structured profile is taken as is; search snippets
// go through an LLM read whose entries must quote the snippet they came from, or they are dropped.
import type { ExperienceEntry, FounderRecord, ProfileData, Provenance, SearchResult, SnippetEntry } from "../../../types/founderDna";
import { companiesMatch, normalizeText } from "./matching";

const PROVENANCE_RANK: Record<Provenance, number> = { profile: 4, startup_site: 3, news: 2, search_snippet: 1 };

export function entriesFromSnippets(entries: SnippetEntry[], snippets: SearchResult[]): { entries: ExperienceEntry[]; dropped: number } {
    const kept: ExperienceEntry[] = [];
    for (const entry of entries) {
        const source = snippets[entry.source_index];
        if (!source || !normalizeText(`${source.title} ${source.snippet}`).includes(normalizeText(entry.quote))) continue;
        kept.push({
            company: entry.company,
            title: entry.title,
            start: entry.start_year !== null ? { year: entry.start_year, month: null } : null,
            end: entry.end_year !== null ? { year: entry.end_year, month: null } : null,
            current: entry.current,
            source_url: source.url,
            provenance: "search_snippet",
            quote: entry.quote,
        });
    }
    return { entries: kept, dropped: entries.length - kept.length };
}

const overlaps = (a: ExperienceEntry, b: ExperienceEntry): boolean => {
    const aStart = a.start?.year ?? -Infinity;
    const bStart = b.start?.year ?? -Infinity;
    const aEnd = a.current ? Infinity : a.end?.year ?? Infinity;
    const bEnd = b.current ? Infinity : b.end?.year ?? Infinity;
    return aStart <= bEnd && bStart <= aEnd;
};

/** Same company with overlapping years is one role; the better-sourced entry is kept. */
function dedupe(entries: ExperienceEntry[]): ExperienceEntry[] {
    const kept: ExperienceEntry[] = [];
    for (const entry of [...entries].sort((a, b) => PROVENANCE_RANK[b.provenance] - PROVENANCE_RANK[a.provenance])) {
        if (!kept.some((k) => companiesMatch(k.company, entry.company) && overlaps(k, entry))) kept.push(entry);
    }
    return kept;
}

export function buildRecord(profile: ProfileData | null, snippetEntries: ExperienceEntry[], profileUrl: string | null): FounderRecord {
    return {
        profile_url: profile?.profile_url ?? profileUrl,
        headline: profile?.headline ?? null,
        location: profile?.location ?? null,
        experience: dedupe([...(profile?.experience ?? []), ...snippetEntries]),
        education: profile?.education ?? [],
    };
}
