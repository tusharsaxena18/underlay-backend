import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
    FIELD_NAMES,
    FieldMapperResponseSchema,
    type BusinessModelInput,
    type FieldCandidate,
    type FieldMapperResponse,
    type FieldName,
    type MappedFields,
} from "../../../types/businessModel";
import { round } from "./confidence";
import { invokeStructured } from "../../../services/structuredLlm";

const FIELD_HELP: Record<FieldName, string> = {
    cac: "customer acquisition cost per customer, as stated",
    ltv: "customer lifetime value, as stated",
    payback_period_months: "CAC payback period in months, as stated",
    gross_margin_pct: "gross margin, 0-100 scale (80 means 80%)",
    price_per_unit: "price per unit / seat / transaction",
    arpu_monthly: "average revenue per customer per MONTH",
    monthly_churn_pct: "monthly customer churn, 0-100 scale",
    customer_lifetime_months: "average customer lifetime in months",
    marketing_spend: "total sales & marketing spend for a stated period",
    new_customers: "new customers acquired in that SAME period",
    cogs_per_unit: "cost of goods sold per unit",
    annual_revenue: "revenue for the most recent (or first projected) year",
    annual_cogs: "COGS for that same year",
    annual_gross_profit: "gross profit for that same year",
};

export function buildFieldMapperPrompt(renderedDoc: string, input: BusinessModelInput): string {
    return `You are a VC analyst locating unit-economics figures in a startup pitch deck.
Company: ${input.startup_name} | category: ${input.category} | stage: ${input.stage} | sector: ${input.sector}

Rules:
- Report ONLY values the deck states explicitly. Never derive, estimate or guess: derivation happens later, in code. Omit any field the deck does not state.
- Decks use inconsistent terms ("cost to acquire", "acquisition spend per user"): match by meaning, not keywords.
- Monetary values are plain numbers in full units of the deck's own currency (1700000, not "17 Lakh" or "1.7M"). Do not convert currencies.
- Percentages are on a 0-100 scale.
- "slide" is the slide number where the value appears. "read_from" is "text", "table" or "chart".
- For chart reads give your best low/high estimate around the value; otherwise set low and high to null.
- "evidence" is a short paraphrase (at most 25 words) of what the deck says.
- The FIGURES SEEN BY THE VISION PASS section is a hint; check it against the text and tables.

Fields:
${FIELD_NAMES.map((f) => `- ${f}: ${FIELD_HELP[f]}`).join("\n")}

Also return:
- "currency": the currency code used for monetary values (e.g. "USD", "INR"), or "Unknown".
- "pricing_strategy": how the product is priced (model and price points), with slide and evidence; value null if the deck does not say.

DOCUMENT:
${renderedDoc}`;
}

export function createFieldMapper(model: BaseChatModel) {
    return (renderedDoc: string, input: BusinessModelInput): Promise<FieldMapperResponse> =>
        invokeStructured(model, FieldMapperResponseSchema, "business_model_field_mapper", buildFieldMapperPrompt(renderedDoc, input));
}

/**
 * Turns the mapper response into candidates. When the model reports a field twice,
 * the first text/table read is preferred over a chart read, since chart values are approximate.
 */
export function toMappedFields(response: FieldMapperResponse): MappedFields {
    const fields: Partial<Record<FieldName, FieldCandidate>> = {};
    const methodRank = { text: 0, table: 0, chart: 1 } as const;

    for (const f of response.fields) {
        if (!Number.isFinite(f.value)) continue;
        // A margin or churn written as a fraction (0.8) almost certainly means 80%.
        const isPct = f.field === "gross_margin_pct" || f.field === "monthly_churn_pct";
        const scale = isPct && f.value > 0 && f.value < 1 ? 100 : 1;
        // Rounding avoids float noise from rescaling (0.62 * 100 = 62.00000000000001).
        const rescale = (n: number) => (scale === 1 ? n : round(n * scale, 4));

        const candidate: FieldCandidate = {
            value: rescale(f.value),
            unit: f.unit,
            page: f.slide,
            readFrom: f.read_from,
            evidence: f.evidence,
            range: f.read_from === "chart" && f.low !== null && f.high !== null
                ? { low: rescale(f.low), high: rescale(f.high) }
                : null,
        };
        const existing = fields[f.field];
        if (!existing || methodRank[candidate.readFrom] < methodRank[existing.readFrom]) fields[f.field] = candidate;
    }

    const pricing = response.pricing_strategy.value?.trim() || null;
    return {
        currency: response.currency.trim() || "Unknown",
        pricing: {
            value: pricing,
            page: pricing ? response.pricing_strategy.slide : null,
            evidence: pricing ? response.pricing_strategy.evidence : null,
        },
        fields,
    };
}
