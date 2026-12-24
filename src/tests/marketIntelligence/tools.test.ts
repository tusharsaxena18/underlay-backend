// src\tests\marketIntelligence\tools.test.ts
// Deterministic Market Intelligence tools: figure checks, reconciliation, the market-size builder, timing,
// positioning, the free connectors' parsers and the shared competitor-discovery and table services.
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { DEFAULT_CONFIG } from "../../agents/marketIntelligence/config";
import { readRanks } from "../../agents/marketIntelligence/connectors/tranco";
import { articleFits } from "../../agents/marketIntelligence/connectors/wikipedia";
import { AXES } from "../../agents/marketIntelligence/tools/categories";
import { amountInText, checkFigureReads, checkPopulationReads, currencyCode, scaleInText, scaled } from "../../agents/marketIntelligence/tools/figures";
import { checkFundingReads } from "../../agents/marketIntelligence/tools/funding";
import { annualPrice, buildMarketSize, checkClaimedSom, choosePopulation } from "../../agents/marketIntelligence/tools/marketSize";
import { checkCueReads, placeOnAxes } from "../../agents/marketIntelligence/tools/positioning";
import { reconcile } from "../../agents/marketIntelligence/tools/reconcile";
import { classifyTiming, fundingSignal, searchInterestSignal, trafficSignal } from "../../agents/marketIntelligence/tools/timing";
import { mergeSameProduct, pickDomain, rankNames } from "../../services/competitors/discovery";
import { loadVersionedTable } from "../../services/data/versionedTable";
import {
    StageNormsFileSchema,
    type MarketFigure,
    type MarketIntelInput,
    type ReconciliationResult,
    type SourceText,
    type TimingSignal,
} from "../../types/marketIntelligence";
import { NOW, figure, result, tables } from "./harness";

const config = DEFAULT_CONFIG;

const input = (overrides: Partial<MarketIntelInput> = {}): MarketIntelInput => ({
    company_id: "c1",
    stage: "seed",
    category: "help desk software",
    icp: "mid-market e-commerce companies",
    problem_statement: "Support teams drown in tickets.",
    geography: "US",
    known_competitors: [],
    unit_economics: { target_price_point: 12_000, pricing_model: "annual contract", currency: "USD" },
    sam_constraints: [],
    ...overrides,
});

const source = (index: number, url: string, text: string, published_at: string | null = "2026-03-01"): SourceText =>
    ({ index, title: "Report", url, text, published_at });

const marketFigure = (partial: Partial<MarketFigure> & Pick<MarketFigure, "id" | "value" | "publisher">): MarketFigure => ({
    currency: "USD", market_year: 2026, publish_year: 2026, definition: "help desk software", geography: "US",
    methodology: "top_down_analyst", stated_cagr: null, quote: "q", url: `https://${partial.publisher}/r`, round: 0, ...partial,
});

const matches = (ids: string[]) => ids.map((id) => ({ id, label: "matches" as const, same_category: true, reason: "same" }));

test("figures: the number and its scale must be in the quote; missing metadata asks for the page", () => {
    assert.ok(amountInText(45_000, "about 45,000 companies"));
    assert.ok(!amountInText(50, "valued at $50.3 billion"));
    const sources = [source(0, "https://a.example/r", "The help desk market was $4.2 billion in 2026, says this research report.")];
    const ok = checkFigureReads([figure({ source_index: 0, amount: 4.2, scale: "billion", quote: "$4.2 billion in 2026" })], sources, 0, "f", 2026);
    assert.equal(ok.figures.length, 1);
    assert.equal(ok.figures[0]!.value, 4.2e9);
    assert.equal(ok.figures[0]!.publisher, "a.example");

    const wrongScale = checkFigureReads([figure({ source_index: 0, amount: 4.2, scale: "million", quote: "$4.2 billion in 2026" })], sources, 0, "f", 2026);
    assert.equal(wrongScale.figures.length, 0);
    assert.equal(wrongScale.discarded[0]!.reason, "the number is not in the quote");

    const noMethod = checkFigureReads([figure({ source_index: 0, amount: 4.2, scale: "billion", quote: "$4.2 billion in 2026", methodology_quote: "analyst survey" })], sources, 0, "f", 2026);
    assert.equal(noMethod.needsPage.length, 1);
    assert.equal(noMethod.needsPage[0]!.missing, "methodology");

    const invented = checkFigureReads([figure({ source_index: 0, amount: 9, scale: "billion", quote: "$9 billion" })], sources, 0, "f", 2026);
    assert.equal(invented.discarded[0]!.reason, "quote not found in the source");
});

