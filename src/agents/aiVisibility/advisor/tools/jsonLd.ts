// Deterministic drafts built only from the founder's ground truth: schema.org JSON-LD and a short correction note.
// No LLM is involved, so these drafts cannot contain a fact the founder did not provide.
import type { AIVisibilityInput } from "../../../../types/schema";

export interface DeterministicDraft {
    content: string;
    facts_used: { field: string; value: string }[];
}

const present = (value: string | undefined | null): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Organization + SoftwareApplication markup. Missing facts are omitted, never filled in. `<` is escaped so a value
 * containing "</script>" cannot end the script block early (the JSON still parses back to the original text).
 */
export function buildJsonLd(input: AIVisibilityInput): DeterministicDraft {
    const gt = input.ground_truth;
    const facts: DeterministicDraft["facts_used"] = [];
    const use = (field: string, value: string): string => {
        facts.push({ field, value });
        return value;
    };

    const website = gt.website_url ?? input.public_surfaces?.website ?? null;
    const sameAs = [input.public_surfaces?.g2, input.public_surfaces?.linkedin, input.public_surfaces?.product_hunt].filter(present);
    const differentiators = (gt.key_differentiators ?? []).filter(present);

    const organization: Record<string, unknown> = {
        "@type": "Organization",
        name: input.startup_name,
        ...(present(website) ? { url: use("website", website) } : {}),
        ...(gt.founding_year !== undefined ? { foundingDate: use("founding_year", String(gt.founding_year)) } : {}),
        ...(sameAs.length > 0 ? { sameAs } : {}),
    };
    const application: Record<string, unknown> = {
        "@type": "SoftwareApplication",
        name: input.startup_name,
        applicationCategory: input.category,
        ...(present(gt.product_description) ? { description: use("product_description", gt.product_description) } : {}),
        ...(differentiators.length > 0 ? { featureList: use("key_differentiators", differentiators.join(", ")) } : {}),
        // The pricing text is passed through as written; parsing it into price and currency could misstate it.
        ...(present(gt.pricing_model) ? { offers: { "@type": "Offer", description: use("pricing_model", gt.pricing_model) } } : {}),
    };

    const json = JSON.stringify({ "@context": "https://schema.org", "@graph": [organization, application] }, null, 2).replace(/</g, "\\u003c");
    return { content: `<script type="application/ld+json">${json}</script>`, facts_used: facts };
}

export function buildCorrectionNote(startupName: string, label: string, current: string, stale: string): string {
    return `Update: ${startupName}'s ${label} is now ${current}. Earlier descriptions that say "${stale}" are out of date.`;
}
