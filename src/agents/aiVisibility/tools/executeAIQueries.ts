// src\agents\aiVisibility\tools\executeAIQueries.ts
// Dispatch of the query battery to ONE provider. It never throws: every failure becomes an error or skipped response,
// so one provider's outage can only shrink that provider's share of the run.
import type { CallLogEntry, RawResponse, RunError, VisibilityQuery } from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";
import {
    BudgetGuard,
    backoffMs,
    estimateCostUsd,
    estimateTokens,
    expectedCallCostUsd,
    realSleep,
    type CachedResponse,
    type ProviderRuntime,
    type ResponseCache,
    type Sleep,
} from "../providers/runtime";
import { toProviderError, type ProviderCallResult, type ProviderClient } from "../providers/types";

export type DispatchOutcome =
    | { kind: "ok"; result: ProviderCallResult | CachedResponse; cost_usd: number; requested_at: string; captured_at: string }
    | { kind: "failed"; code: string; message: string; requested_at: string; captured_at: string }
    | { kind: "skipped"; code: string; message: string; requested_at: string; captured_at: string };

export interface DispatchDeps {
    runId: string;
    config: VisibilityConfig;
    runtime: ProviderRuntime;
    budget: BudgetGuard;
    /** Identical queries within one run share a single call. Shared by every provider branch of the run. */
    runCache: Map<string, Promise<DispatchOutcome>>;
    /** Optional cross-run cache for neutral (category / problem) answers. */
    crossRunCache?: ResponseCache | undefined;
    now?: () => Date;
    sleep?: Sleep;
    random?: () => number;
    log?: (entry: CallLogEntry) => void;
}

export interface ProviderStats {
    provider: string;
    attempted: number;
    succeeded: number;
    failed: number;
    skipped: number;
    cached: number;
}

export interface DispatchResult {
    provider: string;
    responses: RawResponse[];
    errors: RunError[];
    stats: ProviderStats;
}

const NEUTRAL_TYPES = new Set(["category", "problem"]);
const sanitize = (value: string): string => value.replace(/[^a-zA-Z0-9_-]+/g, "_");
const normalizeQuery = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");

export const buildResponseId = (runId: string, provider: string, queryId: string): string =>
    `resp_${sanitize(runId)}_${sanitize(provider)}_${sanitize(queryId)}`;

async function callWithPolicy(client: ProviderClient, text: string, deps: DispatchDeps): Promise<DispatchOutcome> {
    const { config, runtime, budget } = deps;
    const providerConfig = config.providers[client.id];
    const now = deps.now ?? (() => new Date());
    const sleep = deps.sleep ?? realSleep;
    const random = deps.random ?? Math.random;
    if (!providerConfig) {
        const at = now().toISOString();
        return { kind: "failed", code: "provider_not_configured", message: `No config for provider ${client.id}`, requested_at: at, captured_at: at };
    }

    for (let attempt = 0; ; attempt += 1) {
        const at = now().toISOString();
        if (!runtime.breaker.canRequest()) {
            return { kind: "failed", code: "circuit_open", message: `${client.id} circuit breaker is open`, requested_at: at, captured_at: at };
        }

        const estimate = expectedCallCostUsd(providerConfig.pricing_usd_per_1m_tokens, text);
        if (!budget.reserve(estimate)) {
            return { kind: "skipped", code: "cost_cap", message: "run cost cap reached before this call", requested_at: at, captured_at: at };
        }

        await runtime.limiter.acquire();
        const requestedAt = now().toISOString();
        try {
            const result = await client.call(text, { timeoutMs: providerConfig.timeout_ms });
            runtime.breaker.recordSuccess();
            const cost = estimateCostUsd(
                providerConfig.pricing_usd_per_1m_tokens,
                result.input_tokens ?? estimateTokens(text),
                result.output_tokens ?? estimateTokens(result.text),
            );
            budget.settle(estimate, cost);
            return { kind: "ok", result, cost_usd: cost, requested_at: requestedAt, captured_at: now().toISOString() };
        } catch (error) {
            const failure = toProviderError(error);
            runtime.breaker.recordFailure();
            if (failure.retryable && attempt < providerConfig.max_retries) {
                await sleep(backoffMs(attempt, providerConfig.backoff_base_ms, random));
                continue;
            }
            return { kind: "failed", code: failure.code, message: failure.message, requested_at: requestedAt, captured_at: now().toISOString() };
        }
    }
}

