// src\tests\founderDna\harness.ts
// Offline fakes for the Founder DNA agent: search, profile, page fetch and LLM steps are all injected.
import { InMemoryTraceStore } from "../../agents/businessModel/tools/trace";
import type { FounderDnaOptions } from "../../agents/founderDna/founderDnaAgent";
import type { PageFetcher } from "../../agents/founderDna/connectors/pageFetcher";
import type { ProfileConnector, SearchCategory, SearchConnector } from "../../agents/founderDna/connectors/types";
import type { ExtractedClaim, FounderDnaLlmSteps, NewsRead, ProfileData, SearchResult } from "../../types/founderDna";

export const NOW = new Date("2026-12-17T10:00:00Z");

export interface SearchRule {
    when: (query: string, category: SearchCategory) => boolean;
    results: SearchResult[];
}

export class FakeSearch implements SearchConnector {
    readonly calls: { query: string; category: SearchCategory }[] = [];
    constructor(private readonly rules: SearchRule[]) {}

    async search(query: string, category: SearchCategory): Promise<SearchResult[]> {
        this.calls.push({ query, category });
        return this.rules.filter((r) => r.when(query, category)).flatMap((r) => r.results);
    }
}

export class FakeProfiles implements ProfileConnector {
    readonly calls: string[] = [];
    constructor(private readonly profiles: Record<string, ProfileData | Error>) {}

    async fetchProfile(url: string): Promise<ProfileData | null> {
        this.calls.push(url);
        const found = this.profiles[url];
        if (found instanceof Error) throw found;
        return found ?? null;
    }
}

export function fakePages(pages: Record<string, string>): PageFetcher & { calls: string[] } {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
        calls.push(url);
        const body = pages[url];
        return body === undefined ? { status: 404, body: "" } : { status: 200, body };
    };
    return Object.assign(fetcher, { calls });
}

export interface LlmFakes {
    claims?: ExtractedClaim[];
    newsReads?: (results: SearchResult[]) => NewsRead[];
    related?: string[];
    snippetEntries?: Awaited<ReturnType<FounderDnaLlmSteps["structureSnippets"]>>;
}

export function fakeLlm(fakes: LlmFakes): FounderDnaLlmSteps & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        extractClaims: async () => { calls.push("extractClaims"); return fakes.claims ?? []; },
        structureSnippets: async () => { calls.push("structureSnippets"); return fakes.snippetEntries ?? []; },
        readNews: async (_name, results) => { calls.push("readNews"); return fakes.newsReads ? fakes.newsReads(results) : []; },
        industryOverlap: async () => { calls.push("industryOverlap"); return (fakes.related ?? []).map((company) => ({ company, reason: "same industry" })); },
        summarize: async () => { calls.push("summarize"); return "Test summary."; },
    };
}

export function claim(partial: Partial<ExtractedClaim> & Pick<ExtractedClaim, "type" | "text" | "quote">): ExtractedClaim {
    return { company: null, title: null, start_year: null, end_year: null, acquirer: null, exit_year: null, institution: null, ...partial };
}

export const result = (title: string, url: string, snippet: string, published_at: string | null = null): SearchResult => ({ title, url, snippet, published_at });

export function options(parts: {
    search: SearchConnector | null;
    profile?: ProfileConnector | null;
    pages?: PageFetcher;
    llm: FounderDnaLlmSteps;
    traceStore?: InMemoryTraceStore;
}): FounderDnaOptions {
    return {
        search: parts.search,
        profile: parts.profile ?? null,
        pageFetcher: parts.pages ?? fakePages({}),
        llm: parts.llm,
        traceStore: parts.traceStore ?? new InMemoryTraceStore(),
        now: () => NOW,
        sleep: async () => {},
        // No spacing between calls and a single attempt keep the offline tests fast and deterministic.
        config: { search: { timeout_ms: 1_000, max_results_per_query: 10, requests_per_minute: 0 }, resilience: { attempts: 1, backoff_base_ms: 0, breaker_failures: 3, breaker_cooldown_ms: 60_000 } },
    };
}
