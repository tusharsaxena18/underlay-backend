// src\tests\aiVisibility\helpers.ts
// Builders shared by the AI Visibility tests.
import { resolveConfig, type DeepPartial, type VisibilityConfig } from "../../agents/aiVisibility/config";
import type { ParseContext } from "../../agents/aiVisibility/tools/parsing/parseResponse";
import type { GroundTruthField, NormalizedGroundTruth, ParsedResponse, QueryType, RawResponse } from "../../types/aiVisibility";

export const config = (overrides: DeepPartial<VisibilityConfig> = {}): VisibilityConfig => resolveConfig(overrides);

export const GROUND_TRUTH: NormalizedGroundTruth = {
    product_description: "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers",
    key_differentiators: ["automatic expense categorization", "automated invoice reminders", "built for solo freelancers"],
    pricing_model: "Subscription, $19 per month",
    current_stage: "Series A",
    founding_year: 2022,
    previous_names_or_taglines: [],
    field_last_updated: {},
};

export function raw(overrides: Partial<RawResponse> & { response_text?: string } = {}): RawResponse {
    return {
        response_id: "r1",
        run_id: "run1",
        query_id: "q1",
        template_id: "t1",
        query_type: "category",
        query_text: "query",
        provider: "gemini",
        model: "gemini-test",
        model_version: "gemini-test",
        status: "success",
        response_text: "",
        citations: [],
        requested_at: "2026-12-15T00:00:00.000Z",
        captured_at: "2026-12-15T00:00:01.000Z",
        latency_ms: 10,
        cost_usd: 0,
        cached: false,
        ...overrides,
    };
}

export function parseCtx(overrides: Partial<ParseContext> = {}): ParseContext {
    return {
        subject: "Ledgerly",
        aliases: [],
        knownEntities: ["QuickBooks", "FreshBooks", "Wave"],
        categoryTerms: ["bookkeeping", "software"],
        groundTruth: GROUND_TRUTH,
        category: "bookkeeping software",
        config: config(),
        isStartup: true,
        ...overrides,
    };
}

export function parsed(overrides: Partial<ParsedResponse> & { query_type?: QueryType } = {}): ParsedResponse {
    return {
        response_id: "p1",
        query_id: "q1",
        query_type: "category",
        provider: "gemini",
        subject: "Ledgerly",
        mentioned: true,
        mention_count: 1,
        first_mention_offset: 0,
        position_score: 1,
        position_basis: "list_rank",
        framing: "neutral_listing",
        citations: [],
        claims: {},
        parse_confidence: 0.9,
        status: "parsed",
        escalations: 0,
        notes: [],
        ...overrides,
    };
}

/** The default ground truth with the given fields left out (an absent field, not an undefined one). */
export function groundTruthWithout(...fields: GroundTruthField[]): NormalizedGroundTruth {
    const copy: NormalizedGroundTruth = { ...GROUND_TRUTH };
    for (const field of fields) delete copy[field];
    return copy;
}
