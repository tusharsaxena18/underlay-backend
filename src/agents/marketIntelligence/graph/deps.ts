// src\agents\marketIntelligence\graph\deps.ts
// The single injection point: tests replace connectors, LLM steps, tables, the trace store and the clock here.
import path from "path";
import type { Sleep } from "../../aiVisibility/providers/runtime";
import { FileTraceStore, type TraceStore } from "../../businessModel/tools/trace";
import { timeAsyncMethods, type CallTiming } from "../../../services/callTimings";
import { createPageFetcher, type PageFetcher } from "../../../services/search/pageFetcher";
import { searXngFromEnv } from "../../../services/search/searxng";
import { SourceGuard } from "../../../services/search/sourceGuard";
import type { MarketLlmSteps, MarketTables, MiSourceName } from "../../../types/marketIntelligence";
import type { SearchConnector } from "../../../types/search";
import { resolveConfig, type MarketIntelConfig, type MarketIntelConfigOverrides } from "../config";
import { createTrancoSource } from "../connectors/tranco";
import type { InterestSource, TrafficSource } from "../connectors/types";
import { createWikipediaSource } from "../connectors/wikipedia";
import { createGeminiLlmSteps } from "../tools/llmSteps";
import { loadMarketTables } from "../tools/tables";

export interface MarketIntelDeps {
    config: MarketIntelConfig;
    search: SearchConnector | null;
    traffic: TrafficSource | null;
    interest: InterestSource | null;
    pageFetcher: PageFetcher;
    llm: MarketLlmSteps;
    tables: MarketTables;
    traceStore: TraceStore;
    guard: SourceGuard<MiSourceName>;
    /** Every LLM step's duration and outcome for this run; deps are created per run, so this is too. */
    llmCalls: CallTiming[];
    now: () => Date;
}

/** Omitted connectors come from the environment or the free defaults; pass null to switch one off. */
export interface MarketIntelOptions {
    config?: MarketIntelConfigOverrides;
    search?: SearchConnector | null;
    traffic?: TrafficSource | null;
    interest?: InterestSource | null;
    pageFetcher?: PageFetcher;
    llm?: MarketLlmSteps;
    tables?: MarketTables;
    traceStore?: TraceStore;
    now?: () => Date;
    sleep?: Sleep;
}

export function createMarketIntelDeps(options: MarketIntelOptions = {}): MarketIntelDeps {
    const config = resolveConfig(options.config);
    const now = options.now ?? (() => new Date());
    const timeoutMs = config.search.timeout_ms;
    const llmCalls: CallTiming[] = [];
    return {
        config,
        search: options.search !== undefined
            ? options.search
            : searXngFromEnv({ timeoutMs, maxResults: config.search.max_results_per_query }),
        traffic: options.traffic !== undefined ? options.traffic : createTrancoSource({ timeoutMs }),
        interest: options.interest !== undefined ? options.interest : createWikipediaSource({ timeoutMs }),
        pageFetcher: options.pageFetcher ?? createPageFetcher({ timeoutMs: config.pages.timeout_ms, maxBytes: config.pages.max_bytes, userAgent: "UnderlayMarketIntel/1.0" }),
        llm: timeAsyncMethods(options.llm ?? createGeminiLlmSteps(config.model), llmCalls, () => now().getTime()),
        tables: options.tables ?? loadMarketTables(config, now()),
        traceStore: options.traceStore ?? new FileTraceStore(path.join(process.env.TRACE_DIR ?? path.join(process.cwd(), ".traces"), "market-intelligence")),
        guard: new SourceGuard<MiSourceName>(
            { ...config.resilience, requests_per_minute: config.search.requests_per_minute, max_calls: config.budget.max_calls },
            [],
            () => now().getTime(),
            options.sleep,
        ),
        llmCalls,
        now,
    };
}
