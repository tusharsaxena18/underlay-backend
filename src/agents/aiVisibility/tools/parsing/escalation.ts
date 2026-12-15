// src\agents\aiVisibility\tools\parsing\escalation.ts
// The single place an LLM is used to read a response: one re-read of one ambiguous response, strict JSON,
// quotes verified against the text. If it is still ambiguous the response becomes `undetermined`; it is never guessed.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { z } from "zod";
import { FRAMINGS, type ExtractedClaims, type ParsedResponse, type RawResponse } from "../../../../types/aiVisibility";
import { invokeStructured } from "../../../../services/structuredLlm";
import type { VisibilityConfig } from "../../config";
import { extractPricing, normalizeStage } from "../facts";
import { getAdapter } from "./adapters";
import { classifyFraming } from "./framing";
import { findNameMatches, nameVariants } from "./mentions";
import { markUndetermined, type ParseContext } from "./parseResponse";
import { computePosition } from "./position";
import { contextText } from "./claims";

const quoted = <T extends z.ZodType>(value: T) => z.object({ value, quote: z.string() }).nullable();

export const EscalationOutputSchema = z.object({
    about_subject: z.enum(["yes", "no", "ambiguous"]),
    framing: z.enum([...FRAMINGS, "not_applicable"]),
    claims: z.object({
        founding_year: quoted(z.number().int()),
        current_stage: quoted(z.string()),
        pricing: quoted(z.string()),
        product_description: quoted(z.string()),
        key_differentiators: quoted(z.array(z.string())),
    }),
});
export type EscalationOutput = z.infer<typeof EscalationOutputSchema>;

export interface EscalationRequest {
    subject: string;
    responseText: string;
    category: string;
    productDescription: string | undefined;
}

export type EscalateFn = (request: EscalationRequest) => Promise<EscalationOutput>;

export function buildEscalationPrompt(request: EscalationRequest): string {
    return `You are re-reading ONE answer that an AI assistant gave to a user. Use only the text of the answer; do not use outside knowledge and do not judge whether anything is true.

Startup name: ${request.subject}
Its category: ${request.category}
${request.productDescription ? `What the startup actually does (reference, for telling it apart from other things with the same name): ${request.productDescription}\n` : ""}
Decide:
- about_subject: "yes" if the answer mentions this startup (not a different company, person, place or ordinary word with the same name); "no" if the name appears only in another sense or not at all; "ambiguous" if you cannot tell from the text.
- framing, only if about_subject is "yes" (otherwise "not_applicable"): recommended | neutral_listing | caveated | negative | misattributed (the answer attributes things to the name that describe a different product).
- claims: facts the answer states about the startup. Each claim needs a "quote" copied EXACTLY, character for character, from the answer. Use null for anything the answer does not state.

ANSWER:
${request.responseText}`;
}

export function createEscalator(model: BaseChatModel): EscalateFn {
    return (request) =>
        invokeStructured(model, EscalationOutputSchema, "ai_visibility_parse_escalation", buildEscalationPrompt(request), {
            attempts: 2,
            timeoutMs: 45_000,
        });
}

function mergeClaims(existing: ExtractedClaims, output: EscalationOutput["claims"], text: string, notes: string[]): ExtractedClaims {
    const merged: ExtractedClaims = { ...existing };
    const verified = <V>(claim: { value: V; quote: string } | null, field: string): { value: V; quote: string } | null => {
        if (!claim) return null;
        if (!claim.quote || !text.includes(claim.quote)) {
            notes.push(`dropped ${field} claim: quote is not in the response`);
            return null;
        }
        return claim;
    };

    const year = verified(output.founding_year, "founding_year");
    if (year && !merged.founding_year) merged.founding_year = year;

    const stage = verified(output.current_stage, "current_stage");
    const canonical = stage ? normalizeStage(stage.value) : null;
    if (stage && canonical && !merged.current_stage) merged.current_stage = { value: canonical, quote: stage.quote };

    const pricing = verified(output.pricing, "pricing");
    const claim = pricing ? extractPricing(pricing.value) : null;
    if (pricing && claim && !merged.pricing_model) merged.pricing_model = { value: claim, quote: pricing.quote };

    const description = verified(output.product_description, "product_description");
    if (description && !merged.product_description) merged.product_description = description;

    const differentiators = verified(output.key_differentiators, "key_differentiators");
    if (differentiators && differentiators.value.length > 0 && !merged.key_differentiators) merged.key_differentiators = differentiators;
    return merged;
}

/** Applies the re-read to a parsed response. Each response is re-read at most once (the counter is set here). */
export function applyEscalation(
    parsed: ParsedResponse,
    raw: RawResponse,
    output: EscalationOutput,
    ctx: ParseContext,
    config: VisibilityConfig,
): ParsedResponse {
    const escalated: ParsedResponse = { ...parsed, escalations: 1 };
    if (output.about_subject === "ambiguous") return markUndetermined(escalated, "still ambiguous after the LLM re-read");

    if (output.about_subject === "no") {
        return {
            ...escalated, mentioned: false, mention_count: 0, first_mention_offset: null, position_score: null,
            position_basis: null, framing: null, claims: {}, status: "escalated_resolved",
            parse_confidence: config.parse.escalated_confidence, notes: [...parsed.notes, "LLM re-read: the name is not this startup"],
        };
    }

    const text = getAdapter(raw.provider).normalize({ response_text: raw.response_text, citations: raw.citations }).text;
    const names = nameVariants(ctx.subject, ctx.aliases);
    const matches = findNameMatches(text, names);
    const firstIndex = matches[0]?.index ?? 0;
    const position = computePosition(text, firstIndex);
    const notes = [...parsed.notes, "LLM re-read: the answer is about this startup"];

    const ruleFraming = classifyFraming(contextText(text, matches.map((m) => ({ ...m, corroborated: true })), raw.query_type, names)).framing;
    const framing = output.framing === "not_applicable" ? ruleFraming : output.framing;

    return {
        ...escalated,
        mentioned: true,
        mention_count: matches.length || 1,
        first_mention_offset: firstIndex,
        position_score: position.score,
        position_basis: position.basis,
        framing,
        claims: ctx.isStartup ? mergeClaims(parsed.claims, output.claims, text, notes) : {},
        status: "escalated_resolved",
        parse_confidence: config.parse.escalated_confidence,
        notes,
    };
}
