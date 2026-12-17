// What chat-model providers share: reading an answer's text and token usage, and enforcing the call timeout.
import { ProviderCallError, TIMEOUT_CODE } from "./types";

export interface ChatAnswer {
    content: unknown;
    response_metadata?: Record<string, unknown> | undefined;
    usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown } | undefined;
}

export function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("");
    }
    return "";
}

export function usageOf(message: ChatAnswer): { input?: number; output?: number } {
    const usage = message.usage_metadata;
    return {
        ...(typeof usage?.input_tokens === "number" ? { input: usage.input_tokens } : {}),
        ...(typeof usage?.output_tokens === "number" ? { output: usage.output_tokens } : {}),
    };
}

/** The model version the API reports serving, which can differ from the requested name; that name otherwise. */
export function servedVersion(metadata: Record<string, unknown> | undefined, requested: string): string {
    const reported: unknown = metadata?.model_version ?? metadata?.modelVersion ?? metadata?.model_name;
    return typeof reported === "string" ? reported : requested;
}

/** Chat models here do not all forward abort signals, so the timeout is enforced by racing the call. */
export async function answerWithin(call: Promise<ChatAnswer>, timeoutMs: number, label: string): Promise<ChatAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            call,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new ProviderCallError(`${label} call timed out after ${timeoutMs}ms`, TIMEOUT_CODE, true)), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
