// src\tests\marketIntelligence\graph.test.ts
// The full Market Intelligence graph, offline, with fake search, pages, traffic, interest, LLM steps and tables.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryTraceStore } from "../../agents/businessModel/tools/trace";
import { runMarketIntelligenceAgent } from "../../agents/marketIntelligence/marketIntelligenceAgent";
import { MarketIntelligenceOutputSchema, type CueRead, type FigureRead, type ScopeItem, type SourceText } from "../../types/marketIntelligence";
import { FakeSearch, fakeInterest, fakeLlm, fakePages, fakeTraffic, figure, options, result, tables, type LlmFakes, type SearchRule } from "./harness";

const INPUT = {
    company_id: "acme-1",
    company_name: "Acme Desk",
    website_url: "https://acmedesk.example",
    stage: "seed",
    category: "help desk software",
    icp: "mid-market e-commerce companies",
    problem_statement: "Support teams at online stores drown in tickets; help desk software that understands orders fixes that.",
    geography: "US",
    known_competitors: ["Zendesk"],
    unit_economics: { target_price_point: 1000, pricing_model: "per month", currency: "USD" },
    sam_constraints: [{ description: "stores on Shopify", share: 0.5 }],
    // 2% of the $6B SAM, the same as the fixture's seed capture rate over the same 3 years.
    claimed_som: { value: 120_000_000, currency: "USD", horizon_years: 3, source: "pitch deck, slide 9" },
};

const REPORT_A = result("Help desk software market report", "https://research-a.example/helpdesk", "The US help desk software market was $10 billion in 2026, according to this research report. CAGR 12%.", "2026-04-02");
const REPORT_B = result("Help desk market outlook", "https://research-b.example/outlook", "Analysts size the help desk software market at $14 billion in 2026 in a research report.", "2026-05-10");
const REPORT_WIDE = result("Software market", "https://research-c.example/soft", "The help desk software market reached $90 billion in 2026 per this research report.", "2026-06-01");
const POPULATION = result("E-commerce stats", "https://stats.example/ecom", "There are about 1,000,000 mid-market e-commerce companies in the US.", "2026-01-15");
const ALTERNATIVES = result("Zendesk alternatives", "https://reviews.example/zd", "The best alternatives to Zendesk are Freshdesk and Gorgias.");
const ZENDESK_SITE = result("Zendesk", "https://www.zendesk.com/", "Zendesk customer service software");
const FRESHDESK_SITE = result("Freshdesk", "https://www.freshdesk.com/", "Freshdesk");
const GORGIAS_SITE = result("Gorgias", "https://www.gorgias.com/", "Gorgias");
const FUNDING = ["2026-11-02", "2026-09-14", "2026-06-20", "2026-03-03", "2025-08-01"].map((date, i) =>
    result(`Startup ${i} raises funding`, `https://news.example/deal${i}`, `HelpCo${i} raises $${5 + i} million Series A for help desk software.`, date));

const baseRules = (reports = [REPORT_A, REPORT_B]): SearchRule[] => [
    { when: (q, c) => c === "general" && q.includes("market size") && !q.includes("bottom-up"), results: reports },
    { when: (q, c) => c === "general" && q.includes("number of"), results: [POPULATION] },
    { when: (q, c) => c === "general" && (q.includes("alternatives") || q.includes("startups")), results: [ALTERNATIVES] },
    { when: (q) => q.startsWith('"Zendesk" official'), results: [ZENDESK_SITE] },
    { when: (q) => q.startsWith('"Freshdesk" official'), results: [FRESHDESK_SITE] },
    { when: (q) => q.startsWith('"Gorgias" official'), results: [GORGIAS_SITE] },
    { when: (q, c) => c === "news" && q.includes("help desk software"), results: FUNDING },
];

const PAGES = {
    "https://zendesk.com/": "<p>Contact sales for enterprise plans with SSO and SOC 2.</p>",
    "https://freshdesk.com/": "<p>Start free forever. Simple pricing from $15/month.</p>",
    "https://acmedesk.example/": "<p>Sign up free. Built for Shopify stores.</p>",
};

