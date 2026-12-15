// src\tests\aiVisibility\dispatch.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { dispatchProvider, type DispatchDeps } from "../../agents/aiVisibility/tools/executeAIQueries";
import {
    BudgetGuard,
    CircuitBreaker,
    InMemoryResponseCache,
    RateLimiter,
    backoffMs,
    createProviderRuntime,
    estimateCostUsd,
} from "../../agents/aiVisibility/providers/runtime";
import { ProviderCallError, toProviderError, type ProviderClient } from "../../agents/aiVisibility/providers/types";
import type { VisibilityQuery } from "../../types/aiVisibility";
import { config } from "./helpers";

const query = (id: string, text = `question ${id}`, type: VisibilityQuery["query_type"] = "category"): VisibilityQuery => ({
    query_id: id, template_id: `t_${id}`, query_type: type, text, template_text: text, paraphrased: false,
});

interface FakeOptions { fail?: (call: number, text: string) => Error | null; text?: string }
function fakeClient(id = "gemini", options: FakeOptions = {}): ProviderClient & { calls: string[] } {
    const calls: string[] = [];
    return {
        id,
        calls,
        async call(text) {
            calls.push(text);
            const failure = options.fail?.(calls.length, text);
            if (failure) throw failure;
            return { text: options.text ?? `answer to ${text}`, citations: [], model: "fake", model_version: "fake-1", latency_ms: 5, input_tokens: 100, output_tokens: 200 };
        },
    };
}

function deps(client: ProviderClient, overrides: Partial<DispatchDeps> & { providerConfig?: object; budget?: BudgetGuard } = {}): DispatchDeps {
    const cfg = config({ providers: { [client.id]: { requests_per_minute: 1_000_000, max_retries: 2, backoff_base_ms: 1, concurrency: 2, ...(overrides.providerConfig ?? {}) } } });
    return {
        runId: "run1",
        config: cfg,
        runtime: createProviderRuntime(cfg.providers[client.id]!, Date.now, async () => undefined),
        budget: overrides.budget ?? new BudgetGuard(100, 10_000),
        runCache: new Map(),
        sleep: async () => undefined,
        random: () => 0,
        ...overrides,
    };
}

// ---- primitives ----

test("rate limiter spaces call starts by 60000/rpm", async () => {
    let now = 0;
    const waits: number[] = [];
    const limiter = new RateLimiter(30, () => now, async (ms) => { waits.push(ms); now += ms; });
    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire();
    assert.deepEqual(waits, [2000, 2000]);
});

test("circuit breaker opens after consecutive failures, then allows a trial after the cooldown", () => {
    let now = 0;
    const breaker = new CircuitBreaker(3, 1000, () => now);
    breaker.recordFailure(); breaker.recordFailure();
    assert.equal(breaker.canRequest(), true);
    breaker.recordFailure();
    assert.equal(breaker.canRequest(), false);
    now = 999;
    assert.equal(breaker.canRequest(), false);
    now = 1000;
    assert.equal(breaker.canRequest(), true, "half-open trial");
    breaker.recordFailure();
    assert.equal(breaker.canRequest(), false, "a failed trial re-opens immediately");
    now = 2000;
    breaker.canRequest();
    breaker.recordSuccess();
    breaker.recordFailure(); breaker.recordFailure();
    assert.equal(breaker.canRequest(), true, "a success resets the failure count");
});

test("backoff grows exponentially with jitter", () => {
    assert.equal(backoffMs(0, 1000, () => 0), 1000);
    assert.equal(backoffMs(3, 1000, () => 0), 8000);
    assert.equal(backoffMs(1, 1000, () => 1), 2500);
});

test("errors are classified as retryable or not", () => {
    assert.equal(toProviderError(new Error("[429 Too Many Requests]")).retryable, true);
    assert.equal(toProviderError(new Error("[503 Service Unavailable]")).retryable, true);
    assert.equal(toProviderError(new Error("request timed out")).code, "timeout");
    assert.equal(toProviderError(new Error("[400 Bad Request]")).retryable, false);
    assert.equal(toProviderError(new Error("fetch failed")).retryable, true);
});

test("budget guard stops when the call cap or the cost cap would be exceeded, and remembers it", () => {
    const calls = new BudgetGuard(100, 2);
    assert.equal(calls.reserve(0), true);
    assert.equal(calls.reserve(0), true);
    assert.equal(calls.reserve(0), false);
    assert.equal(calls.stats.cap_hit, true);

    const money = new BudgetGuard(1, 100);
    assert.equal(money.reserve(0.6), true);
    assert.equal(money.reserve(0.6), false);
    money.settle(0.6, 0.1);
    assert.equal(money.reserve(0.6), true, "settling a smaller real cost frees budget");
    assert.equal(estimateCostUsd({ input: 1, output: 2 }, 1_000_000, 500_000), 2);
});

test("response cache entries expire after the TTL", () => {
    let now = 0;
    const cache = new InMemoryResponseCache(1000, () => now);
    cache.set("k", { text: "x", citations: [], model: "m", model_version: "m", latency_ms: 1 });
    assert.equal(cache.get("k")?.text, "x");
    now = 1001;
    assert.equal(cache.get("k"), undefined);
});

// ---- dispatch ----

test("every query gets a response with model, version, timestamps and cost", async () => {
    const client = fakeClient();
    const result = await dispatchProvider(client, [query("a"), query("b")], deps(client));
    assert.equal(result.responses.length, 2);
    const first = result.responses[0]!;
    assert.equal(first.status, "success");
    assert.equal(first.model, "fake");
    assert.equal(first.model_version, "fake-1");
    assert.ok(Date.parse(first.requested_at) <= Date.parse(first.captured_at));
    assert.equal(result.stats.succeeded, 2);
});

