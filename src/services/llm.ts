// The model for helper work (re-reading ambiguous answers, paraphrasing queries, drafting advice), chosen by
// LLM_HELPER_PROVIDER so this work can move off the Gemini free tier and leave its quota for the measured calls.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { createGeminiModel } from "./gemini";
import { createGroqModel, DEFAULT_GROQ_HELPER_MODEL, helperThrottle } from "./groq";

const HELPER_PROVIDERS = ["gemini", "groq"] as const;

/** The Groq model helpers use, or null when helpers are not on Groq. */
export function groqHelperModelName(): string | null {
    return process.env.LLM_HELPER_PROVIDER === "groq" ? process.env.GROQ_HELPER_MODEL || DEFAULT_GROQ_HELPER_MODEL : null;
}

/**
 * geminiModelName applies only on the Gemini path; Groq uses GROQ_HELPER_MODEL. A Groq choice without a key throws rather
 * than falling back to Gemini, because a silent fallback would spend the quota the setting exists to save.
 */
export function createHelperModel(geminiModelName?: string): BaseChatModel {
    const provider = process.env.LLM_HELPER_PROVIDER || "gemini";
    const modelName = groqHelperModelName();
    if (modelName !== null) {
        // Re-reads run several at once; unthrottled they burst through Groq's per-minute token limit and fail.
        return createGroqModel(modelName, { throttle: helperThrottle(modelName) });
    }
    if (provider === "gemini") return createGeminiModel(geminiModelName || undefined);
    throw new Error(`LLM_HELPER_PROVIDER must be one of ${HELPER_PROVIDERS.join(", ")}; got "${provider}".`);
}

/**
 * Whether helpers should be built. Without Gemini keys and with no other provider chosen they stay off, as before; a
 * non-Gemini choice always counts, so a missing Groq key surfaces as createHelperModel's error instead of helpers going quiet.
 */
export function helperModelWanted(hasGeminiKeys: boolean): boolean {
    return (process.env.LLM_HELPER_PROVIDER || "gemini") !== "gemini" || hasGeminiKeys;
}