test("reconcile: $500M vs $8B is high variance, kept as a range and never averaged", () => {
    const figures = [marketFigure({ id: "a", value: 5e8, publisher: "a.com" }), marketFigure({ id: "b", value: 8e9, publisher: "b.com" })];
    const r = reconcile(figures, matches(["a", "b"]), input(), tables(), 2026, 0, config);
    assert.equal(r.variance_flag, "high");
    assert.deepEqual(r.external_range, [5e8, 8e9]);
    assert.ok(!r.figures.some((f) => f.normalized_value === 4.25e9));
    assert.equal(r.needs_retry, true);
    assert.equal(reconcile(figures, matches(["a", "b"]), input(), tables(), 2026, 1, config).needs_retry, false, "only one retry round");
});

test("reconcile: figures within 2x are low variance; one per publisher; broader is an upper bound", () => {
    const figures = [
        marketFigure({ id: "a", value: 1e9, publisher: "a.com" }),
        marketFigure({ id: "a2", value: 9e9, publisher: "a.com", publish_year: 2024 }),
        marketFigure({ id: "b", value: 1.5e9, publisher: "b.com" }),
        marketFigure({ id: "c", value: 2e10, publisher: "c.com" }),
    ];
    const scopes = [...matches(["a", "a2", "b"]), { id: "c", label: "broader" as const, same_category: false, reason: "all customer service software" }];
    const r = reconcile(figures, scopes, input(), tables(), 2026, 0, config);
    assert.equal(r.variance_flag, "low");
    assert.deepEqual(r.external_range, [1e9, 1.5e9]);
    assert.equal(r.figures.find((f) => f.figure_id === "a2")!.role, "excluded");
    assert.equal(r.bounds.upper, 2e10);
    assert.equal(r.needs_retry, false);
});

test("reconcile: older figures are brought forward by the same source's CAGR first, then the table, else excluded", () => {
    const own = marketFigure({ id: "a", value: 1e9, publisher: "a.com", market_year: 2024, stated_cagr: 0.1 });
    const r = reconcile([own], matches(["a"]), input(), tables({ cagr: [{ category: "help desk software", cagr: 0.5 }] }), 2026, 0, config);
    assert.equal(r.figures[0]!.cagr_source, "same_source");
    assert.ok(Math.abs(r.figures[0]!.normalized_value! - 1.21e9) < 1);

    const noRate = marketFigure({ id: "b", value: 1e9, publisher: "b.com", market_year: 2024 });
    const table = reconcile([noRate], matches(["b"]), input(), tables({ cagr: [{ category: "help desk software", cagr: 0.2 }] }), 2026, 0, config);
    assert.equal(table.figures[0]!.cagr_source, "cagr_table");
    assert.ok(Math.abs(table.figures[0]!.normalized_value! - 1.44e9) < 1);

    const none = reconcile([noRate], matches(["b"]), input(), tables(), 2026, 0, config);
    assert.equal(none.figures[0]!.role, "excluded");
    assert.match(none.figures[0]!.excluded_reason!, /not normalized/);
});

test("reconcile: a currency without an FX rate is excluded; drift is flagged when nothing matches", () => {
    const eur = marketFigure({ id: "e", value: 1e9, publisher: "e.com", currency: "EUR" });
    const r = reconcile([eur], matches(["e"]), input(), tables(), 2026, 0, config);
    assert.equal(r.figures[0]!.role, "excluded");
    const converted = reconcile([eur], matches(["e"]), input(), tables({ fx: [{ currency: "EUR", usd_per_unit: 1.1 }] }), 2026, 0, config);
    assert.ok(Math.abs(converted.figures[0]!.normalized_value! - 1.1e9) < 1);

    const broad = reconcile([marketFigure({ id: "x", value: 1e11, publisher: "x.com" })], [{ id: "x", label: "broader", same_category: false, reason: "all software" }], input(), tables(), 2026, 0, config);
    assert.equal(broad.category_drift, true);
    assert.equal(broad.variance_flag, "insufficient_data");

    // A global figure for the same category is broader in scope, but it is not category drift.
    const global = reconcile([marketFigure({ id: "g", value: 1.5e10, publisher: "g.com" })], [{ id: "g", label: "broader", same_category: true, reason: "global, all sizes" }], input(), tables(), 2026, 0, config);
    assert.equal(global.category_drift, false);
    assert.equal(global.bounds.upper, 1.5e10);
});

