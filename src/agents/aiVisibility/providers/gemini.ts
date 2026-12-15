// src\agents\aiVisibility\providers\gemini.ts
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../../services/gemini";
import { ProviderCallError, TIMEOUT_CODE, toProviderError, type ProviderCallOptions, type ProviderCallResult, type ProviderClient } from "./types";

function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("");
    }
    return "";
}

function usageOf(message: unknown): { input?: number; output?: number } {
    const usage = (message as { usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown } }).usage_metadata;
    return {
        ...(typeof usage?.input_tokens === "number" ? { input: usage.input_tokens } : {}),
        ...(typeof usage?.output_tokens === "number" ? { output: usage.output_tokens } : {}),
    };
}

function citationsOf(metadata: Record<string, unknown> | undefined): string[] {
    const chunks = (metadata?.groundingMetadata as { groundingChunks?: { web?: { uri?: unknown } }[] } | undefined)?.groundingChunks;
    return (chunks ?? []).map((chunk) => chunk.web?.uri).filter((uri): uri is string => typeof uri === "string");
}

/**
 * Gemini through the shared rotating-key model. The model name is explicit so it is recorded with every answer. It comes from
 * AI_VISIBILITY_MODEL (default: the shared flash-lite model), not from GEMINI_MODEL, which other code in this repo uses for other purposes.
 */
export function createGeminiProviderClient(modelName: string = process.env.AI_VISIBILITY_MODEL ?? DEFAULT_GEMINI_MODEL): ProviderClient {
    const model = createGeminiModel(modelName);
    return {
        id: "gemini",
        async call(query: string, options: ProviderCallOptions): Promise<ProviderCallResult> {
            const started = Date.now();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                // The shared model does not forward abort signals, so the timeout is enforced by racing it.
                const message = await Promise.race([
                    model.invoke(query),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new ProviderCallError(`gemini call timed out after ${options.timeoutMs}ms`, TIMEOUT_CODE, true)), options.timeoutMs);
                    }),
                ]);
                const metadata = message.response_metadata;
                const usage = usageOf(message);
                const reported: unknown = metadata?.model_version ?? metadata?.modelVersion ?? metadata?.model_name;
                const version = typeof reported === "string" ? reported : undefined;
                return {
                    text: textOf(message.content),
                    citations: citationsOf(metadata),
                    model: modelName,
                    model_version: version ?? modelName,
                    latency_ms: Date.now() - started,
                    input_tokens: usage.input,
                    output_tokens: usage.output,
                };
            } catch (error) {
                throw toProviderError(error);
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
