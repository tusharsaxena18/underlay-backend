// src\agents\founderDna\graph\deps.ts
// The single injection point: tests replace connectors, LLM steps, the trace store and the clock here.
import path from "path";
import { FileTraceStore, type TraceStore } from "../../businessModel/tools/trace";
import type { Sleep } from "../../aiVisibility/providers/runtime";
import type { FounderDnaLlmSteps } from "../../../types/founderDna";
import { resolveConfig, type FounderDnaConfig, type FounderDnaConfigOverrides } from "../config";
import { apifyProfileFromEnv } from "../connectors/apifyProfile";
import { createPageFetcher, type PageFetcher } from "../connectors/pageFetcher";
import { searXngFromEnv } from "../connectors/searxng";
import { SourceGuard } from "../connectors/sourceGuard";
import type { ProfileConnector, SearchConnector } from "../connectors/types";
import { createGeminiLlmSteps } from "../tools/llmSteps";

export interface FounderDnaDeps {
    config: FounderDnaConfig;
    search: SearchConnector | null;
    profile: ProfileConnector | null;
    pageFetcher: PageFetcher;
    llm: FounderDnaLlmSteps;
    traceStore: TraceStore;
    guard: SourceGuard;
    now: () => Date;
}

/** Omitted connectors come from the environment; pass null to switch one off explicitly. */
export interface FounderDnaOptions {
    config?: FounderDnaConfigOverrides;
    search?: SearchConnector | null;
    profile?: ProfileConnector | null;
    pageFetcher?: PageFetcher;
    llm?: FounderDnaLlmSteps;
    traceStore?: TraceStore;
    now?: () => Date;
    sleep?: Sleep;
}

export function createFounderDnaDeps(options: FounderDnaOptions = {}): FounderDnaDeps {
    const config = resolveConfig(options.config);
    const now = options.now ?? (() => new Date());
    return {
        config,
        search: options.search !== undefined
            ? options.search
            : searXngFromEnv({ timeoutMs: config.search.timeout_ms, maxResults: config.search.max_results_per_query }),
        profile: options.profile !== undefined
            ? options.profile
            : apifyProfileFromEnv({ actorId: config.profile.actor_id, waitSecs: config.profile.wait_secs }),
        pageFetcher: options.pageFetcher ?? createPageFetcher({ timeoutMs: config.site.timeout_ms, maxBytes: config.site.max_bytes }),
        llm: options.llm ?? createGeminiLlmSteps(config.model),
        traceStore: options.traceStore ?? new FileTraceStore(path.join(process.env.TRACE_DIR ?? path.join(process.cwd(), ".traces"), "founder-dna")),
        // The Apify token is redacted from any error text that reaches the output or the trace.
        guard: new SourceGuard(config, [process.env.APIFY_TOKEN ?? ""], () => now().getTime(), options.sleep),
        now,
    };
}
