// src\agents\founderDna\tools\adverseNews.ts
// The highest-stakes component: adverse news plus a common name is exactly how a false accusation happens.
// A hit becomes a flag only after the article itself is shown to name the person together with enough identity
// anchors (spec §4, one targeted re-query).
import type { FounderRecord, NewsRead, SearchResult } from "../../../types/founderDna";
import { companiesMatch, containsPhrase, primaryPlace } from "./matching";

export interface AdverseCandidate {
    result: SearchResult;
    read: NewsRead;
}

export function adverseQueries(name: string, anchors: string[], terms: string[]): string[] {
    const termGroup = `(${terms.join(" OR ")})`;
    return anchors.slice(0, 3).map((anchor) => `"${name}" "${anchor}" ${termGroup}`);
}

/** Identity anchors from what has been verified about this person, never from the claims alone. */
export function identityAnchors(startupName: string, record: FounderRecord, location: string | null): string[] {
    const anchors = [startupName];
    for (const entry of record.experience) {
        if (!companiesMatch(entry.company, startupName) && !anchors.some((a) => companiesMatch(a, entry.company))) anchors.push(entry.company);
    }
    const place = location ?? record.location;
    if (place) anchors.push(primaryPlace(place));
    return anchors;
}

/** A hit is adverse and not clearly about someone else. "unclear" still goes to reconfirmation. */
export function selectHits(results: SearchResult[], reads: NewsRead[]): AdverseCandidate[] {
    const hits: AdverseCandidate[] = [];
    for (const read of reads) {
        const result = results[read.index];
        if (result && read.adverse && read.about_person !== "no" && !hits.some((h) => h.result.url === result.url)) hits.push({ result, read });
    }
    return hits;
}

/** Anchors found in the same text as the person's full name, or null when the name itself is missing. */
export function anchorsInText(text: string, name: string, anchors: string[]): string[] | null {
    if (!containsPhrase(text, name)) return null;
    return anchors.filter((anchor) => containsPhrase(text, anchor));
}

export const reconfirmQuery = (name: string, anchors: string[], title: string): string =>
    `"${name}" ${anchors.slice(0, 2).map((a) => `"${a}"`).join(" ")} ${title.split(/\s+/).slice(0, 6).join(" ")}`;