const noRange: ReconciliationResult = {
    figures: [], comparable_publishers: 0, external_range: null, bounds: { lower: null, upper: null },
    variance_flag: "insufficient_data", spread_ratio: null, needs_retry: false, retry_reason: null, category_drift: false,
};

test("market size: the spec §5 worked example (45,000 × $12,000, 60% SAM, a claimed 2% SOM)", () => {
    const population = { id: "p0", count: 45_000, description: "mid-market e-commerce companies", geography: "US", year: 2026, quote: "45,000", url: "https://p.example", publisher: "p.example" };
    const out = buildMarketSize(
        input({
            sam_constraints: [{ description: "runs on supported platforms", share: 0.6 }],
            claimed_som: { value: 6_480_000, currency: "USD", horizon_years: 3, source: "pitch deck" },
        }),
        "horizontal_saas",
        population,
        { ...noRange, external_range: [4e8, 9e8] },
        tables(),
    );
    assert.equal(out.size.tam, 540_000_000);
    assert.equal(out.size.sam, 324_000_000);
    assert.equal(out.size.som, 6_480_000);
    assert.equal(out.size.som_check!.verdict, "within_benchmark");
    assert.equal(out.size.sanity_check, "inside");
    assert.ok(out.assumptions.some((a) => a.includes("45,000")));
});

test("market size: no claim gives no SOM; an unannualizable price gives no TAM; population must match the ICP", () => {
    const population = { id: "p0", count: 1000, description: "x", geography: "US", year: null, quote: "1,000", url: "u", publisher: "p" };
    const noClaim = buildMarketSize(input(), "marketplace", population, noRange, tables());
    assert.equal(noClaim.size.som, null, "a sourced norm alone never produces a SOM");
    assert.equal(noClaim.size.som_check, null);
    assert.ok(noClaim.limitations.some((l) => l.includes("No SOM")));

    assert.equal(annualPrice(99, "per seat per month")!.annual, 1188);
    assert.equal(annualPrice(5, "usage-based"), null);
    const usage = buildMarketSize(input({ unit_economics: { target_price_point: 5, pricing_model: "usage-based", currency: "USD" } }), "dev_tools", population, noRange, tables());
    assert.equal(usage.size.tam, null);

    const counts = [population, { ...population, id: "p1", count: 500 }];
    assert.equal(choosePopulation(counts, [{ id: "p0", label: "broader", same_category: true, reason: "" }, { id: "p1", label: "matches", same_category: true, reason: "" }])!.count, 500);

    // Per-seat pricing counted once per customer is a floor, and the output says so.
    const perSeat = buildMarketSize(input({ unit_economics: { target_price_point: 49, pricing_model: "per agent per month", currency: "USD" } }), "horizontal_saas", population, noRange, tables());
    assert.equal(perSeat.size.tam, 1000 * 588);
    assert.ok(perSeat.limitations.some((l) => l.includes("one per customer")));

    // With no comparable range, a TAM above a broader market's figure is still caught.
    const aboveBound = buildMarketSize(input(), "horizontal_saas", population, { ...noRange, bounds: { lower: null, upper: 1e6 } }, tables());
    assert.equal(aboveBound.size.sanity_check, "above");
    assert.equal(choosePopulation(counts, []), null);
});

const signal = (partial: Partial<TimingSignal> & Pick<TimingSignal, "name">): TimingSignal =>
    ({ direction: "flat", level: "established", steep: false, source: "s", detail: "d", confidence: 0.5, ...partial });

