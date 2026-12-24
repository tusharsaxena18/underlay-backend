// src\services\search\sourceGuard.ts
// Each source gets its own limiter and breaker, so one source's outage never blocks another. The call budget is
// shared by everything in the run, and BudgetGuard.reserve is synchronous so parallel branches cannot overspend it.
import { BudgetGuard, CircuitBreaker, RateLimiter, backoffMs, realSleep, type Sleep } from "../../agents/aiVisibility/providers/runtime";
import type { SourceGuardOptions, SourceLogEntry } from "../../types/search";

export interface GuardedResult<T, S extends string = string> {
    data: T | null;
    log: SourceLogEntry<S>;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class SourceGuard<S extends string = string> {
    private readonly breakers = new Map<S, CircuitBreaker>();
    private readonly limiters = new Map<S, RateLimiter>();
    readonly budget: BudgetGuard;

    constructor(
        private readonly options: SourceGuardOptions,
        private readonly secrets: string[] = [],
        private readonly now: () => number = Date.now,
        private readonly sleep: Sleep = realSleep,
    ) {
        this.budget = new BudgetGuard(Number.POSITIVE_INFINITY, options.max_calls);
    }

    /** Runs one external call. Never throws: failures come back as a log entry with data null. */
    async call<T>(source: S, detail: string, fn: () => Promise<T>, isEmpty: (value: T) => boolean = () => false): Promise<GuardedResult<T, S>> {
        const breaker = this.breakerFor(source);
        if (!breaker.canRequest()) return { data: null, log: { source, status: "circuit_open", detail } };
        if (!this.budget.reserve(0)) return { data: null, log: { source, status: "budget_exhausted", detail } };

        const started = this.now();
        let waited = 0;
        const timing = (attempts: number) => ({ duration_ms: this.now() - started, waited_ms: waited, attempts });
        let lastError: unknown;
        for (let attempt = 0; attempt < this.options.attempts; attempt++) {
            const waitStart = this.now();
            if (attempt > 0) await this.sleep(backoffMs(attempt - 1, this.options.backoff_base_ms));
            await this.limiterFor(source).acquire();
            waited += this.now() - waitStart;
            try {
                const data = await fn();
                breaker.recordSuccess();
                return { data, log: { source, status: isEmpty(data) ? "empty" : "ok", detail, ...timing(attempt + 1) } };
            } catch (err) {
                lastError = err;
            }
        }
        breaker.recordFailure();
        return { data: null, log: { source, status: "failed", detail: `${detail}: ${this.redact(errorMessage(lastError))}`, ...timing(this.options.attempts) } };
    }

    private redact(message: string): string {
        return this.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[redacted]"), message);
    }

    private breakerFor(source: S): CircuitBreaker {
        let breaker = this.breakers.get(source);
        if (!breaker) {
            breaker = new CircuitBreaker(this.options.breaker_failures, this.options.breaker_cooldown_ms, this.now);
            this.breakers.set(source, breaker);
        }
        return breaker;
    }

    private limiterFor(source: S): RateLimiter {
        let limiter = this.limiters.get(source);
        if (!limiter) {
            limiter = new RateLimiter(this.options.requests_per_minute, this.now, this.sleep);
            this.limiters.set(source, limiter);
        }
        return limiter;
    }
}
