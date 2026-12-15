// src\agents\aiVisibility\tools\sourceTrace.ts
// Which indexed sources the models likely draw on when they answer about competitors, and whether the startup is on them.
// Evidence is the URLs models cite plus SerpAPI results for the same queries. SerpAPI is optional: without a key the
// trace falls back to citations only and says so.
import type { RawResponse, ParsedResponse, RunError, SourceTraceEntry, Surface } from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";
import { getAdapter } from "./parsing/adapters";
import { findNameMatches } from "./parsing/mentions";
import { domainOf } from "./text";

export interface SerpResult {
    url: string;
    title?: string;
    snippet?: string;
}
export type SerpSearch = (query: string) => Promise<SerpResult[]>;

/** The API key goes in the query string as SerpAPI requires, so it must never appear in an error message or log. */
export function createSerpApiSearch(apiKey: string, config: VisibilityConfig, fetchFn: typeof fetch = fetch): SerpSearch {
    return async (query) => {
        const url = new URL("https://serpapi.com/search.json");
        url.searchParams.set("engine", "google");
        url.searchParams.set("q", query);
        url.searchParams.set("num", String(config.serpapi.results_per_query));
        url.searchParams.set("api_key", apiKey);
        const response = await fetchFn(url, { signal: AbortSignal.timeout(config.serpapi.timeout_ms) });
        if (!response.ok) throw new Error(`SerpAPI returned HTTP ${response.status}`);
        const body = (await response.json()) as { organic_results?: { link?: string; title?: string; snippet?: string }[] };
        return (body.organic_results ?? [])
            .filter((r): r is { link: string; title?: string; snippet?: string } => typeof r.link === "string")
            .map((r) => ({ url: r.link, ...(r.title ? { title: r.title } : {}), ...(r.snippet ? { snippet: r.snippet } : {}) }));
    };
}

export const serpSearchFromEnv = (config: VisibilityConfig): SerpSearch | null =>
    process.env.SERPAPI_API_KEY ? createSerpApiSearch(process.env.SERPAPI_API_KEY, config) : null;

export interface SourceTraceInput {
    responses: RawResponse[];
    /** The startup's parse of each response, to know whether it was mentioned alongside a cited source. */
    startupParsed: ParsedResponse[];
    startupName: string;
    competitors: string[];
    ownSurfaces: { surface: Surface; domains: string[] }[];
    serp: SerpSearch | null;
    config: VisibilityConfig;
}

export interface SourceTraceOutput {
    entries: SourceTraceEntry[];
    errors: RunError[];
    limitations: string[];
}

const MAX_ENTRIES = 15;
const squash = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function advice(domain: string, config: VisibilityConfig): string {
    const known = Object.keys(config.listing_advice).find((key) => domain === key || domain.endsWith(`.${key}`));
    return known ? (config.listing_advice[known] as string) : `Find the submission or contact route on ${domain} and ask to be included in relevant roundups.`;
}

export async function buildSourceTrace(input: SourceTraceInput): Promise<SourceTraceOutput> {
    const { responses, startupParsed, startupName, competitors, ownSurfaces, serp, config } = input;
    const errors: RunError[] = [];
    const limitations: string[] = [];
    const mentionedIds = new Set(startupParsed.filter((p) => p.mentioned === true).map((p) => p.response_id));
    const tally = new Map<string, { citations: number; signals: Set<string> }>();
    const bump = (domain: string, signal: string): void => {
        const entry = tally.get(domain) ?? { citations: 0, signals: new Set<string>() };
        entry.citations += 1;
        entry.signals.add(signal);
        tally.set(domain, entry);
    };

    const competitorResponses = responses.filter((r) =>
        r.status === "success" && r.response_text && competitors.some((c) => findNameMatches(r.response_text as string, [c]).some((m) => m.exact)));

    for (const response of competitorResponses) {
        const { citations } = getAdapter(response.provider).normalize({ response_text: response.response_text, citations: response.citations });
        for (const domain of new Set(citations.map((c) => c.domain))) {
            bump(domain, "model_citation");
            if (mentionedIds.has(response.response_id)) tally.get(domain)?.signals.add("cited_alongside_startup");
        }
    }
    const hasCitations = [...tally.values()].some((t) => t.signals.has("model_citation"));
    if (!serp) {
        limitations.push(hasCitations || competitorResponses.length === 0
            ? "SerpAPI is not configured (SERPAPI_API_KEY); the source trace uses model citations only."
            : "The models returned no citations and SerpAPI is not configured (SERPAPI_API_KEY), so there is no source trace.");
    } else {
        if (competitorResponses.length > 0 && !hasCitations) limitations.push("The models returned no citations, so the source trace relies on SerpAPI results only.");
        const queries = [...new Set(competitorResponses.filter((r) => r.query_type === "category" || r.query_type === "problem").map((r) => r.query_text))]
            .slice(0, config.serpapi.max_queries);
        for (const query of queries) {
            try {
                for (const result of await serp(query)) {
                    const domain = domainOf(result.url);
                    if (!domain) continue;
                    bump(domain, "serp_result");
                    if (`${result.title ?? ""} ${result.snippet ?? ""} ${result.url}`.toLowerCase().includes(startupName.toLowerCase())) {
                        tally.get(domain)?.signals.add("serp_mentions_startup");
                    }
                }
            } catch (error) {
                errors.push({ node: "source_trace", message: `SerpAPI lookup failed: ${error instanceof Error ? error.message : String(error)}` });
            }
        }
    }

    const own = new Set(ownSurfaces.flatMap((s) => s.domains));
    const competitorKeys = competitors.map(squash).filter((key) => key.length >= 3);
    const entries: SourceTraceEntry[] = [...tally.entries()]
        // A competitor's own website is not a place the startup can get listed.
        .filter(([domain]) => !competitorKeys.some((key) => squash(domain).includes(key)))
        .map(([domain, { citations, signals }]) => {
            if (own.has(domain)) signals.add("own_surface");
            const present = ["cited_alongside_startup", "serp_mentions_startup", "own_surface"].some((s) => signals.has(s));
            return { domain, competitor_citations: citations, startup_present: present, signals: [...signals].sort(), how_to_get_listed: advice(domain, config) };
        })
        .sort((a, b) => b.competitor_citations - a.competitor_citations || a.domain.localeCompare(b.domain))
        .slice(0, MAX_ENTRIES);

    return { entries, errors, limitations };
}