test("timing: emergent needs low volume and a steep rise; growing rises from a base; missing is unknown, not flat", () => {
    assert.equal(classifyTiming([
        signal({ name: "search_interest", direction: "up", level: "low", steep: true }),
        signal({ name: "funding_velocity", direction: "up", level: "low" }),
        signal({ name: "competitor_traffic", direction: "unknown", level: "low" }),
    ]), "emergent");
    assert.equal(classifyTiming([
        signal({ name: "search_interest", direction: "up" }),
        signal({ name: "funding_velocity", direction: "flat" }),
    ]), "growing");
    assert.equal(classifyTiming([
        signal({ name: "search_interest", direction: "down" }),
        signal({ name: "funding_velocity", direction: "down" }),
        signal({ name: "competitor_traffic", direction: "up" }),
    ]), "declining");
    assert.equal(classifyTiming([signal({ name: "search_interest", direction: "up" }), signal({ name: "funding_velocity", direction: "unknown" })]), "insufficient_data");

    const noTraffic = trafficSignal([{ domain: "a.com", latest_rank: null, rank_change_ratio: null, days: 0 }], config);
    assert.equal(noTraffic.direction, "unknown");
    assert.equal(noTraffic.level, "low");
    assert.equal(searchInterestSignal(null, config).direction, "unknown");

    const views = { article: "Help desk", months: [...Array(12).fill(1000), ...Array(12).fill(3000)] as number[] };
    const rising = searchInterestSignal({ article: views.article, months: views.months.map((v, i) => ({ month: String(i), views: v })) }, config);
    assert.equal(rising.direction, "up");
    assert.equal(rising.steep, true);
    assert.equal(rising.level, "low");
});

test("funding: deals need a quote, a company and a dated source; velocity compares the last 12 months with the 12 before", () => {
    const sources = [
        source(0, "https://n.example/1", "Acme raises $10 million Series A", "2026-10-01"),
        source(1, "https://n.example/2", "Beta raises seed round", null),
    ];
    const { deals, rejected } = checkFundingReads([
        { source_index: 0, company: "Acme", amount: 10, scale: "million", currency: "USD", round: "Series A", year: null, month: null, quote: "Acme raises $10 million Series A" },
        { source_index: 1, company: "Beta", amount: null, scale: "none", currency: null, round: "Seed", year: 2026, month: null, quote: "Beta raises seed round" },
    ], sources, tables());
    assert.equal(deals.length, 1);
    assert.equal(deals[0]!.amount_usd, 1e7);
    assert.equal(rejected, 1, "a year the source does not show is not a date");

    const many = ["2026-10", "2026-08", "2026-05", "2026-02", "2025-09"].map((date, i) => ({ company: `C${i}`, amount_usd: null, round: "Seed", date, quote: "q", url: "u" }));
    const velocity = fundingSignal(many, NOW, config);
    assert.equal(velocity.direction, "up");
    assert.equal(fundingSignal(many.slice(0, 2), NOW, config).direction, "unknown");
});

test("positioning: cues need a quote from the site; position comes from the axis weights; no cues means unplaced", () => {
    const sites = [{ site_id: "0", text: "Start free today. Contact sales for SSO and SOC 2." }];
    const cues = checkCueReads([
        { site_id: "0", cue: "free_tier", quote: "Start free today" },
        { site_id: "0", cue: "enterprise_security", quote: "SSO and SOC 2" },
        { site_id: "0", cue: "many_integrations", quote: "200 integrations" },
    ], sites);
    assert.deepEqual(cues.get("0")!.map((c) => c.cue), ["free_tier", "enterprise_security"]);
    const position = placeOnAxes({ name: "A", is_subject: false, cues: cues.get("0")!, fetched: true }, AXES.dev_tools);
    assert.deepEqual(position, [0.5, 0.5]);
    assert.equal(placeOnAxes({ name: "B", is_subject: false, cues: [], fetched: true }, AXES.dev_tools), null);
});

