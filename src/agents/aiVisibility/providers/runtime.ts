// src\agents\aiVisibility\providers\runtime.ts
// Resilience primitives. Each provider gets its own limiter and breaker, so one provider's outage or rate limit
// never slows or stops another. The budget guard is shared and lives outside graph state, because state cannot be
// shared between branches that are already running in parallel.
import type { ProviderConfig } from "../config";

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Spaces call starts at least 60000 / requestsPerMinute ms apart. */
export class RateLimiter {
    private nextSlot = 0;
    private readonly intervalMs: number;

    constructor(requestsPerMinute: number, private readonly now: () => number = Date.now, private readonly sleep: Sleep = realSleep) {
        this.intervalMs = requestsPerMinute > 0 ? 60_000 / requestsPerMinute : 0;
    }

    async acquire(): Promise<void> {
        const now = this.now();
        const start = Math.max(now, this.nextSlot);
        this.nextSlot = start + this.intervalMs;
        if (start > now) await this.sleep(start - now);
    }
}

/** Opens after consecutive failures, then lets one trial call through after a cooldown. */
export class CircuitBreaker {
    private failures = 0;
    private openedAt: number | null = null;

    constructor(
        private readonly failureThreshold: number,
        private readonly cooldownMs: number,
        private readonly now: () => number = Date.now,
    ) {}

    get isOpen(): boolean {
        return this.openedAt !== null && this.now() - this.openedAt < this.cooldownMs;
    }

    canRequest(): boolean {
        if (this.openedAt === null) return true;
        if (this.now() - this.openedAt >= this.cooldownMs) {
            // Half-open: allow a trial; a failure re-opens immediately.
            this.openedAt = null;
            this.failures = this.failureThreshold - 1;
            return true;
        }
        return false;
    }

    recordSuccess(): void {
        this.failures = 0;
        this.openedAt = null;
    }

    recordFailure(): void {
        this.failures += 1;
        if (this.failures >= this.failureThreshold) this.openedAt = this.now();
    }
}

export function backoffMs(attempt: number, baseMs: number, random: () => number = Math.random): number {
    return baseMs * 2 ** attempt + random() * (baseMs / 2);
}

const CHARS_PER_TOKEN = 4;
const EXPECTED_OUTPUT_TOKENS = 700;

export function estimateCostUsd(pricing: ProviderConfig["pricing_usd_per_1m_tokens"], inputTokens: number, outputTokens: number): number {
    return (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000;
}

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);
export const expectedCallCostUsd = (pricing: ProviderConfig["pricing_usd_per_1m_tokens"], query: string): number =>
    estimateCostUsd(pricing, estimateTokens(query), EXPECTED_OUTPUT_TOKENS);

/** Hard per-run spend guard. `reserve` checks and claims budget in one synchronous step, so parallel branches cannot overspend. */
export class BudgetGuard {
    private calls = 0;
    private spentUsd = 0;
    private skipped = 0;
    private hit = false;

    constructor(private readonly costCapUsd: number, private readonly maxCalls: number) {}

    reserve(estimatedUsd: number): boolean {
        if (this.calls + 1 > this.maxCalls || this.spentUsd + estimatedUsd > this.costCapUsd) {
            this.hit = true;
            this.skipped += 1;
            return false;
        }
        this.calls += 1;
        this.spentUsd += estimatedUsd;
        return true;
    }

    /** Replaces the reserved estimate with the real cost once the call finished. */
    settle(estimatedUsd: number, actualUsd: number): void {
        this.spentUsd += actualUsd - estimatedUsd;
    }

    get stats(): { calls: number; cost_usd: number; cap_hit: boolean; skipped: number } {
        return { calls: this.calls, cost_usd: Number(this.spentUsd.toFixed(6)), cap_hit: this.hit, skipped: this.skipped };
    }
}

export interface CachedResponse {
    text: string;
    citations: string[];
    model: string;
    model_version: string;
    latency_ms: number;
    /** A cut-off answer stays marked when it is reused. */
    truncated?: boolean;
}

/** Cross-run cache for neutral (category / problem) answers, shared between startups in the same vertical. */
export interface ResponseCache {
    get(key: string): CachedResponse | undefined;
    set(key: string, value: CachedResponse): void;
}

export class InMemoryResponseCache implements ResponseCache {
    private readonly entries = new Map<string, { value: CachedResponse; expires: number }>();

    constructor(private readonly ttlMs: number, private readonly now: () => number = Date.now) {}

    get(key: string): CachedResponse | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expires <= this.now()) {
            this.entries.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key: string, value: CachedResponse): void {
        this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    }
}

/** Per-provider runtime: its own limiter and breaker, created once and reused across runs. */
export interface ProviderRuntime {
    limiter: RateLimiter;
    breaker: CircuitBreaker;
}

export function createProviderRuntime(config: ProviderConfig, now: () => number = Date.now, sleep: Sleep = realSleep): ProviderRuntime {
    return {
        limiter: new RateLimiter(config.requests_per_minute, now, sleep),
        breaker: new CircuitBreaker(config.breaker_failure_threshold, config.breaker_cooldown_ms, now),
    };
}
