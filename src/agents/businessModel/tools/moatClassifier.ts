import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
    MOAT_TAXONOMY,
    MoatClassifierResponseSchema,
    type BusinessModelInput,
    type MoatClassifierResponse,
    type MoatEvidence,
    type MoatResult,
    type Provenance,
} from "../../../types/businessModel";
import { scoreConfidence } from "./confidence";
import { invokeStructured } from "../../../services/structuredLlm";

const MAX_MOATS = 3;

export const EMPTY_MOAT: MoatResult = {
    types: [],
    provenance: null,
    confidence: 0,
    source: "not found",
    evidence: [],
    thinWrapperRisk: "unknown",
};

export function buildMoatPrompt(renderedDoc: string, input: BusinessModelInput): string {
    return `You are a VC analyst classifying a startup's defensibility against a fixed taxonomy.
Company: ${input.startup_name} | category: ${input.category} | stage: ${input.stage} | sector: ${input.sector}

Allowed moat types (use only these exact strings, at most ${MAX_MOATS}):
${MOAT_TAXONOMY.map((m) => `- ${m}`).join("\n")}

Rules:
- Include a type only if the document supports it with a concrete mechanism. Set "stated" to true if the deck explicitly claims that kind of defensibility, false if you are inferring it from the product description.
- Generic claims ("AI-powered", "first mover", "novel approach") with no mechanism behind them are not a moat. If nothing is supported, return an empty "moats" array.
- "evidence" is a short paraphrase (at most 25 words) of what in the deck supports the type; "slide" is its slide number or null.
- "thin_wrapper_risk": how easily a general-purpose LLM plus a prompt or agent workflow could replicate the product: "low", "medium" or "high".

DOCUMENT:
${renderedDoc}`;
}

export function createMoatClassifier(model: BaseChatModel) {
    return (renderedDoc: string, input: BusinessModelInput): Promise<MoatClassifierResponse> =>
        invokeStructured(model, MoatClassifierResponseSchema, "business_model_moat_classifier", buildMoatPrompt(renderedDoc, input));
}

export function toMoatResult(response: MoatClassifierResponse): MoatResult {
    const evidence: MoatEvidence[] = [];
    for (const m of response.moats) {
        if (!m.evidence.trim() || evidence.some((e) => e.type === m.type)) continue;
        evidence.push({ type: m.type, stated: m.stated, page: m.slide, evidence: m.evidence.trim() });
        if (evidence.length === MAX_MOATS) break;
    }

    const types = evidence.map((e) => e.type);
    // Extracted only if every moat is claimed by the deck itself; any inference makes the whole field inferred.
    const provenance: Provenance | null = types.length === 0 ? null : evidence.every((e) => e.stated) ? "extracted" : "inferred";
    const slides = evidence.map((e) => e.page).filter((p): p is number => p !== null);

    return {
        types,
        provenance,
        confidence: provenance ? scoreConfidence(provenance, "text") : 0,
        source: types.length
            ? `moat classifier (${slides.length ? slides.map((s) => `Slide ${s}`).join(", ") : "slides not identified"})`
            : "not found",
        evidence,
        thinWrapperRisk: response.thin_wrapper_risk,
    };
}
