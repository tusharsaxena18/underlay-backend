import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, type MessageContent } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import type { z } from "zod";

export interface StructuredCallOptions {
    timeoutMs: number;
    attempts: number;
}

const DEFAULTS: StructuredCallOptions = { timeoutMs: 90_000, attempts: 3 };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNullSchema = (v: unknown): boolean => isRecord(v) && v.type === "null";

/**
 * Rewrites JSON Schema nullability into Gemini's OpenAPI-style form. zod emits `type: ["number", "null"]`
 * or `anyOf: [X, { type: "null" }]`, which Gemini's response_schema rejects with a 400; it expects
 * a single `type` plus `nullable: true`.
 */
export function toGeminiSchema(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(toGeminiSchema);
    if (!isRecord(node)) return node;

    if (Array.isArray(node.anyOf)) {
        const nonNull = node.anyOf.filter((s) => !isNullSchema(s));
        if (nonNull.length === 1 && nonNull.length < node.anyOf.length && isRecord(nonNull[0])) {
            const { anyOf: _anyOf, ...rest } = node;
            return toGeminiSchema({ ...rest, ...nonNull[0], nullable: true });
        }
    }

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) out[key] = toGeminiSchema(value);

    if (Array.isArray(node.type)) {
        const types = node.type.filter((t) => t !== "null");
        if (types.length === 1) {
            out.type = types[0];
            if (types.length < node.type.length) out.nullable = true;
        }
    }
    return out;
}

// _llmType of the shared rotating-key wrapper and of LangChain's own Gemini class.
const GEMINI_LLM_TYPES = new Set(["rotating-gemini", "googlegenerativeai"]);
export const isGeminiModel = (model: BaseChatModel): boolean => GEMINI_LLM_TYPES.has(model._llmType());

/**
 * One LLM call with structured output, validated with zod. Schema failures are retried along with
 * transport errors, and the shared Gemini model rotates keys per call, so a retry also tries another key.
 * Extra models are fallbacks, tried in order once the previous one has used up its retries
 * (e.g. a stronger free-tier model whose daily quota is exhausted).
 */
export async function invokeStructured<S extends z.ZodType>(
    models: BaseChatModel | [BaseChatModel, ...BaseChatModel[]],
    schema: S,
    name: string,
    content: MessageContent,
    options: Partial<StructuredCallOptions> = {},
): Promise<z.infer<S>> {
    const { timeoutMs, attempts } = { ...DEFAULTS, ...options };
    const geminiSchema = toGeminiSchema(toJsonSchema(schema)) as Record<string, unknown>;
    // Gemini's response_schema needs its own JSON Schema dialect; OpenAI-compatible APIs (Groq) take the zod schema as a
    // tool definition, which open models follow more reliably than JSON mode.
    const structured = (model: BaseChatModel) => isGeminiModel(model)
        ? model.withStructuredOutput(geminiSchema, { name })
        : model.withStructuredOutput(schema, { name, method: "functionCalling" });
    const chainFor = (model: BaseChatModel) => structured(model)
        // The provider only parses JSON for a plain schema, so validation against the zod schema happens here.
        .pipe(RunnableLambda.from((raw: unknown): z.infer<S> => schema.parse(raw)))
        .withRetry({ stopAfterAttempt: attempts });

    const messages = [new HumanMessage({ content })];
    let lastError: unknown;
    // Models are tried in order, each with its own timeout covering its retries, so a slow primary
    // cannot use up the fallback's time.
    for (const model of Array.isArray(models) ? models : [models]) {
        try {
            return await withTimeout(chainFor(model).invoke(messages, { runName: name }), timeoutMs, name);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

/**
 * The rotating Gemini model does not forward LangChain's config to the real request, so a
 * RunnableConfig timeout never fires on live calls; the race enforces it regardless.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
