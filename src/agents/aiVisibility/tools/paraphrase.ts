// src\agents\aiVisibility\tools\paraphrase.ts
// Makes template questions sound natural. A paraphrase is only accepted if it still asks the same neutral question:
// discovery queries must not gain the startup's name, and named queries must keep their names. Otherwise the template stands.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { z } from "zod";
import type { VisibilityQuery } from "../../../types/aiVisibility";
import { invokeStructured } from "../../../services/structuredLlm";
import { findNameMatches } from "./parsing/mentions";

const CHUNK_SIZE = 20;
const MIN_CHARS = 10;
const MAX_CHARS = 300;

const ParaphraseSchema = z.object({ paraphrases: z.array(z.object({ id: z.string(), text: z.string() })) });

export interface ParaphraseRequest {
    id: string;
    text: string;
}
export type ParaphraseFn = (requests: ParaphraseRequest[]) => Promise<{ id: string; text: string }[]>;

function containsName(text: string, name: string): boolean {
    return findNameMatches(text, [name]).some((m) => m.exact) || text.toLowerCase().includes(name.toLowerCase());
}

/** Returns a reason when the paraphrase is not acceptable, or null when it is. */
export function rejectParaphrase(query: VisibilityQuery, candidate: string, startupName: string): string | null {
    const text = candidate.trim();
    if (text.length < MIN_CHARS || text.length > MAX_CHARS) return "length";
    if (/\n/.test(text)) return "multi-line";
    const named = query.query_type === "direct" || query.query_type === "comparison";
    if (named && !containsName(text, startupName)) return "dropped the startup name";
    if (!named && containsName(text, startupName)) return "added the startup name to a neutral query";
    if (query.target_competitor && !containsName(text, query.target_competitor)) return "dropped the competitor name";
    return null;
}

export function createParaphraser(model: BaseChatModel): ParaphraseFn {
    return async (requests) => {
        const prompt = `Rewrite each question so it sounds like a real person typing to an AI assistant. Keep the meaning and the intent exactly.
Rules:
- Keep every company or product name exactly as written, and do not add any name that is not already in the question.
- A question with no company name must stay without one.
- One sentence per question, under 250 characters, no line breaks.
Return one rewrite per id.

${requests.map((r) => `${r.id}: ${r.text}`).join("\n")}`;
        const result = await invokeStructured(model, ParaphraseSchema, "ai_visibility_query_paraphrase", prompt, { attempts: 2, timeoutMs: 60_000 });
        return result.paraphrases;
    };
}

export interface ParaphraseOutcome {
    queries: VisibilityQuery[];
    paraphrased: number;
    rejected: number;
    failed_chunks: number;
}

/** Never throws: a failed chunk or a rejected paraphrase simply keeps the template wording. */
export async function applyParaphrases(queries: VisibilityQuery[], startupName: string, paraphrase: ParaphraseFn): Promise<ParaphraseOutcome> {
    const byId = new Map(queries.map((q) => [q.query_id, q]));
    const updated = new Map<string, VisibilityQuery>();
    let rejected = 0;
    let failedChunks = 0;

    for (let i = 0; i < queries.length; i += CHUNK_SIZE) {
        const chunk = queries.slice(i, i + CHUNK_SIZE);
        try {
            const results = await paraphrase(chunk.map((q) => ({ id: q.query_id, text: q.template_text })));
            for (const result of results) {
                const original = byId.get(result.id);
                if (!original) continue;
                if (rejectParaphrase(original, result.text, startupName)) {
                    rejected += 1;
                    continue;
                }
                updated.set(result.id, { ...original, text: result.text.trim(), paraphrased: true });
            }
        } catch {
            failedChunks += 1;
        }
    }
    return {
        queries: queries.map((q) => updated.get(q.query_id) ?? q),
        paraphrased: updated.size,
        rejected,
        failed_chunks: failedChunks,
    };
}
