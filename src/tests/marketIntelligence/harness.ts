// src\tests\marketIntelligence\harness.ts
// Offline fakes for every Market Intelligence dependency: search, pages, traffic, interest, LLM steps and tables.
import { InMemoryTraceStore } from "../../agents/businessModel/tools/trace";
import type { MarketIntelOptions } from "../../agents/marketIntelligence/graph/deps";
import type { InterestSource, TrafficSource } from "../../agents/marketIntelligence/connectors/types";
import { createMarketTables } from "../../agents/marketIntelligence/tools/tables";
import type { PageFetcher } from "../../services/search/pageFetcher";
import type {
    CategoryTypeRead,
    CompetitorRead,
    CueRead,
    FigureRead,
    FundingRead,
    MarketLlmSteps,
    MarketTables,
    MonthlyViews,
    PopulationRead,
    ScopeRead,
    SourceText,
    StageNormEntry,
    TrancoReading,
} from "../../types/marketIntelligence";
import type { SearchCategory, SearchConnector, SearchResult } from "../../types/search";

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

export const result = (title: string, url: string, snippet: string, published_at: string | null = null): SearchResult => ({ title, url, snippet, published_at });

export function fakePages(pages: Record<string, string>): PageFetcher & { calls: string[] } {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
        calls.push(url);
        const body = pages[url];
        return body === undefined ? { status: 404, body: "" } : { status: 200, body };
    };
    return Object.assign(fetcher, { calls });
}

export function fakeTraffic(readings: Record<string, Omit<TrancoReading, "domain">>): TrafficSource {
    return { rank: async (domain) => ({ domain, ...(readings[domain] ?? { latest_rank: null, rank_change_ratio: null, days: 0 }) }) };
}

export function fakeInterest(article: string | null, months: number[]): InterestSource {
    return {
        findArticle: async () => article,
        monthlyViews: async (name): Promise<MonthlyViews> => ({
            article: name,
            months: months.map((views, i) => ({ month: `2024-${String((i % 12) + 1).padStart(2, "0")}`, views })),
        }),
    };
}

/** Each LLM step returns canned reads; a function form sees the sources so a read can depend on them. */
export interface LlmFakes {
    category?: CategoryTypeRead;
    figures?: FigureRead[] | ((sources: SourceText[]) => FigureRead[]);
    population?: PopulationRead[];
    scopes?: (items: { id: string; definition: string }[]) => ScopeRead[];
    competitors?: CompetitorRead[] | ((sources: SourceText[]) => CompetitorRead[]);
    funding?: (sources: SourceText[]) => FundingRead[];
    cues?: (sites: { site_id: string; name: string }[]) => CueRead[];
    summarizeFails?: boolean;
}

export function fakeLlm(fakes: LlmFakes): MarketLlmSteps & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        classifyCategory: async () => {
            calls.push("classifyCategory");
            return fakes.category ?? { category_type: "horizontal_saas", quote: "help desk software", wikipedia_topic: "Help desk" };
        },
        readFigures: async (_input, sources) => {
            calls.push("readFigures");
            return typeof fakes.figures === "function" ? fakes.figures(sources) : fakes.figures ?? [];
        },
        readPopulation: async () => {
            calls.push("readPopulation");
            return fakes.population ?? [];
        },
        labelScope: async (_input, items) => {
            calls.push("labelScope");
            return fakes.scopes ? fakes.scopes(items) : items.map((i) => ({ id: i.id, label: "matches" as const, same_category: true, reason: "same market" }));
        },
        readCompetitors: async (_input, sources) => {
            calls.push("readCompetitors");
            return typeof fakes.competitors === "function" ? fakes.competitors(sources) : fakes.competitors ?? [];
        },
        readFunding: async (sources) => {
            calls.push("readFunding");
            return fakes.funding ? fakes.funding(sources) : [];
        },
        readCues: async (sites) => {
            calls.push("readCues");
            return fakes.cues ? fakes.cues(sites) : [];
        },
        summarize: async () => {
            calls.push("summarize");
            if (fakes.summarizeFails) throw new Error("quota");
            return "Test summary.";
        },
    };
}

export function figure(partial: Partial<FigureRead> & Pick<FigureRead, "source_index" | "amount" | "scale" | "quote">): FigureRead {
    return {
        currency: "USD", market_year: 2026, publish_year: 2026, definition: "help desk software market", geography: "US",
        methodology: "top_down_analyst", methodology_quote: "research report", cagr_pct: null, ...partial,
    };
}

export const NORM: StageNormEntry = { stage: "seed", category_type: "*", capture_rate: 0.02, horizon_years: 3, source: "TEST FIXTURE - not market data", as_of: "2026-06-01" };

export function tables(parts: { norms?: StageNormEntry[]; cagr?: { category: string; cagr: number }[]; fx?: { currency: string; usd_per_unit: number }[] } = {}): MarketTables {
    return createMarketTables({
        norms: parts.norms ?? [NORM],
        cagr: (parts.cagr ?? []).map((c) => ({ ...c, aliases: [], source: "TEST FIXTURE", as_of: "2026-06-01" })),
        fx: (parts.fx ?? []).map((f) => ({ ...f, source: "TEST FIXTURE", as_of: "2026-06-01" })),
    }, NOW, 365);
}

export function options(parts: {
    search: SearchConnector | null;
    llm: MarketLlmSteps;
    pages?: PageFetcher;
    traffic?: TrafficSource | null;
    interest?: InterestSource | null;
    tables?: MarketTables;
    traceStore?: InMemoryTraceStore;
}): MarketIntelOptions {
    return {
        search: parts.search,
        llm: parts.llm,
        pageFetcher: parts.pages ?? fakePages({}),
        traffic: parts.traffic ?? null,
        interest: parts.interest ?? null,
        tables: parts.tables ?? tables(),
        traceStore: parts.traceStore ?? new InMemoryTraceStore(),
        now: () => NOW,
        sleep: async () => {},
        // No spacing between calls and a single attempt keep the offline tests fast and deterministic.
        config: { search: { timeout_ms: 1_000, max_results_per_query: 10, requests_per_minute: 0 }, resilience: { attempts: 1, backoff_base_ms: 0, breaker_failures: 3, breaker_cooldown_ms: 60_000 } },
    };
}
