// An open-weights model (gpt-oss or Qwen, served by Groq) audited next to Gemini. It answers from training data alone: no search tool.
import { createGroqModel, DEFAULT_GROQ_AUDIT_MODEL, GROQ_AUDIT_MAX_TOKENS, type GroqChat } from "../../../services/groq";
import { answerWithin, servedVersion, textOf, usageOf, type ChatAnswer } from "./chat";
import { toProviderError, type ProviderCallOptions, type ProviderCallResult, type ProviderClient } from "./types";

// Results are reported under the model family, like "gemini", so they compare across runs whatever the exact version.
const FAMILIES: { pattern: RegExp; id: string }[] = [
    { pattern: /gpt-oss/i, id: "gpt_oss" },
    { pattern: /qwen/i, id: "qwen" },
];

/** The provider id a Groq model is reported under; throws for a family the report does not know. */
export function openModelFamily(modelName: string): string {
    const family = FAMILIES.find((f) => f.pattern.test(modelName));
    // Reporting another family's answers under a known name would silently corrupt the per-model results.
    if (!family) throw new Error(`GROQ_AUDIT_MODEL must be a gpt-oss or Qwen model, the families the report knows; got "${modelName}"`);
    return family.id;
}

/** The slice of a chat model this provider uses, so tests can stand in for Groq. */
export interface OpenChat {
    invoke(input: string): Promise<ChatAnswer>;
}

export interface GroqProviderOptions {
    model?: OpenChat;
}

// Reasoning models can leak their thinking into the content when the API's reasoning_format is not honoured; it must never
// be scored as the answer (it names products the answer itself may not recommend).
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
const withoutThinking = (text: string): string => text.replace(THINK_BLOCK, "").trim();

/**
 * The audited model, unthrottled because the audit's dispatcher spaces calls. Only Qwen is capped (GROQ_AUDIT_MAX_TOKENS), for
 * its 1,000 output-tokens-a-minute limit; gpt-oss has no output limit, so its answers are never cut short.
 */
export function createAuditChat(modelName: string): GroqChat {
    return createGroqModel(modelName, openModelFamily(modelName) === "qwen" ? { maxTokens: GROQ_AUDIT_MAX_TOKENS } : {});
}

export function createGroqProviderClient(
    modelName: string = process.env.GROQ_AUDIT_MODEL || DEFAULT_GROQ_AUDIT_MODEL,
    options: GroqProviderOptions = {},
): ProviderClient {
    const id = openModelFamily(modelName);
    const chat: OpenChat = options.model ?? createAuditChat(modelName);

    return {
        id,
        async call(query: string, callOptions: ProviderCallOptions): Promise<ProviderCallResult> {
            const started = Date.now();
            try {
                const message = await answerWithin(chat.invoke(query), callOptions.timeoutMs, id);
                const usage = usageOf(message);
                // "length" means the answer hit the max_tokens cap; mentions it would have made later are missing.
                const truncated = message.response_metadata?.finish_reason === "length";
                return {
                    text: withoutThinking(textOf(message.content)),
                    citations: [],
                    model: modelName,
                    model_version: servedVersion(message.response_metadata, modelName),
                    latency_ms: Date.now() - started,
                    input_tokens: usage.input,
                    output_tokens: usage.output,
                    ...(truncated ? { truncated: true } : {}),
                };
            } catch (error) {
                throw toProviderError(error);
            }
        },
    };
}