test("connectors: Tranco week medians give the trend; Wikipedia articles must share the topic's words", () => {
    const days = Array.from({ length: 30 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, rank: i < 15 ? 2000 : 1000 }));
    const reading = readRanks("a.com", days);
    assert.equal(reading.latest_rank, 1000);
    assert.equal(reading.rank_change_ratio, 0.5);
    assert.equal(readRanks("b.com", []).latest_rank, null);

    assert.ok(articleFits("Customer relationship management", "Customer relationship management"));
    assert.ok(!articleFits("help desk software", "Crime"));
});

test("discovery: names need a quote containing them; seeds stay; the startup is excluded; domains match the name", () => {
    const sources = [
        source(0, "https://reviews-a.com/x", "Top alternatives: Zendesk, Freshdesk and Acme Help."),
        source(1, "https://blog-b.com/y", "We compared Zendesk with Help Scout."),
    ];
    const { competitors, rejected } = rankNames([
        { source_index: 0, name: "Zendesk", quote: "Zendesk, Freshdesk" },
        { source_index: 1, name: "Zendesk", quote: "compared Zendesk" },
        { source_index: 0, name: "Acme Help", quote: "Acme Help" },
        { source_index: 1, name: "Help Scout", quote: "made up quote" },
    ], sources, { category: "help desk", seeds: ["Gorgias"], exclude: ["Acme Help"], maxCompetitors: 5, maxSeedQueries: 1 });
    assert.deepEqual(competitors.map((c) => c.name), ["Gorgias", "Zendesk"]);
    assert.equal(competitors[1]!.mentions, 2);
    assert.equal(rejected, 2);

    assert.equal(pickDomain("Zendesk", [result("Zendesk - G2", "https://www.g2.com/zendesk", ""), result("Zendesk", "https://www.zendesk.com/", "")]), "zendesk.com");
    assert.equal(pickDomain("Notion", [result("x", "https://www.notion.so/", "")]), "notion.so");
    assert.equal(pickDomain("Acme", [result("x", "https://wikipedia.org/wiki/Acme", "")]), null);
    assert.equal(pickDomain("Computer", [result("x", "https://www.computerhope.com/", "")]), null, "another company that starts with the name");
    assert.equal(pickDomain("Gorgias", [result("x", "https://www.gorgiashq.com/", "")]), "gorgiashq.com");
    assert.equal(pickDomain("Atlassian Service Collection", [result("Atlassian Service Collection | Atlassian", "https://www.atlassian.com/", "")]), "atlassian.com");
    assert.equal(pickDomain("Help Scout", [result("Help.com - live chat", "https://www.help.com/", "")]), null, "a prefix page that never names the product");
    assert.equal(pickDomain("Help Scout", [
        result("Help Scout vs Help.com", "https://www.help.com/", "Help Scout alternative"),
        result("Help Scout", "https://www.helpscout.com/", ""),
    ]), "helpscout.com", "an exact domain beats an earlier prefix match");
});

test("claimed SOM check: currency conversion, missing benchmark, horizon mismatch and no SAM", () => {
    const market = { tam: 1e9, sam: 5e8, currency: "USD" };
    const claim = (overrides: Partial<NonNullable<MarketIntelInput["claimed_som"]>> = {}): MarketIntelInput =>
        input({ claimed_som: { value: 5_000_000, currency: "USD", horizon_years: 3, source: "deck", ...overrides } });

    // ₹50 crore at 0.012 USD/INR is $6M: 1.2% of SAM, within the 2% fixture rate.
    const inr = checkClaimedSom(claim({ value: 500_000_000, currency: "INR" }), "horizontal_saas", market, tables({ fx: [{ currency: "INR", usd_per_unit: 0.012 }] }));
    assert.ok(Math.abs(inr.som! - 6_000_000) < 1e-6);
    assert.equal(inr.check!.claimed_currency, "INR");
    assert.equal(inr.check!.verdict, "within_benchmark");

    const unknownFx = checkClaimedSom(claim({ currency: "BRL" }), "horizontal_saas", market, tables());
    assert.equal(unknownFx.som, null);
    assert.equal(unknownFx.check!.verdict, "not_comparable", "the claim is kept but not converted with a guessed rate");

    const noNorm = checkClaimedSom(claim(), "horizontal_saas", market, tables({ norms: [] }));
    assert.equal(noNorm.check!.verdict, "no_benchmark");
    assert.equal(noNorm.check!.share_of_sam, 0.01);
    assert.equal(noNorm.check!.share_of_tam, 0.005);

    const otherHorizon = checkClaimedSom(claim({ horizon_years: 5 }), "horizontal_saas", market, tables());
    assert.equal(otherHorizon.check!.verdict, "no_benchmark", "a 3-year rate is not stretched to 5 years");
    assert.ok(otherHorizon.limitations.some((l) => l.includes("not compared")));

    const noSam = checkClaimedSom(claim(), "horizontal_saas", { tam: null, sam: null, currency: "USD" }, tables());
    assert.equal(noSam.som, 5_000_000);
    assert.equal(noSam.check!.verdict, "not_comparable");
});

