// src/types/traction.ts
import { z } from "zod";

// ==================== Shared vocabulary ====================

export const TRUST_LEVELS = ["claimed", "measured", "verified"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

// ==================== Input contract ====================

export const TractionInputSchema = z.object({
    company: z.string().trim().min(1),
    domain: z.string().trim().min(3),
    playPackage: z.string().trim().min(1),
    keyword: z.string().trim().min(1),
    country: z.string().trim().min(2),
    claimed: z.object({
        monthlyWebTraffic: z.number().positive(),
        foundedYear: z.number().int().positive(),
        linkedin: z.object({
            followers: z.number().positive(),
            employees: z.string().trim().min(1),
        }),
    }).optional(),
    docs: z.array(z.string().trim().min(1)).optional(),
});
export type TractionInput = z.infer<typeof TractionInputSchema>;

// ==================== Traffic Estimate ====================

export const TrafficStatusSchema = z.enum(["ok", "skipped", "failed"]);
export type TrafficStatus = z.infer<typeof TrafficStatusSchema>;

// ==================== Revenue ====================

export interface RevenueResult {
    value: number;
    currency: string;
    period: string;
    source: string;
    trust: "claimed";
}

// ==================== Traffic ====================

export interface TrafficEstimate {
    claimed: number | null;
    estimate: {
        source: "similarweb";
        status: TrafficStatus;
        reason?: string;
        monthsUsed: number;
        monthlyVisits: number | null;
        last12Months: { month: string; visits: number }[];
        trust: "measured";
    };
    verdict: "no_claim" | "mismatch" | "consistent" | "implausible" | "unverifiable";
    flags: string[];
}

// ==================== App Ranking ====================

export interface AppRanking {
    rank: number | null;
    keyword: string;
    country: string;
    checkedAt: string;
    trust: "measured";
}

// ==================== LinkedIn Insights ====================

export interface LinkedInResult {
    followers: number;
    employees: string;
    trust: "claimed";
}

// ==================== Internet Archive ====================

export interface InternetArchive {
    firstSnapshot: string | null;
    ageYears: number | null;
}

// ==================== SearXNG ====================

export interface SearXngResult {
    position: number | null;
    query: string;
    found: boolean;
}

// ==================== Agent Error ====================

export interface AgentError {
    tool: string;
    reason: string;
}

// ==================== Traction Output ====================

const TRACTION_FLAG_NAMES = [
    "traffic_mismatch",
    "traffic_implausible",
    "age_mismatch",
] as const;
export type TractionFlag = (typeof TRACTION_FLAG_NAMES)[number];

export const TractionOutputSchema = z.object({
    revenue: z.object({
        value: z.number(),
        currency: z.string(),
        period: z.string(),
        source: z.string(),
        trust: z.literal("claimed"),
    }).nullable(),
    traffic: z.object({
        claimed: z.number().nullable(),
        estimate: z.object({
            source: z.literal("similarweb"),
            status: TrafficStatusSchema,
            reason: z.string().optional(),
            monthsUsed: z.number(),
            monthlyVisits: z.number().nullable(),
            last12Months: z.array(z.object({ month: z.string(), visits: z.number() })),
            trust: z.literal("measured"),
        }),
        verdict: z.enum(["no_claim", "mismatch", "consistent", "implausible", "unverifiable"]),
        flags: z.array(z.string()),
    }).nullable(),
    appRanking: z.object({
        rank: z.number().nullable(),
        keyword: z.string(),
        country: z.string(),
        checkedAt: z.string(),
        trust: z.literal("measured"),
    }).nullable(),
    linkedinInsights: z.object({
        followers: z.number(),
        employees: z.string(),
        trust: z.literal("claimed"),
    }).nullable(),
    internetArchive: z.object({
        firstSnapshot: z.string().nullable(),
        ageYears: z.number().nullable(),
    }).nullable(),
    searxng: z.object({
        position: z.number().nullable(),
        query: z.string(),
        found: z.boolean(),
    }).nullable(),
    flags: z.array(z.enum(TRACTION_FLAG_NAMES)),
    errors: z.array(z.object({ tool: z.string(), reason: z.string() })),
});
export type TractionOutput = z.infer<typeof TractionOutputSchema>;