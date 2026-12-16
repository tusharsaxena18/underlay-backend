import { z } from "zod";
import type { TrafficStatus } from "../../../types/traction";
import type { TrafficEstimate as TrafficEstimateType } from "../../../types/traction";

export type TrafficEstimate = TrafficEstimateType;

// Input normalized from the raw input
export interface TrafficInput {
    domain: string;
    claimedMonthlyTraffic: number | null;
}

// OpenPageRank API response schema (actual format)
const OpenPageRankResponseSchema = z.object({
    as_of: z.string(),
    count: z.number(),
    results: z.array(z.object({
        domain: z.string(),
        found: z.boolean(),
        open_page_rank: z.number().nullable(),
        rank: z.number().nullable(),
        referring_domains: z.number().nullable(),
    })),
    invalid: z.array(z.string()),
});

// Normalize domain: lowercase, strip protocol, strip www.
export function normalizeDomain(domain: string): string {
    let normalized = domain.trim().toLowerCase();
    // Strip protocol
    normalized = normalized.replace(/^https?:\/\//, "");
    // Strip www.
    normalized = normalized.replace(/^www\./, "");
    // Strip path
    const slashIndex = normalized.indexOf("/");
    if (slashIndex > 0) {
        normalized = normalized.substring(0, slashIndex);
    }
    return normalized;
}

// Compute verdict based on claimed vs PageRank data
// PageRank is 0-10 scale (logarithmic). We'll use it as a proxy for traffic.
// Higher PageRank = more authoritative/trafficked site.
export interface VerdictParams {
    claimed: number | null;
    status: TrafficStatus;
    pageRank: number | null;
    monthlyVisits: number | null;
}

export function computeVerdict({ claimed, status, pageRank, monthlyVisits }: VerdictParams): { verdict: string; flags: string[] } {
    // First match wins
    if (claimed === null) {
        return { verdict: "no_claim", flags: [] };
    }

    if (status !== "ok") {
        return { verdict: "unverifiable", flags: [] };
    }

    // No PageRank data available
    if (pageRank === null || monthlyVisits === null) {
        if (claimed >= 100000) {
            return { verdict: "implausible", flags: ["traffic_implausible"] };
        }
        return { verdict: "unverifiable", flags: [] };
    }

    // Use actual monthlyVisits estimate (exponential: 100 * 10^pageRank)
    // Check for mismatch: claimed > 10x estimated monthly visits
    // This is a generous threshold since PageRank measures link authority, not direct traffic
    if (claimed > 10 * monthlyVisits) {
        return { verdict: "mismatch", flags: ["traffic_mismatch"] };
    }

    // Check for consistency: claimed within reasonable range of estimated visits
    return { verdict: "consistent", flags: [] };
}

const OPENPAGERANK_API_KEY = "OPENPAGERANK_API_KEY";
const OPENPAGERANK_BASE_URL = "https://openpagerank.keywordseverywhere.com/v1/domains/bulk";
const TIMEOUT_MS = 20000;

export async function checkTraffic(
    input: TrafficInput,
    now = Date.now,
): Promise<TrafficEstimate> {
    const apiKey = process.env[OPENPAGERANK_API_KEY];
    const claimed = input.claimedMonthlyTraffic ?? null;

    // If no API key, skip
    if (!apiKey) {
        return {
            claimed,
            estimate: {
                source: "openpagerank",
                status: "skipped",
                monthsUsed: 0,
                monthlyVisits: null,
                last12Months: [],
                trust: "measured",
            },
            verdict: "unverifiable",
            flags: [],
        };
    }

    const domain = normalizeDomain(input.domain);

    try {
        const url = OPENPAGERANK_BASE_URL;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

        let response;
        try {
            response = await fetch(url, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    domains: [domain],
                    include_history: false, // We only need current PageRank
                }),
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }

        let status: TrafficStatus = "ok";
        let pageRank: number | null = null;
        let monthlyVisits: number | null = null;
        let monthsUsed = 0;
        let last12Months: { month: string; visits: number }[] = [];

        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                status = "failed";
            } else if (response.status === 429) {
                status = "failed";
            } else {
                status = "failed";
            }
            return {
                claimed,
                estimate: {
                    source: "openpagerank",
                    status,
                    reason: `HTTP ${response.status}`,
                    monthsUsed: 0,
                    monthlyVisits: null,
                    last12Months: [],
                    trust: "measured",
                },
                verdict: "unverifiable",
                flags: [],
            };
        }

        const rawData = await response.json();
        const parsed = OpenPageRankResponseSchema.safeParse(rawData);

        if (!parsed.success || !parsed.data || parsed.data.results.length === 0) {
            status = "failed";
            return {
                claimed,
                estimate: {
                    source: "openpagerank",
                    status,
                    reason: "Unexpected response shape",
                    monthsUsed: 0,
                    monthlyVisits: null,
                    last12Months: [],
                    trust: "measured",
                },
                verdict: "unverifiable",
                flags: [],
            };
        }

        if (parsed.data.results.length === 0) {
            status = "failed";
            return {
                claimed,
                estimate: {
                    source: "openpagerank",
                    status,
                    reason: "Empty results array",
                    monthsUsed: 0,
                    monthlyVisits: null,
                    last12Months: [],
                    trust: "measured",
                },
                verdict: "unverifiable",
                flags: [],
            };
        }

        const domainData = parsed.data.results[0]!; // Array non-empty guaranteed by check above

        // Check if domain was found successfully
        if (!domainData.found || domainData.open_page_rank === null) {
            // Domain might not exist in their index
            status = "ok"; // Not a failure, just no data
            pageRank = null;
        } else {
            pageRank = domainData.open_page_rank!;

            // Convert PageRank (0-10 log scale) to rough monthly visits estimate
            // This is a very rough proxy - PageRank measures link authority, not direct traffic
            // We'll use exponential scaling: PR 0 = 100, PR 10 = 10M
            monthlyVisits = Math.round(100 * Math.pow(10, pageRank));
        }

        const verdictResult = computeVerdict({ claimed, status, pageRank, monthlyVisits });

        return {
            claimed,
            estimate: {
                source: "openpagerank",
                status,
                monthsUsed,
                monthlyVisits,
                last12Months,
                trust: "measured",
            },
            verdict: verdictResult.verdict as any,
            flags: verdictResult.flags,
        };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return {
            claimed,
            estimate: {
                source: "openpagerank",
                status: "failed",
                reason: errorMessage,
                monthsUsed: 0,
                monthlyVisits: null,
                last12Months: [],
                trust: "measured",
            },
            verdict: "unverifiable",
            flags: [],
        };
    }
}