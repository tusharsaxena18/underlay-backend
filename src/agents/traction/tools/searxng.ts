import { z } from "zod";
import type { SearXngResult } from "../../../types/traction";

const SEARCH_DOMAIN_SCHEMA = z.object({
    hostname: z.string(),
});

const TIMEOUT_MS = 20000;

export interface SearXngInput {
    keyword: string;
    domain: string;
}

export interface SearXngError {
    tool: "searxng";
    reason: string;
}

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

// Parse search result URL to extract hostname
function extractHostname(url: string): string | null {
    try {
        const parsed = new URL(url);
        return parsed.hostname;
    } catch {
        return null;
    }
}

export async function checkSearXng(
    input: SearXngInput,
    searxngUrl: string,
    now = Date.now,
): Promise<SearXngResult | null> {
    try {
        const normalizedDomain = normalizeDomain(input.domain);

        // Search pages 1 to 3
        for (let page = 1; page <= 3; page++) {
            const url = new URL(`${searxngUrl}/search`);
            url.searchParams.set("q", input.keyword);
            url.searchParams.set("format", "json");
            url.searchParams.set("pageno", String(page));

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

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            let results: { url?: string }[];
            try {
                const data = await response.json();
                // SearXNG JSON results are in the 'results' array
                const parsed = Array.isArray((data as Record<string, unknown>).results)
                    ? ((data as Record<string, unknown>).results as unknown[])
                    : [];
                results = parsed.filter((r): r is { url?: string } =>
                    typeof r === "object" && r !== null && "url" in r,
                );
            } catch (e) {
                throw new Error(`Invalid JSON response`);
            }

            // Iterate through results to find domain match
            for (let i = 0; i < results.length; i++) {
                const result = results[i];
                if (!result) continue;
                const urlField = result.url;

                if (typeof urlField === "string") {
                    const hostname = extractHostname(urlField);
                    if (hostname && hostname === normalizedDomain) {
                        // Position is 1-indexed and cumulative across pages
                        const position = (page - 1) * 10 + i + 1;
                        return {
                            position,
                            query: input.keyword,
                            found: true,
                        };
                    }
                }
            }
        }

        // Domain not found in pages 1-3
        return {
            position: null,
            query: input.keyword,
            found: false,
        };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);

        if (errorMessage.includes("aborted") || errorMessage.includes("AbortError")) {
            throw new Error("SearXNG timeout");
        }

        throw new Error(`SearXNG failed: ${errorMessage}`);
    }
}