/** Reads every figure, population, competitor and deal the fixtures contain, quoting them exactly. */
function llmFakes(extra: Partial<LlmFakes> = {}): LlmFakes {
    const figures = (sources: SourceText[]): FigureRead[] => sources.flatMap((s) => {
        const match = /\$(\d+) billion in 2026/.exec(s.text);
        return match ? [figure({ source_index: s.index, amount: Number(match[1]), scale: "billion", quote: match[0], methodology_quote: "research report", cagr_pct: s.text.includes("CAGR 12%") ? 12 : null })] : [];
    });
    return {
        category: { category_type: "horizontal_saas", quote: "help desk software", wikipedia_topic: "Help desk" },
        figures,
        population: [{ source_index: 0, amount: 1_000_000, scale: "none", description: "mid-market e-commerce companies", geography: "US", year: 2026, quote: "about 1,000,000 mid-market e-commerce companies" }],
        competitors: (sources) => sources.flatMap((s) => ["Freshdesk", "Gorgias"].filter((n) => s.text.includes(n)).map((name) => ({ source_index: s.index, name, quote: name }))),
        funding: (sources) => sources.flatMap((s) => {
            const m = /(HelpCo\d) raises \$(\d+) million Series A/.exec(s.text);
            return m ? [{ source_index: s.index, company: m[1]!, amount: Number(m[2]), scale: "million" as const, currency: "USD", round: "Series A", year: null, month: null, quote: m[0] }] : [];
        }),
        cues: (sites) => sites.flatMap((site): CueRead[] => {
            if (site.name === "Zendesk") return [{ site_id: site.site_id, cue: "contact_sales" as const, quote: "Contact sales" }, { site_id: site.site_id, cue: "enterprise_security" as const, quote: "SSO and SOC 2" }];
            if (site.name === "Freshdesk") return [{ site_id: site.site_id, cue: "free_tier" as const, quote: "Start free forever" }];
            if (site.name === "Acme Desk") return [{ site_id: site.site_id, cue: "self_serve_signup" as const, quote: "Sign up free" }];
            return [];
        }),
        ...extra,
    };
}

function run(parts: { rules?: SearchRule[]; llm?: Partial<LlmFakes>; tablesOverride?: ReturnType<typeof tables>; input?: object } = {}) {
    const search = new FakeSearch(parts.rules ?? baseRules());
    const llm = fakeLlm(llmFakes(parts.llm));
    const traceStore = new InMemoryTraceStore();
    const promise = runMarketIntelligenceAgent(parts.input ?? INPUT, options({
        search,
        llm,
        pages: fakePages(PAGES),
        traffic: fakeTraffic({ "zendesk.com": { latest_rank: 900, rank_change_ratio: 0.8, days: 30 }, "freshdesk.com": { latest_rank: 5000, rank_change_ratio: 0.9, days: 30 } }),
        interest: fakeInterest("Help desk", [...Array(12).fill(20_000), ...Array(12).fill(26_000)]),
        tables: parts.tablesOverride ?? tables(),
        traceStore,
    }));
    return { search, llm, traceStore, promise };
}

