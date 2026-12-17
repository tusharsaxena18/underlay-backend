// Open-weights models served by Groq: the helper model (re-reads, paraphrases, drafts) that saves Gemini quota, and Qwen as a
// second audited model. Offline: chat models are stand-ins or never invoked, so no key or quota is needed.
import assert from "node:assert/strict";
import test from "node:test";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import type { ChatOpenAI } from "@langchain/openai";
import { createAdvisorDeps } from "../../agents/aiVisibility/advisor/graph/deps";
import { runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import { resolveConfig } from "../../agents/aiVisibility/config";
import { createAuditDeps } from "../../agents/aiVisibility/graph/deps";
import { createAuditChat, createGroqProviderClient, openModelFamily, type OpenChat } from "../../agents/aiVisibility/providers/groq";
import { RateLimiter } from "../../agents/aiVisibility/providers/runtime";
import { ProviderCallError, TIMEOUT_CODE, toProviderError, type ProviderClient } from "../../agents/aiVisibility/providers/types";
import { getAdapter } from "../../agents/aiVisibility/tools/parsing/adapters";
import {
    createGroqModel,
    DEFAULT_GROQ_AUDIT_MODEL,
    DEFAULT_GROQ_HELPER_MODEL,
    GROQ_AUDIT_MAX_TOKENS,
    GROQ_BASE_URL,
    GROQ_HELPER_REQUESTS_PER_MINUTE,
    GroqChat,
    retryAfterMs,
    throttled,
} from "../../services/groq";
import { createHelperModel } from "../../services/llm";
import { KNOWN_MODELS } from "../../types/aiVisibility";
import { auditOptions, fakeProvider, FULL_INPUT } from "./harness";

const ENV_KEYS = ["GEMINI_KEY_1", "GROQ_API_KEY", "LLM_HELPER_PROVIDER", "GROQ_HELPER_MODEL", "GROQ_AUDIT_MODEL", "AI_VISIBILITY_OPEN_MODEL", "AI_VISIBILITY_GROUNDED"] as const;
type EnvKey = (typeof ENV_KEYS)[number];

/** Runs fn with exactly these env vars set (the others removed), restoring the real environment afterwards. */
function withEnv<T>(env: Partial<Record<EnvKey, string>>, fn: () => T): T {
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) {
        const value = env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return fn();
    } finally {
        for (const key of ENV_KEYS) {
            const value = saved[key];
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

const FAKE_KEY = "test-key-not-real";
const settingsOf = (model: unknown) => model as ChatOpenAI & { clientConfig?: { baseURL?: string }; caller: { maxRetries: number } };

test("the Groq model points at Groq's OpenAI-compatible endpoint and leaves retries to the caller", () => {
    withEnv({ GROQ_API_KEY: FAKE_KEY }, () => {
        const model = settingsOf(createGroqModel("openai/gpt-oss-20b"));
        assert.equal(model._llmType(), "openai");
        assert.equal(model.model, "openai/gpt-oss-20b");
        assert.equal(model.clientConfig?.baseURL, GROQ_BASE_URL);
        assert.equal(model.temperature, 0.2, "same temperature as the Gemini wrapper, so the helpers behave alike");
        assert.equal(model.caller.maxRetries, 0, "invokeStructured and the audit's rate limiter already retry");
        assert.equal(model.modelKwargs?.reasoning_format, undefined, "gpt-oss models reject reasoning_format");
    });
});

test("Qwen's thinking is hidden, so answers and JSON output carry no <think> block", () => {
    withEnv({ GROQ_API_KEY: FAKE_KEY }, () => {
        assert.equal(settingsOf(createGroqModel("qwen/qwen3.8-27b")).modelKwargs?.reasoning_format, "hidden");
    });
});

test("the Groq model refuses to start without a key, and never echoes the key", () => {
    withEnv({}, () => assert.throws(() => createGroqModel("openai/gpt-oss-20b"), /GROQ_API_KEY/));
    withEnv({ GROQ_API_KEY: FAKE_KEY }, () => {
        const model = createGroqModel("openai/gpt-oss-20b");
        assert.ok(!JSON.stringify(model.toJSON()).includes(FAKE_KEY), "the key is a secret field, not serialised");
    });
});

// Changed on purpose: Qwen's 1,000 output-tokens-a-minute cap made an audit take ~45 minutes, so gpt-oss-120b is the default.
test("defaults: gpt-oss-120b is audited, the helper is a different model so each has its own daily quota", () => {
    assert.equal(DEFAULT_GROQ_AUDIT_MODEL, "openai/gpt-oss-120b");
    assert.notEqual(DEFAULT_GROQ_HELPER_MODEL, DEFAULT_GROQ_AUDIT_MODEL);
});

test("helper model: Gemini by default, Groq only when LLM_HELPER_PROVIDER=groq", () => {
    withEnv({ GEMINI_KEY_1: FAKE_KEY, GROQ_API_KEY: FAKE_KEY }, () => {
        assert.equal(createHelperModel()._llmType(), "rotating-gemini", "unset keeps today's behaviour");
    });
    withEnv({ GEMINI_KEY_1: FAKE_KEY, GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "gemini" }, () => {
        assert.equal(createHelperModel()._llmType(), "rotating-gemini");
    });
    withEnv({ GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq" }, () => {
        const model = settingsOf(createHelperModel("gemini-name-is-ignored"));
        assert.equal(model._llmType(), "openai");
        assert.equal(model.model, DEFAULT_GROQ_HELPER_MODEL);
    });
    withEnv({ GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq", GROQ_HELPER_MODEL: "qwen/qwen3.8-27b" }, () => {
        assert.equal(settingsOf(createHelperModel()).model, "qwen/qwen3.8-27b");
    });
});

test("helper model: a Groq choice without a key fails loudly instead of quietly spending Gemini quota", () => {
    withEnv({ GEMINI_KEY_1: FAKE_KEY, LLM_HELPER_PROVIDER: "groq" }, () => assert.throws(() => createHelperModel(), /GROQ_API_KEY/));
    withEnv({ GEMINI_KEY_1: FAKE_KEY, LLM_HELPER_PROVIDER: "ollama" }, () => assert.throws(() => createHelperModel(), /LLM_HELPER_PROVIDER/));
});

/** A stand-in chat model that records its inputs. */
function fakeChat(content: string, delayMs = 0) {
    const inputs: string[] = [];
    const chat: OpenChat = {
        async invoke(input: string) {
            inputs.push(input);
            if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
            return { content, response_metadata: { model_name: "qwen/qwen3.8-27b-0412" }, usage_metadata: { input_tokens: 12, output_tokens: 34 } };
        },
    };
    return { chat, inputs };
}

test("the Qwen provider records the answer, the served model version and token usage", async () => {
    const { chat, inputs } = fakeChat("Ledgerly and QuickBooks are options.");
    const client = createGroqProviderClient("qwen/qwen3.8-27b", { model: chat });
    assert.equal(client.id, "qwen");

    const result = await client.call("best bookkeeping software for freelancers?", { timeoutMs: 1_000 });
    assert.deepEqual(inputs, ["best bookkeeping software for freelancers?"]);
    assert.equal(result.text, "Ledgerly and QuickBooks are options.");
    assert.deepEqual(result.citations, [], "an ungrounded model has no citation metadata");
    assert.equal(result.model, "qwen/qwen3.8-27b");
    assert.equal(result.model_version, "qwen/qwen3.8-27b-0412");
    assert.equal(result.input_tokens, 12);
    assert.equal(result.output_tokens, 34);
});

test("a leaked <think> block is removed, so reasoning text is never scored as the answer", async () => {
    const { chat } = fakeChat("<think>The user wants Ledgerly? Maybe not.</think>\n\nQuickBooks is the usual pick.");
    const result = await createGroqProviderClient("qwen/qwen3.8-27b", { model: chat }).call("q", { timeoutMs: 1_000 });
    assert.equal(result.text, "QuickBooks is the usual pick.");
});

test("a slow answer becomes a retryable timeout error", async () => {
    const { chat } = fakeChat("late", 200);
    await assert.rejects(
        createGroqProviderClient("qwen/qwen3.8-27b", { model: chat }).call("q", { timeoutMs: 20 }),
        (error: unknown) => error instanceof ProviderCallError && error.code === TIMEOUT_CODE && error.retryable,
    );
});

test("the provider is reported under the model's family, and an unknown family is refused", () => {
    assert.equal(openModelFamily("qwen/qwen3.8-27b"), "qwen");
    assert.equal(openModelFamily("openai/gpt-oss-120b"), "gpt_oss");
    assert.equal(openModelFamily("OpenAI/GPT-OSS-20B"), "gpt_oss");
    const { chat } = fakeChat("x");
    assert.equal(createGroqProviderClient("openai/gpt-oss-120b", { model: chat }).id, "gpt_oss");
    assert.throws(() => createGroqProviderClient("allam-2-7b", { model: chat }), /GROQ_AUDIT_MODEL/,
        "reporting an unlisted model under another family's name would corrupt the per-model results");
});

test("Qwen is a known model with its own conservative limits and the generic answer parsing", () => {
    assert.ok((KNOWN_MODELS as readonly string[]).includes("qwen"));
    assert.ok((KNOWN_MODELS as readonly string[]).includes("gpt_oss"));
    const qwen = resolveConfig().providers.qwen;
    assert.ok(qwen, "a default config entry, so calls are not refused as unconfigured");
    assert.equal(qwen.concurrency, 1);
    assert.ok(qwen.requests_per_minute <= 10, "Groq's free tier allows 10 requests a minute");
    assert.ok(qwen.requests_per_minute * 1_040 <= 8_000, "and 8K tokens a minute, at ~1,040 tokens per measured answer");
    assert.notEqual(getAdapter("qwen"), getAdapter("gemini"), "Gemini's metadata handling does not apply");
    const parsed = getAdapter("qwen").normalize({ response_text: "[QuickBooks](https://quickbooks.intuit.com/) is fine." });
    assert.equal(parsed.text, "QuickBooks is fine.", "a linked product name still reads as a mention");
    assert.deepEqual(parsed.citations.map((c) => c.domain), ["quickbooks.intuit.com"]);
});

test("the open-model provider is off by default and needs both the flag and a Groq key", () => {
    const ids = (env: Partial<Record<EnvKey, string>>) => withEnv(env, () => createAuditDeps({ serp: null }).providers.map((p) => p.id));
    assert.deepEqual(ids({ GEMINI_KEY_1: FAKE_KEY, GROQ_API_KEY: FAKE_KEY }), ["gemini"]);
    assert.deepEqual(ids({ GEMINI_KEY_1: FAKE_KEY, GROQ_API_KEY: FAKE_KEY, AI_VISIBILITY_OPEN_MODEL: "yes" }), ["gemini"], "only the exact value 'true'");
    assert.deepEqual(ids({ GEMINI_KEY_1: FAKE_KEY, AI_VISIBILITY_OPEN_MODEL: "true" }), ["gemini"], "no key, no provider");
    assert.deepEqual(ids({ GEMINI_KEY_1: FAKE_KEY, GROQ_API_KEY: FAKE_KEY, AI_VISIBILITY_OPEN_MODEL: "true" }), ["gemini", "gpt_oss"]);
    assert.deepEqual(ids({ GROQ_API_KEY: FAKE_KEY, AI_VISIBILITY_OPEN_MODEL: "true" }), ["gpt_oss"], "an audit can run on Groq alone");
    assert.deepEqual(ids({ GROQ_API_KEY: FAKE_KEY, AI_VISIBILITY_OPEN_MODEL: "true", GROQ_AUDIT_MODEL: "qwen/qwen3.8-27b" }), ["qwen"], "Qwen is still available");
});

test("with LLM_HELPER_PROVIDER=groq the audit's re-reads and paraphrases and the advisor's drafts work without Gemini keys", () => {
    withEnv({ GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq" }, () => {
        const audit = createAuditDeps({ serp: null });
        assert.notEqual(audit.escalate, null);
        assert.notEqual(audit.paraphrase, null);
        assert.notEqual(createAdvisorDeps().draft, null);
    });
    withEnv({}, () => {
        const audit = createAuditDeps({ serp: null });
        assert.equal(audit.escalate, null, "no keys at all: helpers stay off, as before");
        assert.equal(createAdvisorDeps().draft, null);
    });
});

test("an audit measuring Gemini and Qwen reports each model's mention rate; without Qwen it is null, not 0", async () => {
    const both = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini"), fakeProvider("qwen")] }));
    assert.notEqual(both.status, "failed");
    assert.deepEqual([...both.run_stats.models_queried].sort(), ["gemini", "qwen"]);
    assert.equal(typeof both.findings.metrics.mention_rate_by_model.qwen, "number");

    const geminiOnly = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini")] }));
    assert.equal(geminiOnly.findings.metrics.mention_rate_by_model.qwen, null);
});

// ---------- Free-tier limits found by the first live Canva run ----------
// Re-reads ran unthrottled and hit gpt-oss-20b's 8K tokens a minute; Qwen answers hit a 1,000 output-tokens-a-minute cap.

const RATE_LIMITED = "429 Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7956, Requested 1753. Please try again in 12.8175s. Need more tokens?";
const TOO_LARGE = "429 Request too large for model `qwen/qwen3.8-27b` in organization `org_x` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Requested 1019. The request's expected output tokens exceed the enforced limit; reduce max_tokens";

test("Groq's suggested wait is read from its rate-limit message", () => {
    assert.equal(retryAfterMs(new Error(RATE_LIMITED)), 12_818);
    assert.equal(retryAfterMs(new Error("429 ... Please try again in 1m2.5s.")), 62_500);
    assert.equal(retryAfterMs(new Error("429 ... Please try again in 450ms.")), 450);
    assert.equal(retryAfterMs(new Error(TOO_LARGE)), null, "too large never succeeds by waiting");
    assert.equal(retryAfterMs(new Error("500 internal error")), null);
});

/** A clock-free limiter and sleep that record what they were asked to do. */
function fakeTiming() {
    const sleeps: number[] = [];
    let acquired = 0;
    const limiter = { acquire: async () => { acquired += 1; } };
    return { limiter, sleep: async (ms: number) => { sleeps.push(ms); }, sleeps, acquired: () => acquired };
}

test("a throttled call takes a rate-limiter slot each time, and waits out a 429 before trying again", async () => {
    const timing = fakeTiming();
    let calls = 0;
    const result = await throttled(async () => {
        calls += 1;
        if (calls === 1) throw new Error(RATE_LIMITED);
        return "ok";
    }, timing);
    assert.equal(result, "ok");
    assert.equal(calls, 2);
    assert.equal(timing.acquired(), 2, "the retry also waits for a slot");
    assert.equal(timing.sleeps.length, 1);
    assert.ok(timing.sleeps[0]! >= 12_818 && timing.sleeps[0]! <= 14_000, "Groq's wait plus a small margin");
});

test("a throttled call does not retry what waiting cannot fix, and gives up after a few waits", async () => {
    const timing = fakeTiming();
    let calls = 0;
    await assert.rejects(throttled(async () => { calls += 1; throw new Error(TOO_LARGE); }, timing), /Request too large/);
    assert.equal(calls, 1);
    assert.deepEqual(timing.sleeps, []);

    calls = 0;
    await assert.rejects(throttled(async () => { calls += 1; throw new Error(RATE_LIMITED); }, timing), /Rate limit/);
    assert.equal(calls, 3, "at most two waits, so a stuck quota fails the call instead of hanging the audit");
    assert.equal(timing.sleeps.length, 2);

    const slow = fakeTiming();
    await assert.rejects(throttled(async () => { throw new Error("429 ... Please try again in 9m0s."); }, slow), /9m0s/);
    assert.deepEqual(slow.sleeps, [], "a wait beyond a minute means the daily quota is gone: fail now");
});

/** Replaces the HTTP layer under a GroqChat so its own _generate (the throttle) runs for real. */
function stubCompletions(model: GroqChat, generate: () => Promise<ChatResult>): void {
    Object.assign((model as unknown as { completions: object }).completions, { _generate: generate });
}

const reply = (text: string): ChatResult => ({ generations: [{ text, message: new AIMessage(text) }] });

test("every request a throttled Groq model makes, plain or structured, goes through its limiter", async () => {
    await withEnv({ GROQ_API_KEY: FAKE_KEY }, async () => {
        const timing = fakeTiming();
        const model = createGroqModel("openai/gpt-oss-20b", { throttle: timing });
        let http = 0;
        stubCompletions(model, async () => {
            http += 1;
            if (http === 1) throw new Error(RATE_LIMITED);
            return reply("fine");
        });
        const answer = await model.invoke([new HumanMessage("hi")]);
        assert.equal(answer.content, "fine");
        assert.equal(http, 2);
        assert.equal(timing.acquired(), 2);
        assert.equal(timing.sleeps.length, 1);
    });
});

test("helper models on Groq are throttled to fit the token limit, and share one limiter per model", () => {
    assert.ok(GROQ_HELPER_REQUESTS_PER_MINUTE * 1_753 <= 8_000, "a re-read used ~1,750 tokens against 8K tokens a minute");
    withEnv({ GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq" }, () => {
        const first = createHelperModel();
        const second = createHelperModel();
        assert.ok(first instanceof GroqChat && second instanceof GroqChat);
        assert.ok(first.throttle, "helpers are throttled");
        assert.equal(first.throttle?.limiter, second.throttle?.limiter, "re-reads, paraphrases and drafts in one process share the model's quota");
        assert.ok(first.throttle?.limiter instanceof RateLimiter);
    });
    withEnv({ GROQ_API_KEY: FAKE_KEY }, () => {
        assert.equal(createGroqModel("openai/gpt-oss-20b").throttle, null, "unthrottled unless asked: the audit's dispatcher limits measured calls itself");
    });
});

test("audited Qwen answers are capped below the 1,000 output-tokens-a-minute limit, and spaced to fit it", () => {
    withEnv({ GROQ_API_KEY: FAKE_KEY }, () => {
        assert.equal(settingsOf(createAuditChat("qwen/qwen3.8-27b")).maxTokens, GROQ_AUDIT_MAX_TOKENS);
        assert.equal(settingsOf(createAuditChat("openai/gpt-oss-120b")).maxTokens, undefined, "gpt-oss has no output cap: its answers are never cut short");
    });
    assert.ok(GROQ_AUDIT_MAX_TOKENS < 1_000);
    const qwen = resolveConfig().providers.qwen;
    assert.ok(qwen);
    assert.ok(qwen.requests_per_minute * GROQ_AUDIT_MAX_TOKENS <= 1_000, "one capped answer a minute");
    assert.ok(qwen.backoff_base_ms >= 15_000, "a retry waits for the per-minute window instead of failing again at once");
});

test("audited gpt-oss is spaced to fit 8K tokens a minute at its measured answer length", () => {
    const gptOss = resolveConfig().providers.gpt_oss;
    assert.ok(gptOss, "a default config entry, so calls are not refused as unconfigured");
    assert.equal(gptOss.concurrency, 1);
    assert.ok(gptOss.requests_per_minute * 2_360 <= 8_000, "a live answer used ~2,360 tokens");
    assert.ok(gptOss.backoff_base_ms >= 15_000, "a retry waits for the per-minute window");
});

test("an oversized request is a permanent failure, so it is not retried into the circuit breaker", () => {
    const failure = toProviderError(new Error(TOO_LARGE));
    assert.equal(failure.code, "request_too_large");
    assert.equal(failure.retryable, false);
    assert.equal(toProviderError(new Error(RATE_LIMITED)).retryable, true, "an ordinary rate limit is still retried");
});

test("an answer cut off at the cap is marked truncated; a finished one is not", async () => {
    const chat = (finish: string): OpenChat => ({
        invoke: async () => ({ content: "Canva is a design tool", response_metadata: { model_name: "qwen/qwen3.8-27b", finish_reason: finish } }),
    });
    const client = (finish: string) => createGroqProviderClient("qwen/qwen3.8-27b", { model: chat(finish) });
    assert.equal((await client("length").call("q", { timeoutMs: 1_000 })).truncated, true);
    assert.equal((await client("stop").call("q", { timeoutMs: 1_000 })).truncated, undefined);
});

test("truncated answers are kept in the raw record and disclosed in the report's limitations", async () => {
    const base = fakeProvider("qwen");
    let calls = 0;
    const cutOff: ProviderClient = {
        id: "qwen",
        async call(text, options) {
            // Numbered before the await: calls run concurrently, so the counter moves on while this one is answered.
            const n = (calls += 1);
            const result = await base.call(text, options);
            return n <= 2 ? { ...result, truncated: true } : result;
        },
    };
    const options = auditOptions({ providers: [fakeProvider("gemini"), cutOff] });
    const output = await runVisibilityAudit(FULL_INPUT, options);
    const raw = (await options.store.getRawResponses(output.run_id)) ?? [];
    assert.equal(raw.filter((r) => r.truncated === true).length, 2);
    assert.ok(raw.filter((r) => r.provider === "gemini").every((r) => r.truncated === undefined), "the field appears only when true");
    assert.ok(output.limitations.some((l) => /2 answer\(s\) from qwen were cut off/.test(l)), output.limitations.join(" | "));

    const clean = await runVisibilityAudit(FULL_INPUT, auditOptions({ providers: [fakeProvider("gemini")] }));
    assert.ok(!clean.limitations.some((l) => /cut off/.test(l)));
});

// ---------- One Groq model in both roles ----------
// The helper throttle and the audit's dispatcher each limit their own calls; on one model they would share a quota unseen.

test("an audit refuses to start when Groq's helper and audited model are the same model", () => {
    const build = (env: Partial<Record<EnvKey, string>>) => withEnv(env, () => createAuditDeps({ serp: null }));
    const both = { GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq", AI_VISIBILITY_OPEN_MODEL: "true" } as const;

    assert.throws(() => build({ ...both, GROQ_HELPER_MODEL: DEFAULT_GROQ_AUDIT_MODEL }), /GROQ_HELPER_MODEL.*GROQ_AUDIT_MODEL/s);
    assert.throws(() => build({ ...both, GROQ_HELPER_MODEL: "QWEN/qwen3.8-27b ", GROQ_AUDIT_MODEL: "qwen/qwen3.8-27b" }), /same model/,
        "names differing only in case or spaces are the same model");
    assert.throws(() => build({ ...both, GROQ_HELPER_MODEL: "qwen/qwen-custom", GROQ_AUDIT_MODEL: "qwen/qwen-custom" }), /same model/);
});

test("the same-model check stays out of the way whenever the quotas cannot collide", () => {
    const ids = (env: Partial<Record<EnvKey, string>>) => withEnv(env, () => createAuditDeps({ serp: null }).providers.map((p) => p.id));
    const both = { GROQ_API_KEY: FAKE_KEY, LLM_HELPER_PROVIDER: "groq", AI_VISIBILITY_OPEN_MODEL: "true" } as const;

    assert.deepEqual(ids(both), ["gpt_oss"], "the defaults are two different models");
    assert.deepEqual(ids({ ...both, GROQ_HELPER_MODEL: "qwen/qwen-other" }), ["gpt_oss"]);
    assert.deepEqual(ids({ ...both, LLM_HELPER_PROVIDER: "gemini", GEMINI_KEY_1: FAKE_KEY, GROQ_HELPER_MODEL: DEFAULT_GROQ_AUDIT_MODEL }), ["gemini", "gpt_oss"],
        "helpers on Gemini: GROQ_HELPER_MODEL is unused");
    assert.deepEqual(ids({ ...both, AI_VISIBILITY_OPEN_MODEL: "false", GROQ_HELPER_MODEL: DEFAULT_GROQ_AUDIT_MODEL }), [], "Qwen not audited");
    withEnv({ ...both, GROQ_HELPER_MODEL: DEFAULT_GROQ_AUDIT_MODEL }, () => {
        assert.doesNotThrow(() => createAuditDeps({ serp: null, providers: [fakeProvider("qwen")] }), "injected providers: no Groq audit model");
    });
});
