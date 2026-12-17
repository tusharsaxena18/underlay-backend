// src\agents\founderDna\config.ts
import { DEFAULT_GEMINI_MODEL } from "../../services/gemini";
import type { IdentitySignal, Provenance } from "../../types/founderDna";

export interface FounderDnaConfig {
    model: string;
    identity: {
        /** Minimum identity score for the gate to open. */
        resolve_threshold: number;
        /** Two profiles closer than this are a name collision, not a match. */
        min_margin: number;
        /** The adverse-news scan needs a stricter match: a wrong person here means a false accusation. */
        adverse_threshold: number;
        /** A candidate supported by the name alone can never pass, whatever the weights say. */
        name_only_cap: number;
        weights: Record<IdentitySignal, number>;
        max_candidates: number;
    };
    search: { timeout_ms: number; max_results_per_query: number; requests_per_minute: number };
    profile: { actor_id: string; wait_secs: number };
    site: { paths: string[]; timeout_ms: number; max_bytes: number };
    timeline: { min_gap_months: number };
    adverse: { min_anchors: number; max_results: number; max_reconfirm: number; terms: string[] };
    archetype: { domain_years: number };
    confidence: { unresolved_cap: number; provenance: Record<Provenance, number> };
    resilience: { attempts: number; backoff_base_ms: number; breaker_failures: number; breaker_cooldown_ms: number };
    budget: { max_calls: number };
}

export const DEFAULT_CONFIG: FounderDnaConfig = {
    model: DEFAULT_GEMINI_MODEL,
    identity: {
        resolve_threshold: 0.75,
        min_margin: 0.15,
        adverse_threshold: 0.85,
        name_only_cap: 0.3,
        weights: {
            name: 0.2,
            startup_affiliation: 0.3,
            prior_company: 0.2,
            role_family: 0.1,
            startup_site_link: 0.15,
            location: 0.05,
        },
        max_candidates: 5,
    },
    search: { timeout_ms: 20_000, max_results_per_query: 10, requests_per_minute: 30 },
    // Flat `experiences[]` output with YYYY-MM dates; the mapper also accepts the atomus `position_groups` shape.
    profile: { actor_id: "futurizerush/linkedin-profile-scraper", wait_secs: 180 },
    site: { paths: ["/", "/about", "/team", "/company"], timeout_ms: 10_000, max_bytes: 400_000 },
    timeline: { min_gap_months: 6 },
    adverse: {
        min_anchors: 2,
        max_results: 10,
        max_reconfirm: 5,
        terms: ["lawsuit", "sued", "fraud", "charged", "settlement", "SEC", "bankruptcy", "investigation"],
    },
    archetype: { domain_years: 4 },
    confidence: {
        unresolved_cap: 0.2,
        provenance: { profile: 0.9, startup_site: 0.7, news: 0.7, search_snippet: 0.6 },
    },
    resilience: { attempts: 2, backoff_base_ms: 500, breaker_failures: 3, breaker_cooldown_ms: 60_000 },
    budget: { max_calls: 60 },
};

export type FounderDnaConfigOverrides = {
    [K in keyof FounderDnaConfig]?: FounderDnaConfig[K] extends object ? Partial<FounderDnaConfig[K]> : FounderDnaConfig[K];
};

function assertValid(config: FounderDnaConfig): void {
    const { resolve_threshold, adverse_threshold, min_margin, name_only_cap } = config.identity;
    for (const [name, value] of Object.entries({ resolve_threshold, adverse_threshold, min_margin, name_only_cap })) {
        if (!(value >= 0 && value <= 1)) throw new Error(`Founder DNA config: identity.${name} must be within 0..1`);
    }
    if (adverse_threshold < resolve_threshold) {
        throw new Error("Founder DNA config: identity.adverse_threshold must not be below resolve_threshold");
    }
    if (Object.values(config.identity.weights).some((w) => !Number.isFinite(w) || w < 0)) {
        throw new Error("Founder DNA config: identity weights must be finite and non-negative");
    }
    if (config.adverse.min_anchors < 1) throw new Error("Founder DNA config: adverse.min_anchors must be at least 1");
}

/** Defaults, then environment, then explicit overrides. Sections are merged one level deep. */
export function resolveConfig(overrides: FounderDnaConfigOverrides = {}): FounderDnaConfig {
    const fromEnv: FounderDnaConfigOverrides = {};
    if (process.env.FOUNDER_DNA_TEXT_MODEL) fromEnv.model = process.env.FOUNDER_DNA_TEXT_MODEL;
    if (process.env.APIFY_LINKEDIN_PROFILE_ACTOR) fromEnv.profile = { actor_id: process.env.APIFY_LINKEDIN_PROFILE_ACTOR };

    const config = { ...DEFAULT_CONFIG } as Record<string, unknown>;
    for (const layer of [fromEnv, overrides] as Record<string, unknown>[]) {
        for (const [key, value] of Object.entries(layer)) {
            if (value === undefined) continue;
            const base = config[key];
            config[key] = typeof base === "object" && base !== null && typeof value === "object" && value !== null && !Array.isArray(value)
                ? { ...base, ...value }
                : value;
        }
    }
    const resolved = config as unknown as FounderDnaConfig;
    assertValid(resolved);
    return resolved;
}
