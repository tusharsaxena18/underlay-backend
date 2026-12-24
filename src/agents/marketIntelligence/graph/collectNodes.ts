// src\agents\marketIntelligence\graph\collectNodes.ts
// Collection nodes. Figures, competitors and category trends are independent and run in parallel; company signals
// need the competitor list, so they follow discovery. Every external call goes through the source guard.
import { traceEvent } from "../../businessModel/tools/trace";
import type { TraceEvent } from "../../../types/businessModel";
import { normalizeText } from "../../founderDna/tools/matching";
import { dedupeByUrl, discoverCompetitors } from "../../../services/competitors/discovery";
import { htmlToText } from "../../../services/search/pageFetcher";
import { toSourceTexts } from "../../../services/search/sourceText";
import type {
    CompanySignals,
    DiscardedFigure,
    FundingDeal,
    MarketFigure,
    MarketIntelInput,
    MiSourceLogEntry,
    MiSourceName,
    SiteCues,
    SourceText,
} from "../../../types/marketIntelligence";
import type { SearchCategory, SearchResult } from "../../../types/search";
import {
    categoryFundingQueries,
    competitorFundingQuery,
    populationQueries,
    retryQueries,
    sizingQueries,
} from "../tools/categories";
import { checkFigureReads, checkPopulationReads } from "../tools/figures";
import { checkFundingReads } from "../tools/funding";
import { checkCueReads } from "../tools/positioning";
import type { MarketIntelDeps } from "./deps";
import type { MarketGraphState as State, MarketUpdate as Update } from "./state";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const compact = (name: string): string => normalizeText(name).replace(/\s+/g, "");

interface RoundResult {
    figures: MarketFigure[];
    discarded: DiscardedFigure[];
    limitations: string[];
    sourceLog: MiSourceLogEntry[];
    trace: TraceEvent[];
}

