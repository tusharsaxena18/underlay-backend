import { z } from "zod";
import type { TrafficStatus } from "../../../types/traction";
import type { TrafficEstimate as TrafficEstimateType } from "../../../types/traction";

export type TrafficEstimate = TrafficEstimateType;

// Input normalized from the raw input
export interface TrafficInput {
    domain: string;
    claimedMonthlyTraffic: number | null;
}

// Response from Similarweb API for total traffic
const SimilarwebTrafficResponseSchema = z.object({
    metrics: z.object({
        total: z.object({
            logrithmic: z.number(),
            absolute: z.number(),
        }),
    }),
    trends: z.object({
        globalRank: z.object({
            logrithmic: z.number(),
            rank: z.number(),
        }),
        // Monthly traffic data: array of [month, visits, ...other_fields]
        data: z.array(z.array(z.unknown())),
    }),
}).nullable();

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

// Compute verdict based on claimed vs estimated traffic
export interface VerdictParams {
    claimed: number | null;
    status: TrafficStatus;
    monthlyVisits: number | null;
}

export function computeVerdict({ claimed, status, monthlyVisits }: VerdictParams): { verdict: string; flags: string[] } {
    // First match wins
    if (claimed === null) {
        return { verdict: "no_claim", flags: [] };
    }

    if (status !== "ok") {
        return { verdict: "unverifiable", flags: [] };
    }

    // No data available from Similarweb (monthlyVisits is null)
    if (monthlyVisits === null) {
        if (claimed >= 100000) {
            return { verdict: "implausible", flags: ["traffic_implausible"] };
        }
        return { verdict: "unverifiable", flags: [] };
    }

    // Check if estimated data indicates no data for this domain (monthlyVisits === 0)
    if (monthlyVisits === 0) {
        if (claimed >= 100000) {
            return { verdict: "implausible", flags: ["traffic_implausible"] };
        }
        return { verdict: "unverifiable", flags: [] };
    }

    // Check for mismatch: claimed > 2x monthlyVisits
    if (claimed > 2 * monthlyVisits) {
        return { verdict: "mismatch", flags: ["traffic_mismatch"] };
    }

    // Check for consistency: claimed <= 2x monthlyVisits
    return { verdict: "consistent", flags: [] };
}

const SIMILARWEB_API_KEY = "SIMILARWEB_API_KEY";
const SIMILARWEB_BASE_URL = "https://api.similarweb.com/v1";
const TIMEOUT_MS = 20000;

export async function checkTraffic(
    input: TrafficInput,
    now = Date.now,
): Promise<TrafficEstimate> {
    const apiKey = process.env[SIMILARWEB_API_KEY];
    const claimed = input.claimedMonthlyTraffic ?? null;

    // If no API key, skip
    if (!apiKey) {
        return {
            claimed,
            estimate: {
                source: "similarweb",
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
        // Get last 12 full months
        const endDate = new Date(now());
        endDate.setDate(1); // First day of current month
        endDate.setMonth(endDate.getMonth() - 1); // Previous month
        const endMonth = `${endDate.getFullYear()}${String(endDate.getMonth() + 1).padStart(2, "0")}`;

        const startDate = new Date(endDate);
        startDate.setMonth(startDate.getMonth() - 11); // 12 months ago
        const startMonth = `${startDate.getFullYear()}${String(startDate.getMonth() + 1).padStart(2, "0")}`;

        const url = new URL(`${SIMILARWEB_BASE_URL}/total-traffic-and-engagement/visits`);
        url.searchParams.set("api_key", apiKey);
        url.searchParams.set("domain", domain);
        url.searchParams.set("start_date", startMonth);
        url.searchParams.set("end_date", endMonth);
        url.searchParams.set("granularity", "monthly");
        url.searchParams.set("sort", "asc"); // Oldest first

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

        let response;
        try {
            response = await fetch(url.toString(), {
                method: "GET",
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }

        let status: TrafficStatus = "ok";
        let monthlyVisits: number | null = null;
        let monthsUsed = 0;
        let last12Months: { month: string; visits: number }[] = [];

        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                status = "failed";
            } else if (response.status === 500 || response.status === 503) {
                status = "failed";
            } else {
                status = "failed";
            }
            return {
                claimed,
                estimate: {
                    source: "similarweb",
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
        const parsed = SimilarwebTrafficResponseSchema.safeParse(rawData);

        if (!parsed.success || !parsed.data) {
            // Clean "no data for domain" response
            if (typeof rawData === "object" && rawData !== null && "metrics" in rawData) {
                status = "ok";
                monthlyVisits = null;
            } else {
                status = "failed";
            }
            return {
                claimed,
                estimate: {
                    source: "similarweb",
                    status,
                    ...(status === "failed" ? { reason: "Unexpected response shape" } : { reason: "no data" }),
                    monthsUsed: 0,
                    monthlyVisits: null,
                    last12Months: [],
                    trust: "measured",
                },
                verdict: computeVerdict({ claimed, status, monthlyVisits }).verdict as any,
                flags: computeVerdict({ claimed, status, monthlyVisits }).flags,
            };
        }

        // Parse the trend data
        // Similarweb returns data as array of arrays: [month, visits, ...]
        const trendData = parsed.data.trends?.data ?? [];
        const months: { month: string; visits: number }[] = [];

        for (const row of trendData) {
            if (Array.isArray(row) && row.length >= 2 && typeof row[1] === "number") {
                months.push({
                    month: row[0] as string,
                    visits: row[1] as number,
                });
            }
        }

        // Sort oldest first
        months.sort((a, b) => a.month.localeCompare(b.month));
        last12Months = months.slice(0, 12);
        monthsUsed = last12Months.length;

        // Average of last 3 full months (or what exists)
        if (last12Months.length > 0) {
            const lastMonths = last12Months.slice(-Math.min(3, last12Months.length));
            monthlyVisits = Math.round(lastMonths.reduce((sum, m) => sum + m.visits, 0) / lastMonths.length);
        }

        return {
            claimed,
            estimate: {
                source: "similarweb",
                status,
                monthsUsed,
                monthlyVisits,
                last12Months,
                trust: "measured",
            },
            verdict: computeVerdict({ claimed, status, monthlyVisits }).verdict as any,
            flags: computeVerdict({ claimed, status, monthlyVisits }).flags,
        };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return {
            claimed,
            estimate: {
                source: "similarweb",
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