function toResponse(query: VisibilityQuery, client: ProviderClient, outcome: DispatchOutcome, cached: boolean, deps: DispatchDeps): RawResponse {
    const base = {
        response_id: buildResponseId(deps.runId, client.id, query.query_id),
        run_id: deps.runId,
        query_id: query.query_id,
        template_id: query.template_id,
        query_type: query.query_type,
        query_text: query.text,
        provider: client.id,
        requested_at: outcome.requested_at,
        captured_at: outcome.captured_at,
    };

    if (outcome.kind === "ok") {
        return {
            ...base,
            model: outcome.result.model,
            model_version: outcome.result.model_version,
            status: "success",
            response_text: outcome.result.text,
            citations: outcome.result.citations,
            latency_ms: outcome.result.latency_ms,
            cost_usd: cached ? 0 : outcome.cost_usd,
            cached,
            ...(outcome.result.truncated ? { truncated: true } : {}),
        };
    }
    return {
        ...base,
        model: "",
        model_version: "",
        status: outcome.kind === "skipped" ? "skipped" : "error",
        citations: [],
        latency_ms: 0,
        cost_usd: 0,
        cached: false,
        error_code: outcome.code,
        error_message: outcome.message,
    };
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index] as T);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

export async function dispatchProvider(client: ProviderClient, queries: VisibilityQuery[], deps: DispatchDeps): Promise<DispatchResult> {
    const concurrency = deps.config.providers[client.id]?.concurrency ?? 1;

    const responses = await mapPool(queries, concurrency, async (query): Promise<RawResponse> => {
        const key = `${client.id}|${normalizeQuery(query.text)}`;

        // Neutral answers can be reused across startups in the same vertical until the cache entry expires.
        const fromCache = NEUTRAL_TYPES.has(query.query_type) ? deps.crossRunCache?.get(key) : undefined;
        if (fromCache) {
            const at = (deps.now ?? (() => new Date()))().toISOString();
            return toResponse(query, client, { kind: "ok", result: fromCache, cost_usd: 0, requested_at: at, captured_at: at }, true, deps);
        }

        const existing = deps.runCache.get(key);
        // Whatever goes wrong inside a call, the failure stays inside this response.
        const pending = existing ?? callWithPolicy(client, query.text, deps).catch((error: unknown): DispatchOutcome => {
            const at = (deps.now ?? (() => new Date()))().toISOString();
            return { kind: "failed", code: "dispatch_error", message: error instanceof Error ? error.message : String(error), requested_at: at, captured_at: at };
        });
        if (!existing) deps.runCache.set(key, pending);
        const outcome = await pending;

        if (!existing && outcome.kind === "ok" && NEUTRAL_TYPES.has(query.query_type)) {
            deps.crossRunCache?.set(key, {
                text: outcome.result.text,
                citations: outcome.result.citations,
                model: outcome.result.model,
                model_version: outcome.result.model_version,
                latency_ms: outcome.result.latency_ms,
                ...(outcome.result.truncated ? { truncated: true } : {}),
            });
        }
        return toResponse(query, client, outcome, existing !== undefined, deps);
    });

    const stats: ProviderStats = { provider: client.id, attempted: 0, succeeded: 0, failed: 0, skipped: 0, cached: 0 };
    const errorCounts = new Map<string, number>();
    for (const response of responses) {
        if (response.status === "skipped") {
            stats.skipped += 1;
            continue;
        }
        stats.attempted += 1;
        if (response.cached) stats.cached += 1;
        if (response.status === "success") stats.succeeded += 1;
        else {
            stats.failed += 1;
            const code = response.error_code ?? "unknown";
            errorCounts.set(code, (errorCounts.get(code) ?? 0) + 1);
        }
        deps.log?.({
            ts: response.captured_at,
            kind: "query",
            run_id: deps.runId,
            detail: {
                query_id: response.query_id,
                template_id: response.template_id,
                provider: response.provider,
                model: response.model,
                model_version: response.model_version,
                requested_at: response.requested_at,
                captured_at: response.captured_at,
                status: response.status,
                latency_ms: response.latency_ms,
                cost_usd: response.cost_usd,
                cached: response.cached,
                error_code: response.error_code ?? null,
                // The answer itself lives in the stored raw responses; the log points at it instead of duplicating it.
                response_id: response.response_id,
                response_chars: response.response_text?.length ?? 0,
            },
        });
    }

    const errors: RunError[] = [...errorCounts].map(([code, count]) => ({
        node: "dispatch_provider",
        provider: client.id,
        message: `${count} call(s) failed with ${code}`,
    }));
    return { provider: client.id, responses, errors, stats };
}
