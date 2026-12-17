// src\types\founderDna.ts
import { z } from "zod";

// ==================== Enums ====================

export const IDENTITY_SIGNALS = ["name", "startup_affiliation", "prior_company", "role_family", "startup_site_link", "location"] as const;
export const IDENTITY_STATUSES = ["resolved", "ambiguous", "unresolved"] as const;
export const IDENTITY_METHODS = ["direct_url", "disambiguation", "none"] as const;
export const CLAIM_TYPES = ["role", "company", "founding", "exit", "education", "other"] as const;
export const CLAIM_RESULTS = ["match", "mismatch", "unverifiable"] as const;
export const ARCHETYPES = ["repeat_founder", "domain_expert", "technical_cofounder", "first_time_founder", "insufficient_evidence"] as const;
export const ADVERSE_CATEGORIES = ["litigation", "regulatory", "criminal", "financial_distress", "other"] as const;
export const ADVERSE_STATUSES = ["not_run", "clear", "confirmed_hits", "unconfirmed_only"] as const;
export const PROVENANCES = ["profile", "startup_site", "news", "search_snippet"] as const;
export const SOURCE_NAMES = ["web_search", "news_search", "x_search", "linkedin_apify", "startup_site", "article_fetch"] as const;
export const SOURCE_STATUSES = ["ok", "empty", "failed", "skipped_no_key", "budget_exhausted", "circuit_open"] as const;

export type IdentitySignal = (typeof IDENTITY_SIGNALS)[number];
export type IdentityStatus = (typeof IDENTITY_STATUSES)[number];
export type IdentityMethod = (typeof IDENTITY_METHODS)[number];
export type ClaimType = (typeof CLAIM_TYPES)[number];
export type ClaimResult = (typeof CLAIM_RESULTS)[number];
export type Archetype = (typeof ARCHETYPES)[number];
export type AdverseCategory = (typeof ADVERSE_CATEGORIES)[number];
export type Provenance = (typeof PROVENANCES)[number];
export type SourceName = (typeof SOURCE_NAMES)[number];
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

// ==================== Input ====================

const founderInputSchema = z.object({
    claimed_name: z.string().trim().min(1),
    claimed_role: z.string().trim().min(1),
    // Deck or bio text: prior companies, roles, exits. Empty means there is nothing to cross-reference.
    claimed_background: z.string().trim().default(""),
    linkedin_url: z.url().optional(),
    location: z.string().trim().min(1).optional(),
    x_handle: z.string().trim().min(1).optional(),
});

export const FounderDnaInputSchema = z.object({
    startup_name: z.string().trim().min(1),
    // The startup's own site is the strongest free identity anchor (team page, profile links).
    website_url: z.url().optional(),
    // Needed only to judge industry overlap for the domain_expert archetype; the site's meta description is the fallback.
    startup_description: z.string().trim().min(1).optional(),
    founders: z.array(founderInputSchema).min(1).max(8),
});

export type FounderDnaInput = z.infer<typeof FounderDnaInputSchema>;
export type FounderInput = z.infer<typeof founderInputSchema>;

// ==================== Evidence records ====================

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
    published_at: string | null;
}

/** Month is null when a source gives only a year; such dates are too coarse for gap analysis. */
export interface YearMonth {
    year: number;
    month: number | null;
}

export interface ExperienceEntry {
    company: string;
    title: string | null;
    start: YearMonth | null;
    end: YearMonth | null;
    current: boolean;
    source_url: string;
    provenance: Provenance;
    quote: string;
}

export interface EducationEntry {
    institution: string;
    field: string | null;
    start_year: number | null;
    end_year: number | null;
    source_url: string;
}

/** What the profile connector returns. Raw scraped data never leaves the run (it is not traced or stored). */
export interface ProfileData {
    profile_url: string;
    full_name: string | null;
    headline: string | null;
    location: string | null;
    experience: ExperienceEntry[];
    education: EducationEntry[];
}

export interface FounderRecord {
    profile_url: string | null;
    headline: string | null;
    location: string | null;
    experience: ExperienceEntry[];
    education: EducationEntry[];
}

export interface StartupSite {
    pages: { url: string; text: string; html: string }[];
    description: string | null;
}

export interface SourceLogEntry {
    source: SourceName;
    status: SourceStatus;
    detail: string;
}

// ==================== LLM step schemas ====================

// Flat nullable fields keep the schema simple enough for Gemini's structured output.
export const ExtractedClaimSchema = z.object({
    type: z.enum(CLAIM_TYPES),
    text: z.string().min(1),
    quote: z.string().min(1),
    company: z.string().nullable(),
    title: z.string().nullable(),
    start_year: z.number().int().nullable(),
    end_year: z.number().int().nullable(),
    acquirer: z.string().nullable(),
    exit_year: z.number().int().nullable(),
    institution: z.string().nullable(),
});
export const ClaimExtractionSchema = z.object({ claims: z.array(ExtractedClaimSchema) });
export type ExtractedClaim = z.infer<typeof ExtractedClaimSchema>;
export type Claim = ExtractedClaim & { id: string };

