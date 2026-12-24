// src\types\search.ts
// Types for the shared search, source-guard and page-fetch services (src/services/search), used by every agent
// that reads the public web.

export const SOURCE_STATUSES = ["ok", "empty", "failed", "skipped_no_key", "budget_exhausted", "circuit_open"] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

export type SearchCategory = "general" | "news";

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
    published_at: string | null;
}

export interface SearchConnector {
    search(query: string, category: SearchCategory): Promise<SearchResult[]>;
}

/** A search result or fetched page, numbered for an LLM read. */
export interface SourceText {
    index: number;
    title: string;
    url: string;
    text: string;
    published_at: string | null;
}

/** One external call's outcome, kept in each agent's trace so a missing source is never mistaken for "no data". */
export interface SourceLogEntry<S extends string = string> {
    source: S;
    status: SourceStatus;
    detail: string;
    /** Wall time of the guarded call, including rate-limit waits and retries. Absent when it never ran. */
    duration_ms?: number;
    /** The part of duration_ms spent waiting on the rate limiter and retry backoff, not on the source. */
    waited_ms?: number;
    attempts?: number;
}

export interface SourceGuardOptions {
    attempts: number;
    backoff_base_ms: number;
    breaker_failures: number;
    breaker_cooldown_ms: number;
    requests_per_minute: number;
    max_calls: number;
}
