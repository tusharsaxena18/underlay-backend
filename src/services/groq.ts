// Open-weights models (Qwen, OpenAI's gpt-oss) served free by Groq through its OpenAI-compatible API. Used to take helper
// work off the Gemini free tier and to audit an open model next to Gemini.
import type { BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatResult } from "@langchain/core/outputs";
import { ChatOpenAI, type ChatOpenAIFields } from "@langchain/openai";
import { RateLimiter, realSleep, type Sleep } from "../agents/aiVisibility/providers/runtime";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

// Groq's free limits are per model (10 requests a minute, 100 a day, 8K tokens a minute), so helpers and the audited model
// use different models and do not compete for one quota. Groq retired its Llama models in 2026; these are its current open-weights models.
export const DEFAULT_GROQ_HELPER_MODEL = "openai/gpt-oss-20b";
// gpt-oss-120b rather than Qwen: Qwen's free tier also caps output at 1,000 tokens a minute, which made an audit take ~45 minutes.
export const DEFAULT_GROQ_AUDIT_MODEL = "openai/gpt-oss-120b";

/** A parse re-read used ~1,750 tokens in the live Canva run, so 4 a minute stays under the 8K tokens-a-minute limit. */
export const GROQ_HELPER_REQUESTS_PER_MINUTE = 4;

/**
 * Qwen's free tier also caps output at 1,000 tokens a minute, and Groq refuses a request whose expected output (max_tokens)
 * exceeds it. Answers ran ~1,000–1,200 tokens, so they are capped below the limit; a cut-off answer is marked truncated.
 */
export const GROQ_AUDIT_MAX_TOKENS = 900;

// A suggested wait longer than this means the daily quota is spent, not the per-minute one: fail now instead of hanging.
const MAX_WAIT_MS = 60_000;
const MAX_RATE_LIMIT_WAITS = 2;
// Groq's suggestion is exact; a little extra avoids landing a hair before the window reopens.
const WAIT_MARGIN_MS = 500;

const TRY_AGAIN = /try again in (?:(\d+)m)?(?:([\d.]+)s|([\d.]+)ms)/i;

/** The wait Groq suggests in a 429 message ("Please try again in 12.8s"), or null when waiting cannot help. */
export function retryAfterMs(error: unknown): number | null {
    const message = error instanceof Error ? error.message : String(error);
    const match = TRY_AGAIN.exec(message);
    if (!match) return null;
    const minutes = Number(match[1] ?? 0);
    const ms = match[3] !== undefined ? Number(match[3]) : Number(match[2] ?? 0) * 1_000;
    return Math.round(minutes * 60_000 + ms);
}

export interface GroqThrottle {
    limiter: Pick<RateLimiter, "acquire">;
    sleep: Sleep;
}

/** Runs one request in a rate-limiter slot; on a 429 that names a short wait, waits it out and tries again. */
export async function throttled<T>(request: () => Promise<T>, throttle: GroqThrottle): Promise<T> {
    for (let waits = 0; ; waits += 1) {
        await throttle.limiter.acquire();
        try {
            return await request();
        } catch (error) {
            const wait = retryAfterMs(error);
            if (wait === null || wait > MAX_WAIT_MS || waits >= MAX_RATE_LIMIT_WAITS) throw error;
            await throttle.sleep(wait + WAIT_MARGIN_MS);
        }
    }
}

/**
 * ChatOpenAI with an optional per-model throttle. Plain and structured (tool-calling) requests both end in _generate, so
 * throttling there covers every request the model makes.
 */
export class GroqChat extends ChatOpenAI {
    constructor(fields: ChatOpenAIFields, readonly throttle: GroqThrottle | null) {
        super(fields);
    }

    override async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"], runManager?: CallbackManagerForLLMRun): Promise<ChatResult> {
        if (!this.throttle) return super._generate(messages, options, runManager);
        return throttled(() => super._generate(messages, options, runManager), this.throttle);
    }
}

// One limiter per model for the whole process: re-reads, paraphrases and drafts all spend the same per-model quota.
const sharedLimiters = new Map<string, RateLimiter>();

/** The process-wide throttle for helper calls to this model. */
export function helperThrottle(modelName: string): GroqThrottle {
    let limiter = sharedLimiters.get(modelName);
    if (!limiter) {
        limiter = new RateLimiter(GROQ_HELPER_REQUESTS_PER_MINUTE);
        sharedLimiters.set(modelName, limiter);
    }
    return { limiter, sleep: realSleep };
}

export const hasGroqKey = (): boolean => Boolean(process.env.GROQ_API_KEY);

const isQwen = (modelName: string): boolean => /qwen/i.test(modelName);

export interface GroqModelOptions {
    /** Caps the answer length (max_tokens). */
    maxTokens?: number;
    /** Throttles every request; omitted when the caller limits requests itself (the audit's dispatcher). */
    throttle?: GroqThrottle;
}

export function createGroqModel(modelName: string, options: GroqModelOptions = {}): GroqChat {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) throw new Error("GROQ_API_KEY is not set: create a free key at console.groq.com to use Groq models.");
    return new GroqChat({
        model: modelName,
        apiKey,
        configuration: { baseURL: GROQ_BASE_URL },
        temperature: 0.2,
        // Retries belong to the throttle, invokeStructured and the audit's dispatcher; retrying here too would multiply calls on a 429.
        maxRetries: 0,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        // Qwen 3 thinks aloud in a <think> block unless told not to, which would pollute answers and break JSON output.
        // gpt-oss models reject this parameter, so it is sent only to Qwen.
        ...(isQwen(modelName) ? { modelKwargs: { reasoning_format: "hidden" } } : {}),
    }, options.throttle ?? null);
}
