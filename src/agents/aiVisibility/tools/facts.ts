// src\agents\aiVisibility\tools\facts.ts
// Structured extraction of pricing and funding-stage statements. The same extractors read what a model says
// and what the ground truth says, so the two sides are compared as structured values, not as prose.
import type { PricingClaim } from "../../../types/aiVisibility";

// ==================== Funding stage ====================

export const STAGE_ORDER = ["pre-seed", "seed", "series a", "series b", "series c", "series d", "series e", "growth", "public"] as const;
export type CanonicalStage = (typeof STAGE_ORDER)[number];

export function normalizeStage(text: string): CanonicalStage | null {
    const value = text.toLowerCase();
    if (/pre[\s-]?seed/.test(value)) return "pre-seed";
    const series = value.match(/series\s*([a-e])\b/);
    if (series?.[1]) return `series ${series[1]}` as CanonicalStage;
    if (/\bseed\b/.test(value)) return "seed";
    if (/\b(growth[\s-]stage|growth round|late[\s-]stage)\b/.test(value)) return "growth";
    if (/\b(ipo|publicly traded|public company)\b/.test(value)) return "public";
    return null;
}

export const stageRank = (stage: CanonicalStage): number => STAGE_ORDER.indexOf(stage);

// ==================== Pricing ====================

type ModelType = "freemium" | "usage_based" | "per_seat" | "one_time" | "enterprise_custom" | "subscription" | "tiered" | "free";

// Checked in this order, so "freemium with a $12 plan" is freemium rather than subscription.
const MODEL_PATTERNS: [ModelType, RegExp][] = [
    ["freemium", /\bfreemium\b|\bfree (plan|tier|version)\b[^.]{0,60}\b(paid|premium|pro|upgrade)\b|\bfree (and|&) paid\b/i],
    ["usage_based", /usage[\s-]based|pay[\s-]as[\s-]you[\s-]go|\bper[\s-](request|api call|call|transaction|invoice|document|query)\b/i],
    ["per_seat", /\bper[\s-](seat|user)\b|\/\s?(seat|user)\b/i],
    ["one_time", /one[\s-]time (purchase|fee|payment|license)|lifetime (license|deal)/i],
    ["enterprise_custom", /custom pricing|contact (sales|us) for (a )?(pricing|quote)|enterprise pricing/i],
    ["subscription", /subscription|\/\s?(month|mo|year|yr)\b|\bper (month|year)\b|\bmonthly\b|\bannual(ly)? (plan|billing)\b/i],
    ["tiered", /\btiered\b|\btiers\b|\bpricing (plans|tiers)\b/i],
    ["free", /\bcompletely free\b|\bfree to use\b|\bno cost\b|\b100% free\b/i],
];

/** Subscription, per-seat and tiered pricing describe the same kind of model, so they do not contradict each other. */
const SUBSCRIPTION_FAMILY: ReadonlySet<string> = new Set(["subscription", "per_seat", "tiered"]);

export function pricingTypesCompatible(a: string, b: string): boolean {
    return a === b || (SUBSCRIPTION_FAMILY.has(a) && SUBSCRIPTION_FAMILY.has(b));
}

const PRICE_PATTERN = /(?:US)?[$€£]\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/gi;

function periodAfter(text: string, end: number): string | null {
    const window = text.slice(end, end + 30).toLowerCase();
    if (/\b(month|mo)\b|monthly/.test(window)) return "month";
    if (/\b(year|yr)\b|annual|yearly/.test(window)) return "year";
    return null;
}

/** Returns null when the text says nothing about pricing. */
export function extractPricing(text: string): PricingClaim | null {
    let modelType: string | null = null;
    for (const [type, pattern] of MODEL_PATTERNS) {
        if (pattern.test(text)) {
            modelType = type;
            break;
        }
    }

    const prices: PricingClaim["prices"] = [];
    for (const match of text.matchAll(PRICE_PATTERN)) {
        const whole = (match[1] ?? "").replace(/,/g, "");
        const amount = Number(match[2] ? `${whole}.${match[2]}` : whole);
        if (!Number.isFinite(amount) || match.index === undefined) continue;
        prices.push({ amount, period: periodAfter(text, match.index + match[0].length) });
    }

    // A bare price implies a recurring model only when a period is attached to it.
    if (modelType === null && prices.some((p) => p.period !== null)) modelType = "subscription";
    return modelType === null && prices.length === 0 ? null : { model_type: modelType, prices };
}

export function describePricing(claim: PricingClaim): string {
    const type = claim.model_type ? claim.model_type.replace(/_/g, " ") : "unspecified model";
    const prices = claim.prices.map((p) => `$${p.amount}${p.period ? `/${p.period}` : ""}`);
    return prices.length ? `${type}, ${prices.join(", ")}` : type;
}