test("retryable failures are retried with backoff and then succeed", async () => {
    const client = fakeClient("gemini", { fail: (n) => (n < 3 ? new ProviderCallError("rate limited", "rate_limited", true) : null) });
    const result = await dispatchProvider(client, [query("a")], deps(client));
    assert.equal(client.calls.length, 3);
    assert.equal(result.responses[0]?.status, "success");
});

test("a non-retryable failure is not retried and becomes an error response, never an exception", async () => {
    const client = fakeClient("gemini", { fail: () => new ProviderCallError("bad request", "http_400", false) });
    const result = await dispatchProvider(client, [query("a")], deps(client));
    assert.equal(client.calls.length, 1);
    assert.equal(result.responses[0]?.status, "error");
    assert.equal(result.responses[0]?.error_code, "http_400");
    assert.deepEqual(result.errors.map((e) => e.provider), ["gemini"]);
});

test("the circuit breaker opens after repeated failures and the remaining queries fail fast without calling the provider", async () => {
    const client = fakeClient("gemini", { fail: () => new ProviderCallError("down", "provider_unavailable", false) });
    const queries = Array.from({ length: 10 }, (_, i) => query(`q${i}`));
    const result = await dispatchProvider(client, queries, deps(client, { providerConfig: { breaker_failure_threshold: 3, concurrency: 1 } }));
    assert.equal(client.calls.length, 3);
    assert.equal(result.responses.filter((r) => r.error_code === "circuit_open").length, 7);
});

test("identical queries in one run share one provider call", async () => {
    const client = fakeClient();
    const result = await dispatchProvider(client, [query("a", "same question"), query("b", "Same   question")], deps(client));
    assert.equal(client.calls.length, 1);
    assert.deepEqual(result.responses.map((r) => r.cached), [false, true]);
    assert.equal(result.responses[1]?.cost_usd, 0);
});

test("neutral answers are reused across runs from the cross-run cache, but named queries never are", async () => {
    const cache = new InMemoryResponseCache(60_000);
    const first = fakeClient();
    await dispatchProvider(first, [query("a", "best tool?", "category"), query("b", "tell me about X", "direct")], deps(first, { crossRunCache: cache }));
    const second = fakeClient();
    const result = await dispatchProvider(second, [query("a", "best tool?", "category"), query("b", "tell me about X", "direct")], deps(second, { crossRunCache: cache }));
    assert.deepEqual(second.calls, ["tell me about X"]);
    assert.equal(result.responses[0]?.cached, true);
});

// ---- ACCEPTANCE 8: cost cap ----

test("ACCEPTANCE 8: a low cost cap stops dispatch, reports what was skipped, and keeps the answers already gathered", async () => {
    const client = fakeClient();
    const cfgDeps = deps(client, {
        // About $0.05 reserved per call (700 expected output tokens), $0.02 once settled, against a $0.20 cap.
        providerConfig: { pricing_usd_per_1m_tokens: { input: 70, output: 70 }, concurrency: 1 },
        budget: new BudgetGuard(0.2, 10_000),
    });
    const queries = Array.from({ length: 20 }, (_, i) => query(`q${i}`));
    const result = await dispatchProvider(client, queries, cfgDeps);

    const stats = cfgDeps.budget.stats;
    assert.equal(stats.cap_hit, true);
    assert.ok(result.stats.succeeded > 0 && result.stats.succeeded < 20, `succeeded ${result.stats.succeeded}`);
    assert.equal(result.stats.skipped, 20 - result.stats.succeeded);
    assert.equal(result.responses.filter((r) => r.error_code === "cost_cap").length, result.stats.skipped);
    assert.ok(stats.cost_usd <= 0.2 + 1e-9, `spent ${stats.cost_usd}`);
});

test("the call cap is enforced across providers that share one budget", async () => {
    const budget = new BudgetGuard(100, 5);
    const a = fakeClient("gemini");
    const b = fakeClient("chatgpt");
    const [ra, rb] = await Promise.all([
        dispatchProvider(a, Array.from({ length: 5 }, (_, i) => query(`a${i}`)), deps(a, { budget })),
        dispatchProvider(b, Array.from({ length: 5 }, (_, i) => query(`b${i}`)), deps(b, { budget })),
    ]);
    assert.equal(ra.stats.succeeded + rb.stats.succeeded, 5);
    assert.equal(budget.stats.calls, 5);
});

test("an unknown provider id fails cleanly instead of throwing", async () => {
    const client = fakeClient("mystery");
    const d = deps(client);
    d.config.providers = {};
    const result = await dispatchProvider(client, [query("a")], d);
    assert.equal(result.responses[0]?.error_code, "provider_not_configured");
});

test("a partial provider config is completed from the free-tier defaults, so a new provider cannot crash dispatch", () => {
    const cfg = config({ providers: { chatgpt: { requests_per_minute: 5 } } });
    assert.equal(cfg.providers.chatgpt?.requests_per_minute, 5);
    assert.equal(cfg.providers.chatgpt?.max_retries, 3);
    assert.deepEqual(cfg.providers.chatgpt?.pricing_usd_per_1m_tokens, { input: 0, output: 0 });
    assert.ok(cfg.providers.gemini);
});

test("an unexpected error inside a call stays inside that response", async () => {
    const client: ProviderClient = { id: "gemini", call: async () => { throw new TypeError("boom"); } };
    const d = deps(client);
    d.runtime.limiter.acquire = async () => { throw new Error("limiter exploded"); };
    const result = await dispatchProvider(client, [query("a")], d);
    assert.equal(result.responses[0]?.status, "error");
    assert.equal(result.responses[0]?.error_code, "dispatch_error");
});
