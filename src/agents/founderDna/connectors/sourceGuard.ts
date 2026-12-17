// src\agents\founderDna\connectors\sourceGuard.ts
// Each source has its own limiter and breaker, so a LinkedIn/Apify outage never blocks news search (spec §3).
// The budget is shared by every founder in the run, and BudgetGuard.reserve is synchronous so parallel
// founders cannot overspend it.
import { BudgetGuard, CircuitBreaker, RateLimiter, backoffMs, realSleep, type Sleep } from "../../aiVisibility/providers/runtime";
import type { SourceLogEntry, SourceName } from "../../../types/founderDna";
import type { FounderDnaConfig } from "../config";

export interface GuardedResult<T> {
    data: T | null;
    log: SourceLogEntry;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class SourceGuard {
    private readonly breakers = new Map<SourceName, CircuitBreaker>();
    private readonly limiters = new Map<SourceName, RateLimiter>();
    readonly budget: BudgetGuard;

    constructor(
        private readonly config: FounderDnaConfig,
        private readonly secrets: string[] = [],
        private readonly now: () => number = Date.now,
        private readonly sleep: Sleep = realSleep,
    ) {
        this.budget = new BudgetGuard(Number.POSITIVE_INFINITY, config.budget.max_calls);
    }

    /** Runs one external call. Never throws: failures come back as a log entry with data null. */
    async call<T>(source: SourceName, detail: string, fn: () => Promise<T>, isEmpty: (value: T) => boolean = () => false): Promise<GuardedResult<T>> {
        const breaker = this.breakerFor(source);
        if (!breaker.canRequest()) return { data: null, log: { source, status: "circuit_open", detail } };
        if (!this.budget.reserve(0)) return { data: null, log: { source, status: "budget_exhausted", detail } };

        const { attempts, backoff_base_ms } = this.config.resilience;
        let lastError: unknown;
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (attempt > 0) await this.sleep(backoffMs(attempt - 1, backoff_base_ms));
            await this.limiterFor(source).acquire();
            try {
                const data = await fn();
                breaker.recordSuccess();
                return { data, log: { source, status: isEmpty(data) ? "empty" : "ok", detail } };
            } catch (err) {
                lastError = err;
            }
        }
        breaker.recordFailure();
        return { data: null, log: { source, status: "failed", detail: `${detail}: ${this.redact(errorMessage(lastError))}` } };
    }

    private redact(message: string): string {
        return this.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[redacted]"), message);
    }

    private breakerFor(source: SourceName): CircuitBreaker {
        let breaker = this.breakers.get(source);
        if (!breaker) {
            const { breaker_failures, breaker_cooldown_ms } = this.config.resilience;
            breaker = new CircuitBreaker(breaker_failures, breaker_cooldown_ms, this.now);
            this.breakers.set(source, breaker);
        }
        return breaker;
    }

    private limiterFor(source: SourceName): RateLimiter {
        let limiter = this.limiters.get(source);
        if (!limiter) {
            limiter = new RateLimiter(this.config.search.requests_per_minute, this.now, this.sleep);
            this.limiters.set(source, limiter);
        }
        return limiter;
    }
}