export function createCollectNodes(deps: MarketIntelDeps) {
    const { guard, config } = deps;

    async function search(source: MiSourceName, query: string, category: SearchCategory, log: MiSourceLogEntry[]): Promise<SearchResult[]> {
        const searcher = deps.search;
        if (!searcher) {
            log.push({ source, status: "skipped_no_key", detail: "SEARXNG_URL not set" });
            return [];
        }
        const { data, log: entry } = await guard.call(source, query, () => searcher.search(query, category), (r) => r.length === 0);
        log.push(entry);
        if ((data ?? []).length > 0 || category !== "news") return data ?? [];
        // SearXNG's news engines are often blocked or rate-limited; funding announcements are on the general web too.
        const web = await guard.call("web_search", query, () => searcher.search(query, "general"), (r) => r.length === 0);
        log.push(web.log);
        return web.data ?? [];
    }

    async function searchAll(queries: string[], category: SearchCategory, log: MiSourceLogEntry[]): Promise<SearchResult[]> {
        const results: SearchResult[] = [];
        for (const query of queries) results.push(...await search(category === "news" ? "news_search" : "web_search", query, category, log));
        return dedupeByUrl(results);
    }

    async function fetchText(url: string, log: MiSourceLogEntry[]): Promise<string | null> {
        const { data, log: entry } = await guard.call("page_fetch", url, async () => {
            const page = await deps.pageFetcher(url);
            if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
            return htmlToText(page.body);
        }, (text) => text.length === 0);
        log.push(entry);
        return data;
    }

    /** The part of a page around where the figure's quote appears, so the model sees the report's own context. */
    function window(text: string, quote: string): string {
        const anchor = text.indexOf(quote.slice(0, 40));
        const start = anchor < 0 ? 0 : Math.max(0, anchor - config.pages.max_text_chars / 2);
        return text.slice(start, start + config.pages.max_text_chars);
    }

    /**
     * Reads figures from search results; a figure whose number checks out but whose publish year or methodology is
     * missing gets one look at its source page (capped per run) before it is discarded.
     */
    async function readFigureRound(
        input: MarketIntelInput,
        queries: string[],
        round: number,
        log: MiSourceLogEntry[],
        known: MarketFigure[] = [],
    ): Promise<RoundResult> {
        const currentYear = deps.now().getUTCFullYear();
        const sources = toSourceTexts(await searchAll(queries, "general", log));
        const limitations: string[] = [];
        if (sources.length === 0) {
            return { figures: [], discarded: [], limitations, sourceLog: log, trace: [traceEvent(`figures.r${round}`, "No search results for market-size queries", { queries })] };
        }

        let reads;
        try {
            reads = await deps.llm.readFigures(input, sources);
        } catch (err) {
            return { figures: [], discarded: [], sourceLog: log, trace: [], limitations: [`Market-size figures could not be read from search results (${errorMessage(err)}).`] };
        }
        const first = checkFigureReads(reads, sources, round, `r${round}f`, currentYear);
        const figures: MarketFigure[] = [...first.figures];
        const discarded = [...first.discarded];

        let fetches = 0;
        for (const pending of first.needsPage) {
            if (fetches >= config.pages.max_metadata_fetches) {
                discarded.push({ url: pending.source.url, quote: pending.read.quote, reason: `${pending.missing} not in the snippet; page-fetch cap reached` });
                continue;
            }
            fetches++;
            const text = await fetchText(pending.source.url, log);
            if (!text) {
                discarded.push({ url: pending.source.url, quote: pending.read.quote, reason: `${pending.missing} not in the snippet and the page could not be read` });
                continue;
            }
            const page: SourceText = { index: 0, title: pending.source.title, url: pending.source.url, text: window(text, pending.read.quote), published_at: pending.source.published_at };
            try {
                const again = checkFigureReads(await deps.llm.readFigures(input, [page]), [page], round, `r${round}p${fetches}f`, currentYear);
                // A page read may surface other figures too; all of them passed the same checks.
                figures.push(...again.figures);
                const unresolved = again.figures.length === 0;
                if (unresolved) discarded.push({ url: page.url, quote: pending.read.quote, reason: `${pending.missing} not found in the snippet or on the page` });
            } catch (err) {
                limitations.push(`A report page could not be read (${errorMessage(err)}).`);
            }
        }
        return {
            figures: dedupeFigures(figures, known),
            discarded,
            limitations,
            sourceLog: log,
            trace: [traceEvent(`figures.r${round}`, "Market-size figures collected", {
                queries,
                kept: figures.map((f) => ({ id: f.id, value: f.value, currency: f.currency, year: f.market_year, methodology: f.methodology, publisher: f.publisher })),
                discarded,
                pages_fetched: fetches,
            })],
        };
    }

    const collectFigures = async (state: State): Promise<Update> => {
        const input = state.input!;
        const log: MiSourceLogEntry[] = [];
        const figureUpdate = await readFigureRound(input, sizingQueries(input, deps.now().getUTCFullYear()), 0, log);

        const popSources = toSourceTexts(await searchAll(populationQueries(input), "general", []));
        let populations: State["populations"] = [];
        const limitations = [...figureUpdate.limitations];
        if (popSources.length > 0) {
            try {
                const { counts, rejected } = checkPopulationReads(await deps.llm.readPopulation(input, popSources), popSources);
                populations = counts;
                if (rejected > 0) figureUpdate.trace.push(traceEvent("population", `${rejected} population counts rejected (quote or number not in source)`));
            } catch (err) {
                limitations.push(`Population counts could not be read (${errorMessage(err)}).`);
            }
        }
        return {
            ...figureUpdate,
            populations,
            limitations,
            trace: [...figureUpdate.trace, traceEvent("population", "Population counts collected", { counts: populations.map((p) => ({ id: p.id, count: p.count, description: p.description, url: p.url })) })],
        };
    };

    const targetedRequery = async (state: State): Promise<Update> => {
        const input = state.input!;
        const round = state.retryRound + 1;
        // The retry often finds the same reports again; passing the known figures keeps them from being counted twice.
        const update = await readFigureRound(input, retryQueries(input, deps.now().getUTCFullYear()), round, [], state.figures);
        return { ...update, retryRound: round, trace: [traceEvent("retry", `Targeted re-query round ${round}`, { reason: state.reconciliation?.retry_reason }), ...update.trace] };
    };

    const discover = async (state: State): Promise<Update> => {
        const input = state.input!;
        const log: MiSourceLogEntry[] = [];
        try {
            const result = await discoverCompetitors(
                {
                    category: input.category,
                    seeds: input.known_competitors,
                    exclude: input.company_name ? [input.company_name] : [],
                    maxCompetitors: config.competitors.max_competitors,
                    maxSeedQueries: config.competitors.max_seed_queries,
                },
                (query, category) => search("web_search", query, category, log),
                (sources) => deps.llm.readCompetitors(input, sources),
            );
            return {
                competitors: result.competitors,
                sourceLog: log,
                trace: [traceEvent("competitors", "Competitors discovered", { queries: result.queries, rejected_names: result.rejectedNames, competitors: result.competitors })],
            };
        } catch (err) {
            // Discovery failing leaves the seed list, so the landscape still has the founder's own competitors.
            return {
                competitors: input.known_competitors.map((name) => ({ name, domain: null, from_seed: true, mentions: 0, evidence: [] })),
                sourceLog: log,
                limitations: [`Competitor discovery failed (${errorMessage(err)}); only the seed list is used.`],
            };
        }
    };

    async function siteText(domain: string, log: MiSourceLogEntry[]): Promise<string | null> {
        const parts: string[] = [];
        for (const pathName of ["/", "/pricing"]) {
            const text = await fetchText(`https://${domain}${pathName}`, log);
            if (text) parts.push(text.slice(0, config.pages.max_text_chars / 2));
        }
        return parts.length ? parts.join("\n") : null;
    }

    const collectCompanySignals = async (state: State): Promise<Update> => {
        const input = state.input!;
        const log: MiSourceLogEntry[] = [];
        const limitations: string[] = [];
        const companies = state.competitors.map((c) => ({ name: c.name, domain: c.domain, is_subject: false }));
        if (input.website_url) {
            companies.push({ name: input.company_name ?? "This startup", domain: new URL(input.website_url).hostname.replace(/^www\./, ""), is_subject: true });
        }

        // Site copy, funding news and traffic per company; the guard spaces calls per source.
        const fundingResults: SearchResult[] = [];
        const texts = new Map<string, string>();
        const traffic = new Map<string, CompanySignals["traffic"]>();
        await Promise.all(companies.map(async (company, i) => {
            if (company.domain) {
                const text = await siteText(company.domain, log);
                if (text) texts.set(String(i), text);
                const tranco = deps.traffic;
                if (tranco) {
                    const { data, log: entry } = await guard.call("tranco", company.domain, () => tranco.rank(company.domain!), (r) => r.latest_rank === null);
                    log.push(entry);
                    traffic.set(company.name, data);
                }
            }
            if (!company.is_subject) fundingResults.push(...await search("news_search", competitorFundingQuery(company.name), "news", log));
        }));

        let deals: FundingDeal[] = [];
        const fundingSources = toSourceTexts(dedupeByUrl(fundingResults));
        if (fundingSources.length > 0) {
            try {
                deals = checkFundingReads(await deps.llm.readFunding(fundingSources), fundingSources, deps.tables).deals;
            } catch (err) {
                limitations.push(`Competitor funding news could not be read (${errorMessage(err)}).`);
            }
        }

        const siteInputs = [...texts.entries()].map(([id, text]) => ({ site_id: id, name: companies[Number(id)]!.name, text }));
        let cues = new Map<string, SiteCues["cues"]>();
        if (siteInputs.length > 0) {
            try {
                cues = checkCueReads(await deps.llm.readCues(siteInputs), siteInputs);
            } catch (err) {
                limitations.push(`Company websites could not be read for positioning (${errorMessage(err)}).`);
            }
        }

        const sites: SiteCues[] = companies.map((c, i) => ({ name: c.name, is_subject: c.is_subject, cues: cues.get(String(i)) ?? [], fetched: texts.has(String(i)) }));
        const companySignals: CompanySignals[] = companies.filter((c) => !c.is_subject).map((c) => ({
            competitor: c.name,
            funding: deals.filter((d) => compact(d.company) === compact(c.name)),
            traffic: traffic.get(c.name) ?? null,
        }));
        return {
            sites,
            companySignals,
            limitations,
            sourceLog: log,
            trace: [traceEvent("company_signals", "Competitor sites, funding and traffic collected", {
                sites: sites.map((s) => ({ name: s.name, fetched: s.fetched, cues: s.cues.map((c) => c.cue) })),
                deals: deals.map((d) => ({ company: d.company, round: d.round, date: d.date, amount_usd: d.amount_usd, url: d.url })),
                traffic: Object.fromEntries(traffic),
            })],
        };
    };

    const collectCategoryTrends = async (state: State): Promise<Update> => {
        const input = state.input!;
        const log: MiSourceLogEntry[] = [];
        const limitations: string[] = [];
        const now = deps.now();

        let views: State["views"] = null;
        const interest = deps.interest;
        if (interest) {
            const topic = state.wikipediaTopic || input.category;
            const found = await guard.call("wikipedia", `article for "${topic}"`, () => interest.findArticle(topic), (a) => a === null);
            log.push(found.log);
            if (found.data) {
                const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 24, 1));
                const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
                const article = found.data;
                const monthly = await guard.call("wikipedia", `pageviews for "${article}"`, () => interest.monthlyViews(article, from, to), (v) => v.months.length === 0);
                log.push(monthly.log);
                views = monthly.data;
            }
        }

        let deals: FundingDeal[] = [];
        const sources = toSourceTexts(await searchAll(categoryFundingQueries(input, now.getUTCFullYear()), "news", log));
        if (sources.length > 0) {
            try {
                deals = checkFundingReads(await deps.llm.readFunding(sources), sources, deps.tables).deals;
            } catch (err) {
                limitations.push(`Category funding news could not be read (${errorMessage(err)}).`);
            }
        }
        return {
            views,
            categoryDeals: deals,
            limitations,
            sourceLog: log,
            trace: [traceEvent("category_trends", "Category search interest and funding collected", {
                article: views?.article ?? null,
                months: views?.months.length ?? 0,
                deals: deals.map((d) => ({ company: d.company, round: d.round, date: d.date, url: d.url })),
            })],
        };
    };

    return { collectFigures, targetedRequery, discover, collectCompanySignals, collectCategoryTrends };
}

/** One figure per source and value: the same number read from the snippet and again from the page is one figure. */
function dedupeFigures(figures: MarketFigure[], known: MarketFigure[]): MarketFigure[] {
    const key = (f: MarketFigure): string => `${f.url}|${f.value}|${f.market_year}`;
    const seen = new Set(known.map(key));
    return figures.filter((f) => {
        if (seen.has(key(f))) return false;
        seen.add(key(f));
        return true;
    });
}
