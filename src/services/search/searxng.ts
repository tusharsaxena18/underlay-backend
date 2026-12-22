// src\services\search\searxng.ts
// Generic SearXNG client (free, self-hosted; see docker-compose.yml). Returns the results themselves, unlike
// Traction's checkSearXng, which only returns a domain's rank.
import { z } from "zod";
import type { SearchCategory, SearchConnector, SearchResult } from "../../types/search";

const ResponseSchema = z.object({
    results: z.array(z.object({
        url: z.string(),
        title: z.string().optional(),
        content: z.string().optional(),
        publishedDate: z.string().nullable().optional(),
    }).loose()).default([]),
}).loose();

/**
 * Some engines return redirect stubs such as "http:///url?q=..." with no host. They cannot be cited as a source
 * or fetched, so they are dropped.
 */
export function isCitableUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.includes(".");
    } catch {
        return false;
    }
}

export function createSearXngConnector(baseUrl: string, options: { timeoutMs: number; maxResults: number }, fetchFn: typeof fetch = fetch): SearchConnector {
    return {
        async search(query: string, category: SearchCategory): Promise<SearchResult[]> {
            const url = new URL("/search", baseUrl);
            url.searchParams.set("q", query);
            url.searchParams.set("format", "json");
            url.searchParams.set("categories", category);

            const response = await fetchFn(url.toString(), { signal: AbortSignal.timeout(options.timeoutMs) });
            if (!response.ok) throw new Error(`SearXNG HTTP ${response.status}`);
            const parsed = ResponseSchema.safeParse(await response.json());
            if (!parsed.success) throw new Error("SearXNG returned an unexpected response shape");

            return parsed.data.results.filter((r) => isCitableUrl(r.url)).slice(0, options.maxResults).map((r) => ({
                title: r.title ?? "",
                url: r.url,
                snippet: r.content ?? "",
                published_at: r.publishedDate ?? null,
            }));
        },
    };
}

export const searXngFromEnv = (options: { timeoutMs: number; maxResults: number }): SearchConnector | null =>
    process.env.SEARXNG_URL ? createSearXngConnector(process.env.SEARXNG_URL, options) : null;
