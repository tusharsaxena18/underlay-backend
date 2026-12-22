// src\agents\marketIntelligence\connectors\wikipedia.ts
// Wikipedia pageviews (free, no key) as the Tier 1 stand-in for search interest. It is a proxy: it measures
// interest in the topic's article, not searches. The Google Trends actor (Tier 2) is the better source.
import { z } from "zod";
import { normalizeText } from "../../founderDna/tools/matching";
import type { MonthlyViews } from "../../../types/marketIntelligence";
import type { InterestSource } from "./types";

const SearchSchema = z.object({
    query: z.object({ search: z.array(z.object({ title: z.string() })).default([]) }),
}).loose();

const ViewsSchema = z.object({
    items: z.array(z.object({ timestamp: z.string(), views: z.number() })).default([]),
}).loose();

const HEADERS = { "user-agent": "UnderlayMarketIntel/1.0" };
const STOPWORDS = new Set(["and", "for", "the", "of", "software", "platform", "tools", "tool", "market", "services"]);

const topicWords = (text: string): string[] => normalizeText(text).split(" ").filter((w) => w.length > 2 && !STOPWORDS.has(w));

/** An article fits when it shares at least half of the topic's distinctive words, so "CRM" never maps to "Crime". */
export function articleFits(topic: string, title: string): boolean {
    const wanted = topicWords(topic);
    if (wanted.length === 0) return false;
    const have = new Set(topicWords(title));
    return wanted.filter((w) => have.has(w)).length / wanted.length >= 0.5;
}

const stamp = (d: Date): string => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}0100`;

export function createWikipediaSource(options: { timeoutMs: number }, fetchFn: typeof fetch = fetch): InterestSource {
    const get = async (url: string): Promise<unknown> => {
        const response = await fetchFn(url, { signal: AbortSignal.timeout(options.timeoutMs), headers: HEADERS });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
        return response.json();
    };
    return {
        async findArticle(topic: string): Promise<string | null> {
            const params = new URLSearchParams({ action: "query", list: "search", srsearch: topic, format: "json", srlimit: "3" });
            const parsed = SearchSchema.safeParse(await get(`https://en.wikipedia.org/w/api.php?${params}`));
            if (!parsed.success) throw new Error("Wikipedia search returned an unexpected response shape");
            return parsed.data.query.search.map((s) => s.title).find((title) => articleFits(topic, title)) ?? null;
        },
        async monthlyViews(article: string, from: Date, to: Date): Promise<MonthlyViews> {
            const slug = encodeURIComponent(article.replace(/ /g, "_"));
            const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${slug}/monthly/${stamp(from)}/${stamp(to)}`;
            const raw = await get(url);
            if (raw === null) return { article, months: [] };
            const parsed = ViewsSchema.safeParse(raw);
            if (!parsed.success) throw new Error("Wikipedia pageviews returned an unexpected response shape");
            return { article, months: parsed.data.items.map((i) => ({ month: `${i.timestamp.slice(0, 4)}-${i.timestamp.slice(4, 6)}`, views: i.views })) };
        },
    };
}