test("competitors: one product named two ways merges; two products of one company stay separate", () => {
    const record = (name: string, domain: string | null, mentions: number) => ({ name, domain, from_seed: false, mentions, evidence: [`${name} quote`] });
    const merged = mergeSameProduct([
        record("Busy", "busy.in", 1),
        record("Zoho Books", "zoho.com", 2),
        record("BUSY Accounting", "busy.in", 3),
        record("Zoho Desk", "zoho.com", 1),
        record("Busy Bee", null, 1),
    ]);
    assert.deepEqual(merged.map((c) => c.name), ["Busy", "Zoho Books", "Zoho Desk", "Busy Bee"]);
    assert.equal(merged[0]!.mentions, 3);
    assert.deepEqual(merged[0]!.evidence, ["Busy quote", "BUSY Accounting quote"]);
});

test("versioned tables: REPLACE placeholders are never used and a missing file is a warning, not a crash", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mi-tables-"));
    const file = path.join(dir, "norms.json");
    fs.writeFileSync(file, JSON.stringify({ entries: [
        { stage: "seed", category_type: "*", capture_rate: 0.02, horizon_years: 3, source: "REPLACE with a real source", as_of: "2026-01-01" },
    ] }));
    const loaded = loadVersionedTable(file, StageNormsFileSchema, "Stage-norms table");
    assert.equal(loaded.entries.length, 0);
    assert.match(loaded.warning!, /placeholder/);
    assert.match(loadVersionedTable(path.join(dir, "missing.json"), StageNormsFileSchema, "X").warning!, /not found/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("Indian numbers: lakh and crore scales, Indian digit grouping and the Rs prefix", () => {
    assert.ok(amountInText(857_700, "Rs. 8,57,700 crore by 2035"));
    assert.ok(amountInText(45_000, "about 45,000 companies"), "Western grouping still works");
    assert.ok(scaleInText("crore", "6.3 crore MSMEs") && scaleInText("crore", "₹1,200 cr"));
    assert.ok(scaleInText("lakh", "45 lakh units") && !scaleInText("lakh", "6.3 crore MSMEs"));
    assert.equal(scaled(6.3, "crore"), 63_000_000);
    assert.equal(currencyCode(null, "Rs. 1,200 crore"), "INR");
    assert.equal(currencyCode(null, "users grew 20%"), null, "\"rs\" inside a word is not a currency");

    const sources = [source(0, "https://msme.gov.in/r", "India has about 6.3 crore MSMEs, according to the Ministry of MSME annual report.")];
    const { counts } = checkPopulationReads([
        { source_index: 0, amount: 6.3, scale: "crore", description: "MSMEs in India", geography: "India", year: 2025, quote: "about 6.3 crore MSMEs" },
    ], sources);
    assert.equal(counts[0]!.count, 63_000_000);
});

test("population: counts must quote the number", () => {
    const sources = [source(0, "https://c.example", "There are about 45,000 mid-market e-commerce companies in the US.")];
    const { counts, rejected } = checkPopulationReads([
        { source_index: 0, amount: 45_000, scale: "none", description: "mid-market e-commerce companies", geography: "US", year: null, quote: "about 45,000 mid-market e-commerce companies" },
        { source_index: 0, amount: 60_000, scale: "none", description: "x", geography: null, year: null, quote: "about 45,000 mid-market" },
    ], sources);
    assert.equal(counts.length, 1);
    assert.equal(counts[0]!.count, 45_000);
    assert.equal(rejected, 1);
});