test("full run: bottom-up size, reconciled range, placed competitors and timing; success and schema-valid", async () => {
    const { promise, traceStore, search } = run();
    const out = await promise;
    assert.doesNotThrow(() => MarketIntelligenceOutputSchema.parse(out));
    assert.equal(out.agent_name, "market_intelligence");
    assert.equal(out.status, "success");

    const size = out.findings.tam_sam_som;
    assert.equal(size.tam, 1_000_000 * 12_000);
    assert.equal(size.sam, size.tam! * 0.5);
    assert.equal(size.som, 120_000_000, "SOM is the founder's claim, not an estimate");
    assert.equal(size.som_check!.verdict, "within_benchmark");
    assert.equal(size.som_check!.share_of_sam, 0.02);
    assert.equal(size.som_check!.source, "pitch deck, slide 9");
    assert.deepEqual(size.external_range, [1e10, 1.4e10]);
    assert.equal(size.variance_flag, "low");
    assert.equal(size.sanity_check, "inside");

    const landscape = out.findings.competitive_landscape;
    assert.deepEqual(landscape.competitors.map((c) => c.name).sort(), ["Acme Desk", "Freshdesk", "Gorgias", "Zendesk"]);
    const zendesk = landscape.competitors.find((c) => c.name === "Zendesk")!;
    assert.equal(zendesk.domain, "zendesk.com");
    assert.ok(zendesk.position![0] > 0.5, "contact sales + SOC 2 sits toward enterprise pricing");
    assert.equal(landscape.competitors.find((c) => c.name === "Gorgias")!.position, null, "no site text, so unplaced");
    assert.ok(landscape.competitors.find((c) => c.name === "Acme Desk")!.is_subject);

    assert.notEqual(out.findings.market_timing.classification, "insufficient_data");
    assert.equal(out.source_type, "verified", "every agent number is sourced; the SOM is labelled as the founder's claim");
    assert.ok(out.sources_used.includes("Stage-norms table"));
    assert.ok(out.sources_used.includes("Founder input (claimed SOM)"));
    assert.ok(traceStore.traces.has(out.raw_trace_id));
    assert.ok(!search.calls.some((c) => c.query.includes("bottom-up")), "no retry when two figures agree");
});

test("the trace says where the run spent its time: nodes, LLM calls and the slowest source calls", async () => {
    const { promise, traceStore } = run();
    const out = await promise;
    const events = traceStore.traces.get(out.raw_trace_id)!;
    const summary = events.find((e) => e.stage === "timings")!.data as {
        nodes: { node: string; duration_ms: number }[];
        llm_calls: { call: string; status: string }[];
        slowest_source_calls: { duration_ms?: number }[];
    };
    const nodes = summary.nodes.map((n) => n.node);
    for (const node of ["classifyCategory", "collectFigures", "discoverCompetitors", "reconcile", "buildMarketSize", "assembleOutput"]) {
        assert.ok(nodes.includes(node), `${node} is timed`);
    }
    assert.ok(summary.nodes.every((n) => typeof n.duration_ms === "number"), "only node timings, not the market-timing event");
    assert.ok(summary.llm_calls.some((c) => c.call === "readFigures" && c.status === "ok"));
    assert.ok(summary.llm_calls.some((c) => c.call === "labelScope"));
    assert.ok(summary.slowest_source_calls.length > 0 && summary.slowest_source_calls.every((c) => typeof c.duration_ms === "number"));
});

test("thin data triggers exactly one targeted re-query, then the gap is a flag", async () => {
    const { promise, search } = run({ rules: baseRules([REPORT_A]) });
    const out = await promise;
    const retryQueries = search.calls.filter((c) => c.query.includes("bottom-up"));
    assert.equal(retryQueries.length, 1);
    assert.equal(out.status, "partial", "no external range to check the size against");
    assert.equal(out.findings.tam_sam_som.variance_flag, "insufficient_data");
    assert.ok(out.findings.flags.some((f) => f.includes("independently published")));
    assert.ok(out.findings.tam_sam_som.confidence <= 0.4);
});

test("a report the retry finds again is counted once", async () => {
    const rules: SearchRule[] = [{ when: (q, c) => c === "general" && q.includes("bottom-up"), results: [REPORT_A] }, ...baseRules([REPORT_A])];
    const out = await run({ rules }).promise;
    const fromA = out.findings.tam_sam_som.figures.filter((f) => f.url === REPORT_A.url);
    assert.equal(fromA.length, 1);
});

test("contested market: figures 9x apart are a high-variance flag, not an average", async () => {
    const { promise } = run({ rules: baseRules([REPORT_A, REPORT_WIDE]) });
    const out = await promise;
    assert.equal(out.findings.tam_sam_som.variance_flag, "high");
    assert.deepEqual(out.findings.tam_sam_som.external_range, [1e10, 9e10]);
    assert.ok(out.findings.flags.some((f) => f.includes("were not averaged")));
});

