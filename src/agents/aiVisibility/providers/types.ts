// src\agents\aiVisibility\providers\types.ts
export interface ProviderCallResult {
    text: string;
    citations: string[];
    /** Model name as configured. */
    model: string;
    /** Version the provider reports for the answer, when it reports one; otherwise the configured model. */
    model_version: string;
    latency_ms: number;
    input_tokens?: number | undefined;
    output_tokens?: number | undefined;
}

export interface ProviderCallOptions {
    timeoutMs: number;
}

/** One AI platform being audited. Adding ChatGPT, Claude, Perplexity or Grok means implementing this and a parse adapter. */
export interface ProviderClient {
    id: string;
    call(query: string, options: ProviderCallOptions): Promise<ProviderCallResult>;
}

export class ProviderCallError extends Error {
    constructor(
        message: string,
        readonly code: string,
        /** Whether trying the same call again could succeed (rate limits, overloads, timeouts, network). */
        readonly retryable: boolean,
    ) {
        super(message);
        this.name = "ProviderCallError";
    }
}

export const TIMEOUT_CODE = "timeout";

/** Classifies an unknown thrown value so callers can decide whether to retry. */
export function toProviderError(error: unknown): ProviderCallError {
    if (error instanceof ProviderCallError) return error;
    const message = error instanceof Error ? error.message : String(error);
    const status = message.match(/\b(4\d{2}|5\d{2})\b/)?.[1];
    if (/timed? ?out|timeout|aborted/i.test(message)) return new ProviderCallError(message, TIMEOUT_CODE, true);
    if (status === "429") return new ProviderCallError(message, "rate_limited", true);
    if (status?.startsWith("5")) return new ProviderCallError(message, "provider_unavailable", true);
    if (status) return new ProviderCallError(message, `http_${status}`, false);
    if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network/i.test(message)) return new ProviderCallError(message, "network", true);
    return new ProviderCallError(message, "provider_error", false);
}