export const SnippetEntriesSchema = z.object({
    entries: z.array(z.object({
        source_index: z.number().int().min(0),
        company: z.string().min(1),
        title: z.string().nullable(),
        start_year: z.number().int().nullable(),
        end_year: z.number().int().nullable(),
        current: z.boolean(),
        quote: z.string().min(1),
    })),
});
export type SnippetEntry = z.infer<typeof SnippetEntriesSchema>["entries"][number];

export const NewsReadSchema = z.object({
    results: z.array(z.object({
        index: z.number().int().min(0),
        about_person: z.enum(["yes", "no", "unclear"]),
        adverse: z.boolean(),
        category: z.enum(ADVERSE_CATEGORIES),
        quote: z.string(),
    })),
});
export type NewsRead = z.infer<typeof NewsReadSchema>["results"][number];

export const IndustryOverlapSchema = z.object({
    related: z.array(z.object({ company: z.string().min(1), reason: z.string().min(1) })),
});
export type IndustryOverlap = z.infer<typeof IndustryOverlapSchema>["related"];

export const SummarySchema = z.object({ summary: z.string().min(1) });

/** Every LLM step is injectable so the graph runs offline in tests. */
export interface FounderDnaLlmSteps {
    extractClaims: (founderName: string, background: string) => Promise<ExtractedClaim[]>;
    structureSnippets: (founderName: string, snippets: SearchResult[]) => Promise<SnippetEntry[]>;
    readNews: (founderName: string, results: SearchResult[]) => Promise<NewsRead[]>;
    industryOverlap: (startupDescription: string, companies: string[]) => Promise<IndustryOverlap>;
    summarize: (facts: string) => Promise<string>;
}

// ==================== Output ====================

const unit = z.number().min(0).max(1);

export const IdentityResolutionSchema = z.object({
    status: z.enum(IDENTITY_STATUSES),
    confidence: unit,
    method: z.enum(IDENTITY_METHODS),
    matched_profile_url: z.string().nullable(),
    signals: z.array(z.object({
        signal: z.enum(IDENTITY_SIGNALS),
        applicable: z.boolean(),
        matched: z.boolean(),
        weight: z.number(),
        evidence: z.string().nullable(),
    })),
    rationale: z.string(),
});
export type IdentityResolution = z.infer<typeof IdentityResolutionSchema>;

export const ClaimCheckSchema = z.object({
    claim_id: z.string(),
    claim: z.string(),
    type: z.enum(CLAIM_TYPES),
    result: z.enum(CLAIM_RESULTS),
    field_results: z.array(z.object({
        field: z.string(),
        claimed: z.union([z.string(), z.number()]),
        verified: z.union([z.string(), z.number()]).nullable(),
        result: z.enum(CLAIM_RESULTS),
    })),
    source: z.string().nullable(),
    evidence_quote: z.string().nullable(),
    // Null for unverifiable claims: there is no evidence whose strength could be scored.
    confidence: unit.nullable(),
    note: z.string(),
});
export type ClaimCheck = z.infer<typeof ClaimCheckSchema>;

export const TimelineGapSchema = z.object({ period: z.string(), months: z.number().int().positive(), note: z.string() });
export type TimelineGap = z.infer<typeof TimelineGapSchema>;

export const AdverseHitSchema = z.object({
    url: z.string(),
    title: z.string(),
    category: z.enum(ADVERSE_CATEGORIES),
    anchors_matched: z.array(z.string()),
    published_at: z.string().nullable(),
});
export type AdverseHit = z.infer<typeof AdverseHitSchema>;

export const AdverseNewsSchema = z.object({
    status: z.enum(ADVERSE_STATUSES),
    reason: z.string().nullable(),
    confirmed_hits: z.array(AdverseHitSchema),
    unconfirmed_count: z.number().int().min(0),
});
export type AdverseNews = z.infer<typeof AdverseNewsSchema>;

export const ArchetypeResultSchema = z.object({
    value: z.enum(ARCHETYPES),
    evidence: z.array(z.string()),
    confidence: unit,
});
export type ArchetypeResult = z.infer<typeof ArchetypeResultSchema>;

export const FounderFindingSchema = z.object({
    claimed_name: z.string(),
    claimed_role: z.string(),
    identity_resolution: IdentityResolutionSchema,
    claims_checked: z.array(ClaimCheckSchema),
    timeline_gaps: z.array(TimelineGapSchema),
    adverse_news: AdverseNewsSchema,
    archetype: ArchetypeResultSchema,
    confidence: unit,
    flags: z.array(z.string()),
    limitations: z.array(z.string()),
});
export type FounderFinding = z.infer<typeof FounderFindingSchema>;

export const FounderDnaOutputSchema = z.object({
    agent_name: z.literal("founder_dna"),
    status: z.enum(["success", "partial", "failed"]),
    findings: z.object({
        summary: z.string(),
        founders: z.array(FounderFindingSchema),
        flags: z.array(z.string()),
        limitations: z.array(z.string()),
    }),
    confidence: unit,
    source_type: z.enum(["verified", "inferred"]),
    sources_used: z.array(z.string()),
    raw_trace_id: z.string().min(1),
    generated_at: z.iso.datetime(),
});
export type FounderDnaOutput = z.infer<typeof FounderDnaOutputSchema>;