test("without traffic or interest sources, timing is insufficient and the run is partial, never a fake 'flat'", async () => {
    const llm = fakeLlm(llmFakes());
    const out = await runMarketIntelligenceAgent(INPUT, options({ search: new FakeSearch(baseRules().filter((r) => !r.results.includes(FUNDING[0]!))), llm, pages: fakePages(PAGES) }));
    assert.equal(out.status, "partial");
    assert.equal(out.findings.market_timing.classification, "insufficient_data");
    assert.ok(out.findings.market_timing.signals.every((s) => s.direction === "unknown"));
});

test("no claimed SOM: the agent does not make one up; SOM is null with a limitation and the output can be verified", async () => {
    const { claimed_som: _omit, ...noClaim } = INPUT;
    const { promise } = run({ input: noClaim });
    const out = await promise;
    assert.equal(out.findings.tam_sam_som.som, null);
    assert.equal(out.findings.tam_sam_som.som_check, null);
    assert.ok(out.findings.limitations.some((l) => l.includes("No SOM") && l.includes("does not estimate")));
    assert.ok(!out.sources_used.includes("Stage-norms table"));
    assert.equal(out.source_type, "verified");
});

test("customer counts are labelled against the ICP and market reports against the market", async () => {
    const sent: ScopeItem[] = [];
    const out = await run({ llm: { scopes: (items) => {
        sent.push(...items);
        return items.map((i) => ({ id: i.id, label: "matches" as const, same_category: true, reason: "same" }));
    } } }).promise;
    const population = sent.find((i) => i.definition === "mid-market e-commerce companies")!;
    assert.equal(population.kind, "customer_count");
    assert.ok(sent.filter((i) => i.kind === "market_size").length >= 2);
    assert.notEqual(out.findings.tam_sam_som.tam, null);
});

test("a claimed SOM above the stage capture rate, or above the SAM, is a flag", async () => {
    const aggressive = await run({ input: { ...INPUT, claimed_som: { ...INPUT.claimed_som, value: 600_000_000 } } }).promise;
    assert.equal(aggressive.findings.tam_sam_som.som_check!.verdict, "above_benchmark");
    assert.ok(aggressive.findings.flags.some((f) => f.includes("10.0% of SAM") && f.includes("2.0% capture rate")));

    const impossible = await run({ input: { ...INPUT, claimed_som: { ...INPUT.claimed_som, value: 9e9 } } }).promise;
    assert.equal(impossible.findings.tam_sam_som.som_check!.verdict, "exceeds_sam");
    assert.ok(impossible.findings.flags.some((f) => f.includes("larger than the bottom-up SAM")));
});

test("a failed summary call falls back to the template; invalid input and no search are schema-valid failures", async () => {
    const { promise } = run({ llm: { summarizeFails: true } });
    const out = await promise;
    assert.ok(out.findings.summary.includes("Bottom-up TAM"));
    assert.ok(out.findings.limitations.some((l) => l.includes("template")));

    const invalid = await runMarketIntelligenceAgent({ company_id: "" }, options({ search: new FakeSearch([]), llm: fakeLlm({}) }));
    assert.equal(invalid.status, "failed");
    assert.doesNotThrow(() => MarketIntelligenceOutputSchema.parse(invalid));

    const noSearch = await runMarketIntelligenceAgent(INPUT, options({ search: null, llm: fakeLlm({}) }));
    assert.equal(noSearch.status, "failed");
    assert.match(noSearch.findings.limitations[0]!, /SEARXNG_URL/);
});

test("an empty news search for funding retries once on the general web", async () => {
    // Funding stories exist only in the general category, as when SearXNG's news engines are blocked.
    const rules = baseRules().map((r) => (r.results.includes(FUNDING[0]!) ? { ...r, when: (q: string, c: string) => c === "general" && q.includes("help desk software") && q.includes("fund") } : r));
    const { promise, search } = run({ rules });
    const out = await promise;
    assert.ok(search.calls.some((c) => c.category === "news" && c.query.includes("startup raises")));
    assert.ok(search.calls.some((c) => c.category === "general" && c.query.includes("startup raises")));
    const funding = out.findings.market_timing.signals.find((s) => s.name === "funding_velocity")!;
    assert.notEqual(funding.direction, "unknown");
});
