// src\agents\aiVisibility\providers\gemini.ts
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../../services/gemini";
import { ProviderCallError, TIMEOUT_CODE, toProviderError, type ProviderCallOptions, type ProviderCallResult, type ProviderClient } from "./types";

/** Provider id of Gemini answering with Google Search, measured next to the plain (training-data) Gemini. */
export const GROUNDED_PROVIDER_ID = "gemini_grounded";

interface ChatAnswer {
    content: unknown;
    response_metadata?: Record<string, unknown>;
}

/** The slice of a chat model this provider uses, so tests can stand in for Gemini. */
export interface GeminiChat {
    invoke(input: string): Promise<ChatAnswer>;
    bindTools?(tools: BindToolsInput[]): { invoke(input: string): Promise<ChatAnswer> };
}

export interface GeminiProviderOptions {
    /** Answer with Google Search (Gemini 2.0+ `googleSearch` tool) and report as GROUNDED_PROVIDER_ID. */
    grounded?: boolean;
    /** Defaults to the shared rotating-key Gemini model. */
    model?: GeminiChat;
}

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

type GroundingChunk = { web?: { uri?: unknown; title?: unknown } };
const chunksOf = (metadata: Record<string, unknown> | undefined): GroundingChunk[] =>
    (metadata?.groundingMetadata as { groundingChunks?: GroundingChunk[] } | undefined)?.groundingChunks ?? [];

function citationsOf(metadata: Record<string, unknown> | undefined): string[] {
    return chunksOf(metadata).map((chunk) => chunk.web?.uri).filter((uri): uri is string => typeof uri === "string");
}

const REDIRECT_HOST = "vertexaisearch.cloud.google.com";
const DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

/**
 * Grounded answers cite opaque Google redirect URLs, which say nothing about the source (the parsing adapter drops them).
 * Gemini puts the source's domain in the chunk title, so a redirect is replaced by that domain when the title is one.
 */
export function groundedCitationsOf(metadata: Record<string, unknown> | undefined): string[] {
    const out = new Set<string>();
    for (const chunk of chunksOf(metadata)) {
        const uri = chunk.web?.uri;
        const title = chunk.web?.title;
        if (typeof uri !== "string") continue;
        let host: string;
        try {
            host = new URL(uri).hostname;
        } catch {
            continue;
        }
        if (host !== REDIRECT_HOST) out.add(uri);
        else if (typeof title === "string" && DOMAIN.test(title.trim())) out.add(`https://${title.trim().toLowerCase()}/`);
    }
    return [...out];
}

/**
 * Gemini through the shared rotating-key model. The model name is explicit so it is recorded with every answer. It comes from
 * AI_VISIBILITY_MODEL (default: the shared flash-lite model), not from GEMINI_MODEL, which other code in this repo uses for other purposes.
 */
export function createGeminiProviderClient(
    modelName: string = process.env.AI_VISIBILITY_MODEL ?? DEFAULT_GEMINI_MODEL,
    options: GeminiProviderOptions = {},
): ProviderClient {
    const chat: GeminiChat = options.model ?? createGeminiModel(modelName);
    const grounded = options.grounded === true;
    if (grounded && !chat.bindTools) throw new Error("grounded Gemini needs a chat model that supports tools");
    const answerer = grounded && chat.bindTools ? chat.bindTools([{ googleSearch: {} }]) : chat;

    return {
        id: grounded ? GROUNDED_PROVIDER_ID : "gemini",
        async call(query: string, callOptions: ProviderCallOptions): Promise<ProviderCallResult> {
            const started = Date.now();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                // The shared model does not forward abort signals, so the timeout is enforced by racing it.
                const message = await Promise.race([
                    answerer.invoke(query),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new ProviderCallError(`gemini call timed out after ${callOptions.timeoutMs}ms`, TIMEOUT_CODE, true)), callOptions.timeoutMs);
                    }),
                ]);
                const metadata = message.response_metadata;
                const usage = usageOf(message);
                const reported: unknown = metadata?.model_version ?? metadata?.modelVersion ?? metadata?.model_name;
                const version = typeof reported === "string" ? reported : undefined;
                return {
                    text: textOf(message.content),
                    citations: grounded ? groundedCitationsOf(metadata) : citationsOf(metadata),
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
