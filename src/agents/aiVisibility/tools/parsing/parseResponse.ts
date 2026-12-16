// src\agents\aiVisibility\tools\parsing\parseResponse.ts
// First-pass, rule-based parse of one raw response for one subject (the startup or a competitor).
// Anything the rules cannot decide confidently is left for the single LLM re-read in escalation.ts.
import type {
    NormalizedGroundTruth,
    ParsedResponse,
    RawResponse,
} from "../../../../types/aiVisibility";
import type { VisibilityConfig } from "../../config";
import { recall } from "../text";
import { getAdapter } from "./adapters";
import { contextText, extractClaims } from "./claims";
import { classifyFraming } from "./framing";
import { detectMentions, nameVariants } from "./mentions";
import { computePosition } from "./position";

export interface ParseContext {
    subject: string;
    aliases: string[];
    knownEntities: string[];
    categoryTerms: string[];
    groundTruth: NormalizedGroundTruth;
    category: string;
    config: VisibilityConfig;
    /** Claims, misattribution checks and escalation apply to the startup under audit only. */
    isStartup: boolean;
}

const MIN_RESPONSE_CHARS = 20;
const MIN_CLAIM_BEARING_CHARS = 200;

function undetermined(raw: RawResponse, ctx: ParseContext, note: string): ParsedResponse {
    return {
        response_id: raw.response_id,
        query_id: raw.query_id,
        query_type: raw.query_type,
        provider: raw.provider,
        subject: ctx.subject,
        mentioned: null,
        mention_count: 0,
        first_mention_offset: null,
        position_score: null,
        position_basis: null,
        framing: null,
        citations: [],
        claims: {},
        parse_confidence: 0,
        status: "undetermined",
        escalations: 0,
        notes: [note],
    };
}

export function needsEscalation(parsed: ParsedResponse, threshold: number): boolean {
    return parsed.status === "parsed" && parsed.escalations === 0 && parsed.parse_confidence < threshold;
}

/** A response that stays ambiguous is excluded from every metric denominator rather than guessed at. */
export function markUndetermined(parsed: ParsedResponse, note: string): ParsedResponse {
    return {
        ...parsed,
        mentioned: null,
        position_score: null,
        position_basis: null,
        framing: null,
        claims: {},
        parse_confidence: 0,
        status: "undetermined",
        notes: [...parsed.notes, note],
    };
}

export function parseResponse(raw: RawResponse, ctx: ParseContext): ParsedResponse {
    if (raw.status !== "success" || (raw.response_text ?? "").trim().length < MIN_RESPONSE_CHARS) {
        return undetermined(raw, ctx, "no usable response text");
    }

    const normalized = getAdapter(raw.provider).normalize({ response_text: raw.response_text, citations: raw.citations });
    const text = normalized.text;
    const names = nameVariants(ctx.subject, ctx.aliases);
    const mention = detectMentions(text, {
        subject: ctx.subject,
        aliases: ctx.aliases,
        knownEntities: ctx.knownEntities,
        categoryTerms: ctx.categoryTerms,
        windowChars: ctx.config.parse.context_window_chars,
    });

    const base = {
        response_id: raw.response_id,
        query_id: raw.query_id,
        query_type: raw.query_type,
        provider: raw.provider,
        subject: ctx.subject,
        citations: normalized.citations,
        escalations: 0,
        status: "parsed" as const,
    };
    const notes = [...normalized.notes];

    if (mention.ambiguous) {
        notes.push("name appears without any context identifying it as the product");
        return {
            ...base, mentioned: null, mention_count: mention.occurrences.length, first_mention_offset: null,
            position_score: null, position_basis: null, framing: null, claims: {},
            parse_confidence: mention.confidence, notes,
        };
    }

    const mentioned = mention.occurrences.length > 0 && !mention.denied;
    if (mention.denied) notes.push("response says it has no information about the name");
    if (mention.hedged) notes.push("response hedges about which entity is meant");
    if (!mentioned) {
        return {
            ...base, mentioned: false, mention_count: 0, first_mention_offset: null,
            position_score: null, position_basis: null, framing: null, claims: {},
            parse_confidence: mention.confidence, notes,
        };
    }

    const first = mention.occurrences[0]!;
    const position = computePosition(text, first.index);
    const context = contextText(text, mention.occurrences, raw.query_type, names);
    const framing = classifyFraming(context);
    const claims = ctx.isStartup ? extractClaims(text, mention.occurrences, raw.query_type, names) : {};

    let framingLabel = framing.framing;
    let confidence = Math.min(mention.confidence, framing.confidence);

    // A definition of the name that shares almost nothing with the ground truth suggests a different entity.
    const description = claims.product_description?.value;
    const reference = [ctx.groundTruth.product_description, ctx.category, ...(ctx.groundTruth.key_differentiators ?? [])]
        .filter((part): part is string => Boolean(part))
        .join(" ");
    if (ctx.isStartup && description && ctx.groundTruth.product_description
        && recall(description, reference) < ctx.config.parse.misattribution_overlap) {
        framingLabel = "misattributed";
        confidence = Math.min(confidence, 0.5);
        notes.push("description shares almost nothing with the ground truth");
    }

    // Direct and comparison answers should state facts; finding none in a long answer means the rules likely missed them.
    const expectsClaims = ctx.isStartup && (raw.query_type === "direct" || raw.query_type === "comparison");
    if (expectsClaims && Object.keys(claims).length === 0 && text.length > MIN_CLAIM_BEARING_CHARS) {
        confidence = Math.min(confidence, 0.5);
        notes.push("no factual claims extracted from a long answer");
    }

    return {
        ...base,
        mentioned: true,
        mention_count: mention.occurrences.length,
        first_mention_offset: first.index,
        position_score: position.score,
        position_basis: position.basis,
        framing: framingLabel,
        claims,
        parse_confidence: Number(confidence.toFixed(3)),
        notes,
    };
}
