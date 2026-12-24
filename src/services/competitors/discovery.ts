// src\services\competitors\discovery.ts
// Competitor discovery as a shared tool (docs/roadmap-and-research.md): finds competitors beyond the founder's
// seed list, because founders tend to leave out the strong ones. Search and the LLM reader are injected, so any
// agent can use it with its own source guard and model.
import { normalizeText } from "../../agents/founderDna/tools/matching";
import type { CompetitorRead, CompetitorRecord } from "../../types/competitors";
import type { SearchCategory, SearchResult, SourceText } from "../../types/search";
import { publisherOf, siteLabel } from "../search/domains";
import { quoteInSource, sourceAt, toSourceTexts } from "../search/sourceText";

export type GuardedSearch = (query: string, category: SearchCategory) => Promise<SearchResult[]>;

export interface DiscoveryRequest {
    category: string;
    seeds: string[];
    /** The startup's own name, kept out of its own competitor list. */
    exclude: string[];
    maxCompetitors: number;
    maxSeedQueries: number;
}

export interface DiscoveryResult {
    competitors: CompetitorRecord[];
    queries: string[];
    rejectedNames: number;
}

// Directories, social sites and encyclopedias name companies but are never a competitor's own domain.
const NOT_COMPANY_SITES = new Set([
    "wikipedia.org", "linkedin.com", "crunchbase.com", "g2.com", "capterra.com", "youtube.com", "twitter.com", "x.com",
    "facebook.com", "instagram.com", "medium.com", "reddit.com", "github.com", "producthunt.com", "trustradius.com",
    "getapp.com", "softwareadvice.com", "gartner.com", "forbes.com", "techcrunch.com", "pitchbook.com", "tracxn.com",
    "glassdoor.com", "indeed.com", "apple.com", "google.com", "bloomberg.com",
]);

const compact = (name: string): string => normalizeText(name).replace(/\s+/g, "");

// Affixes companies add to their name in a domain (gethelp.com, helphq.com); anything else is another company.
const NAME_AFFIXES = ["get", "try", "use", "go", "hq", "app", "inc", "ai", "io", "labs", "co", "software", "hub"];

export function discoveryQueries(request: DiscoveryRequest): string[] {
    const queries = [`${request.category} startups`, `best ${request.category} software`, `top ${request.category} companies`];
    for (const seed of request.seeds.slice(0, request.maxSeedQueries)) {
        queries.push(`${seed} alternatives`, `${seed} competitors`);
    }
    return queries;
}

/**
 * Keeps only names the model quoted from a real result, merges spellings ("HubSpot" / "Hubspot"), and counts each
 * name's independent publishers. Generic phrases are dropped by requiring the name to appear in its quote.
 */
export function rankNames(reads: CompetitorRead[], sources: SourceText[], request: DiscoveryRequest): { competitors: CompetitorRecord[]; rejected: number } {
    const excluded = new Set(request.exclude.map(compact));
    const byKey = new Map<string, { name: string; publishers: Set<string>; evidence: string[] }>();
    let rejected = 0;
    for (const read of reads) {
        const source = sourceAt(sources, read.source_index);
        const key = compact(read.name);
        const valid = source && key.length >= 2 && quoteInSource(read.quote, source) && normalizeText(read.quote).includes(normalizeText(read.name));
        if (!valid || excluded.has(key)) {
            rejected++;
            continue;
        }
        const entry = byKey.get(key) ?? { name: read.name.trim(), publishers: new Set<string>(), evidence: [] };
        const publisher = publisherOf(source.url);
        if (publisher) entry.publishers.add(publisher);
        if (entry.evidence.length < 2) entry.evidence.push(`${read.quote} (${source.url})`);
        byKey.set(key, entry);
    }

    const seeds: CompetitorRecord[] = request.seeds.filter((s) => !excluded.has(compact(s))).map((seed) => {
        const found = byKey.get(compact(seed));
        byKey.delete(compact(seed));
        return { name: seed, domain: null, from_seed: true, mentions: found?.publishers.size ?? 0, evidence: found?.evidence ?? [] };
    });
    const discovered = [...byKey.values()]
        .map((e) => ({ name: e.name, domain: null, from_seed: false, mentions: e.publishers.size, evidence: e.evidence }))
        .sort((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name));
    // Seeds always stay: the founder named them. Discovered names fill the remaining places by evidence.
    return { competitors: [...seeds, ...discovered].slice(0, Math.max(request.maxCompetitors, seeds.length)), rejected };
}

/** A result whose domain label is the company's name is its own site ("notion.so" for Notion). Null when none is. */
export function pickDomain(name: string, results: SearchResult[]): string | null {
    const key = compact(name);
    if (key.length < 2) return null;
    const candidates = results.flatMap((result) => {
        const publisher = publisherOf(result.url);
        return publisher && !NOT_COMPANY_SITES.has(publisher) ? [{ result, publisher, label: siteLabel(publisher) }] : [];
    });
    const exact = candidates.find(({ label }) =>
        label === key || NAME_AFFIXES.some((a) => label === `${key}${a}` || label === `${a}${key}`));
    if (exact) return exact.publisher;
    // "Atlassian Service Collection" is a product of atlassian.com: the domain is the leading part of the name.
    // A bare prefix also fits help.com for "Help Scout", so the page must name the product itself.
    const named = name.toLowerCase();
    const parent = candidates.find(({ result, label }) =>
        label.length >= 4 && key.startsWith(label) && `${result.title} ${result.snippet}`.toLowerCase().includes(named));
    return parent?.publisher ?? null;
}

export async function discoverCompetitors(
    request: DiscoveryRequest,
    search: GuardedSearch,
    readNames: (sources: SourceText[]) => Promise<CompetitorRead[]>,
): Promise<DiscoveryResult> {
    const queries = discoveryQueries(request);
    const results: SearchResult[] = [];
    for (const query of queries) results.push(...await search(query, "general"));
    const sources = toSourceTexts(dedupeByUrl(results));

    const reads = sources.length > 0 ? await readNames(sources) : [];
    const { competitors, rejected } = rankNames(reads, sources, request);
    for (const competitor of competitors) {
        competitor.domain = pickDomain(competitor.name, await search(`"${competitor.name}" official site`, "general"));
    }
    return { competitors: mergeSameProduct(competitors), queries, rejectedNames: rejected };
}

/**
 * "Busy" and "BUSY Accounting" on busy.in are one product named two ways. Entries merge only when they share a
 * domain AND one name extends the other, so "Zoho Books" and "Zoho Desk" (both zoho.com) stay separate products.
 * The earlier entry wins: seeds come first, then discovered names by evidence.
 */
export function mergeSameProduct(competitors: CompetitorRecord[]): CompetitorRecord[] {
    const kept: CompetitorRecord[] = [];
    for (const competitor of competitors) {
        const key = compact(competitor.name);
        const same = kept.find((k) => k.domain !== null && k.domain === competitor.domain
            && (key.startsWith(compact(k.name)) || compact(k.name).startsWith(key)));
        if (!same) {
            kept.push({ ...competitor, evidence: [...competitor.evidence] });
            continue;
        }
        same.mentions = Math.max(same.mentions, competitor.mentions);
        same.evidence = [...same.evidence, ...competitor.evidence].slice(0, 2);
    }
    return kept;
}

export function dedupeByUrl(results: SearchResult[]): SearchResult[] {
    const seen = new Set<string>();
    return results.filter((r) => (seen.has(r.url) ? false : (seen.add(r.url), true)));
}
