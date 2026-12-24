// src\agents\marketIntelligence\tools\categories.ts
// Templates chosen by category type: positioning axes (spec §7) and search queries (spec §3). Queries are
// templated, not free-form, because free-form queries drift toward generic industry overviews.
import type { CategoryType, MarketIntelInput, PositioningCue } from "../../../types/marketIntelligence";

export interface AxisTemplate {
    name: string;
    /** Cue weights, added to 0.5 and clamped to 0..1. Positive moves toward the high end of the axis. */
    weights: Partial<Record<PositioningCue, number>>;
}

const PRICE_TIER: AxisTemplate = {
    name: "Price tier (low ↔ enterprise)",
    weights: { low_price_point: -0.25, free_tier: -0.15, public_pricing: -0.1, custom_pricing: 0.25, contact_sales: 0.2, enterprise_security: 0.15 },
};

const FEATURE_BREADTH: AxisTemplate = {
    name: "Feature breadth (point solution ↔ platform)",
    weights: { single_product: -0.3, multi_product_platform: 0.3, many_integrations: 0.1, end_to_end_workflow: 0.2 },
};

export const AXES: Record<CategoryType, [AxisTemplate, AxisTemplate]> = {
    horizontal_saas: [PRICE_TIER, FEATURE_BREADTH],
    vertical_saas: [
        { name: "Vertical specialization (broad ↔ deep)", weights: { single_vertical_focus: 0.35, multi_vertical: -0.35 } },
        { name: "Workflow breadth (narrow ↔ end-to-end)", weights: { end_to_end_workflow: 0.3, multi_product_platform: 0.2, single_product: -0.3 } },
    ],
    marketplace: [
        { name: "Supply-side focus (low ↔ high)", weights: { supply_side_focus: 0.35, demand_side_focus: -0.1 } },
        { name: "Demand-side focus (low ↔ high)", weights: { demand_side_focus: 0.35, supply_side_focus: -0.1 } },
    ],
    dev_tools: [
        {
            name: "Go-to-market (self-serve / PLG ↔ enterprise / sales-led)",
            weights: { free_tier: -0.2, self_serve_signup: -0.2, public_pricing: -0.1, api_or_sdk: -0.05, contact_sales: 0.25, custom_pricing: 0.15, enterprise_security: 0.2 },
        },
        FEATURE_BREADTH,
    ],
    // No template fits: fall back to the horizontal SaaS pair and say so in the output.
    other: [PRICE_TIER, FEATURE_BREADTH],
};

export function sizingQueries(input: MarketIntelInput, year: number): string[] {
    return [
        `"${input.category}" market size`,
        `${input.category} market size ${input.geography}`,
        `${input.category} market size ${year} billion`,
    ];
}

export function populationQueries(input: MarketIntelInput): string[] {
    return [`number of ${input.icp} in ${input.geography}`, `how many ${input.icp} are there ${input.geography}`];
}

/** The single retry round (spec §4) looks specifically for bottom-up and recent-year figures. */
export function retryQueries(input: MarketIntelInput, year: number): string[] {
    return [
        `${input.category} market size bottom-up estimate`,
        `${input.category} market size ${year}`,
        `${input.category} market ${year - 1} report CAGR`,
    ];
}

export function categoryFundingQueries(input: MarketIntelInput, year: number): string[] {
    return [`${input.category} startup raises`, `${input.category} startup funding round`, `${input.category} funding ${year}`];
}

export const competitorFundingQuery = (name: string): string => `"${name}" raises funding round`;
