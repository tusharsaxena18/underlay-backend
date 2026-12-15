// src\tests\aiVisibility\analysisModules.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkCompetitors, rivalsForComparisons, type BenchmarkInput } from "../../agents/aiVisibility/tools/benchmarkCompetitors";
import { computeScores } from "../../agents/aiVisibility/tools/calculateVisibilityScore";
import { computeDeltas, NO_BASELINE } from "../../agents/aiVisibility/tools/compareLongitudinalRuns";
import { createPageFetcher, fetchSurfaces, findConsistencyIssues, isFetchableUrl, snapshotFromHtml, surfaceUrls } from "../../agents/aiVisibility/tools/consistencyAudit";
import { buildRecommendations } from "../../agents/aiVisibility/tools/recommendations";
import { buildSourceTrace, createSerpApiSearch, type SerpSearch } from "../../agents/aiVisibility/tools/sourceTrace";
import { validateStartupInput } from "../../agents/aiVisibility/tools/validateStartupInput";
import { failedReport } from "../../agents/aiVisibility/tools/assembleReport";
import { parseResponse } from "../../agents/aiVisibility/tools/parsing/parseResponse";
import type { ScoreResult } from "../../types/aiVisibility";
import { config, GROUND_TRUTH, parseCtx, parsed, raw } from "./helpers";

const cfg = config();

// ---- input validation ----

const BASE = { startup_name: "Ledgerly", icp: "freelancers", problem_statement: "invoicing", category: "bookkeeping", competitors: ["QuickBooks", "quickbooks", "Ledgerly", "Wave"], ground_truth: {} };

test("validation de-duplicates competitors and drops the startup's own name", () => {
    assert.deepEqual(validateStartupInput(BASE).input?.competitors, ["QuickBooks", "Wave"]);
});

test("empty strings and blank differentiators count as missing, not as values; bad dates are dropped", () => {
    const result = validateStartupInput({ ...BASE, ground_truth: { product_description: "   ", key_differentiators: ["", " "], current_stage: "Seed", field_last_updated: { pricing_model: "not a date", current_stage: "2026-01-02" } } });
    assert.deepEqual(result.missingFields.sort(), ["founding_year", "key_differentiators", "pricing_model", "product_description"]);
    assert.equal(result.groundTruthCompleteness, 0.2);
    assert.deepEqual(result.groundTruth?.field_last_updated, { current_stage: "2026-01-02" });
    assert.ok(result.warnings.some((w) => w.includes("ground_truth.pricing_model is missing")));
});

test("the legacy tier field is accepted with a deprecation warning, and missing top-level fields are rejected with reasons", () => {
    assert.ok(validateStartupInput({ ...BASE, tier: 2 }).warnings.some((w) => w.includes("deprecated")));
    const bad = validateStartupInput({ startup_name: "X" });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.startsWith("icp")));
});

// ---- source trace ----

const answer = (id: string, text: string, citations: string[], type: "category" | "problem" = "category") =>
    raw({ response_id: id, query_id: id, query_type: type, query_text: `query ${id}`, response_text: text, citations });

test("the source trace ranks cited domains from competitor answers, flags where the startup is absent, and skips competitors' own sites", async () => {
    const responses = [
        answer("a", "Try QuickBooks or FreshBooks for this.", ["https://www.g2.com/a", "https://quickbooks.intuit.com/pricing"]),
        answer("b", "QuickBooks is the standard choice.", ["https://www.g2.com/b", "https://www.reddit.com/r/freelance"]),
        answer("c", "Ledgerly and Wave are options.", ["https://www.capterra.com/c"]),
        answer("d", "Nothing relevant here at all.", ["https://unrelated.example/x"]),
    ];
    const startupParsed = [parsed({ response_id: "c", mentioned: true })];
    const result = await buildSourceTrace({ responses, startupParsed, startupName: "Ledgerly", competitors: ["QuickBooks", "FreshBooks", "Wave"], ownSurfaces: [], serp: null, config: cfg });

    assert.deepEqual(result.entries.map((e) => e.domain), ["g2.com", "capterra.com", "reddit.com"]);
    assert.equal(result.entries[0]?.competitor_citations, 2);
    assert.equal(result.entries[0]?.startup_present, false);
    assert.equal(result.entries.find((e) => e.domain === "capterra.com")?.startup_present, true);
    assert.match(result.entries[0]?.how_to_get_listed ?? "", /G2/);
    assert.ok(!result.entries.some((e) => e.domain.includes("quickbooks")), "a competitor's own site is not a listing target");
    assert.ok(result.limitations.some((l) => l.includes("SerpAPI is not configured")));
});

test("SerpAPI results add to the trace, mark where the startup appears, and a failed lookup is an error, not a crash", async () => {
    const responses = [answer("a", "QuickBooks leads the category.", [])];
    let call = 0;
    const serp: SerpSearch = async () => {
        call += 1;
        if (call === 2) throw new Error("SerpAPI returned HTTP 500");
        return [{ url: "https://www.g2.com/best", title: "Best bookkeeping software", snippet: "Ledgerly and QuickBooks reviewed" }, { url: "https://zapier.com/blog/x", title: "Roundup" }];
    };
    const manyQueries = [answer("a", "QuickBooks leads.", []), answer("b", "QuickBooks again.", [])];
    const result = await buildSourceTrace({ responses: manyQueries, startupParsed: [], startupName: "Ledgerly", competitors: ["QuickBooks"], ownSurfaces: [], serp, config: cfg });
    assert.equal(result.errors.length, 1);
    assert.ok(result.entries.find((e) => e.domain === "g2.com")?.signals.includes("serp_mentions_startup"));
    assert.equal(result.entries.find((e) => e.domain === "g2.com")?.startup_present, true);
    assert.equal(result.entries.find((e) => e.domain === "zapier.com")?.startup_present, false);
    void responses;
});

test("the SerpAPI client maps results and never puts the API key in an error message", async () => {
    let requested = "";
    const ok = createSerpApiSearch("SECRET-KEY", cfg, (async (url: URL | string) => {
        requested = String(url);
        return { ok: true, status: 200, json: async () => ({ organic_results: [{ link: "https://a.example/x", title: "T", snippet: "S" }, { title: "no link" }] }) };
    }) as unknown as typeof fetch);
    assert.deepEqual(await ok("best tool"), [{ url: "https://a.example/x", title: "T", snippet: "S" }]);
    assert.match(requested, /api_key=SECRET-KEY/);

    const failing = createSerpApiSearch("SECRET-KEY", cfg, (async () => ({ ok: false, status: 429, json: async () => ({}) })) as unknown as typeof fetch);
    await assert.rejects(failing("q"), (error: Error) => !error.message.includes("SECRET-KEY") && /HTTP 429/.test(error.message));
});

// ---- consistency audit ----

const PAGE = (title: string, description: string, body = "") => `<html><head><title>${title}</title><meta name="description" content="${description}"><meta property="og:title" content="${title}"></head><body><h1>${title}</h1>${body}</body></html>`;

test("surface pages are reduced to tagline, description, pricing and stage", () => {
    const html = PAGE("Ledgerly: bookkeeping on autopilot", "AI bookkeeping for freelancers &amp; solo consultants", "<p>Plans cost $29 per month on a subscription.</p><p>We raised a Seed round.</p><script>var x = '$1 per month';</script>");
    const snap = snapshotFromHtml("website", "https://ledgerly.example", html);
    assert.equal(snap.tagline, "Ledgerly: bookkeeping on autopilot");
    assert.equal(snap.description, "AI bookkeeping for freelancers & solo consultants");
    assert.deepEqual(snap.pricing_model?.prices, [{ amount: 29, period: "month" }]);
    assert.equal(snap.current_stage, "seed");
});

test("only public http(s) addresses are fetched", () => {
    for (const bad of ["http://localhost/x", "http://127.0.0.1/x", "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/latest", "ftp://example.com/", "file:///etc/passwd", "not a url", "http://db.internal/"]) {
        assert.equal(isFetchableUrl(bad), false, bad);
    }
    assert.equal(isFetchableUrl("https://www.g2.com/products/ledgerly"), true);
    return assert.rejects(createPageFetcher(cfg)("http://127.0.0.1/secret"), /public http/);
});

test("an unreachable surface is reported, not hidden", async () => {
    const input = { ...BASE, ground_truth: {}, public_surfaces: { website: "https://ledgerly.example", linkedin: "https://linkedin.com/company/ledgerly" } };
    const { snapshots, errors } = await fetchSurfaces(input as never, async (url) => (url.includes("linkedin") ? { status: 999, body: "" } : { status: 200, body: PAGE("Ledgerly", "AI bookkeeping") }));
    assert.equal(snapshots.find((s) => s.surface === "linkedin")?.reachable, false);
    assert.equal(snapshots.find((s) => s.surface === "website")?.reachable, true);
    assert.ok(errors.some((e) => e.message.includes("linkedin could not be fetched")));
    assert.deepEqual(surfaceUrls(input as never).map((s) => s.surface), ["website", "linkedin"]);
});

test("contradictions between surfaces and against the ground truth are reported with surface, field and both values", () => {
    const website = snapshotFromHtml("website", "https://w", PAGE("Ledgerly: AI bookkeeping", "AI bookkeeping assistant that categorizes expenses for freelancers", "<p>Subscription at $19 per month.</p>"));
    const g2 = snapshotFromHtml("g2", "https://g2", PAGE("Ledgerly", "Enterprise payroll platform for large manufacturers", "<p>Pay-as-you-go pricing from $2 per transaction. We raised a Series C round.</p>"));
    const issues = findConsistencyIssues([website, g2], GROUND_TRUTH, cfg);

    const fields = issues.map((i) => `${i.surface}:${i.field}:${i.conflicts_with}`);
    assert.ok(fields.includes("g2:product_description:ground_truth"));
    assert.ok(fields.includes("g2:pricing_model:ground_truth"));
    assert.ok(fields.includes("g2:current_stage:ground_truth"));
    assert.ok(fields.includes("g2:description:website"), "surfaces contradict each other");
    const pricing = issues.find((i) => i.surface === "g2" && i.field === "pricing_model");
    assert.equal(pricing?.conflicting_value, "Subscription, $19 per month");
    assert.ok(!issues.some((i) => i.surface === "website" && i.conflicts_with === "ground_truth"), "the consistent surface has no issue against the ground truth");
});

test("consistent surfaces produce no issues, and unreachable ones are ignored", () => {
    const a = snapshotFromHtml("website", "https://w", PAGE("Ledgerly: AI bookkeeping for freelancers", "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers"));
    const b = snapshotFromHtml("linkedin", "https://l", PAGE("Ledgerly: AI bookkeeping for freelancers", "AI bookkeeping assistant that categorizes expenses and chases invoices for freelancers"));
    assert.deepEqual(findConsistencyIssues([a, b, { surface: "g2", url: "https://g", reachable: false, error: "HTTP 403" }], GROUND_TRUTH, cfg), []);
});

// ---- competitor benchmarking ----

const benchInput = (rawResponses: ReturnType<typeof raw>[], startupResponses: ReturnType<typeof parsed>[]): BenchmarkInput => ({
    raw: rawResponses, startupResponses, startupName: "Ledgerly", competitors: ["QuickBooks", "Wave"], groundTruth: GROUND_TRUTH,
    category: "bookkeeping software", categoryTerms: ["bookkeeping", "software"], config: cfg,
});

test("benchmarking reuses the startup's own answers: mention rate, position, sentiment and the queries each competitor wins", () => {
    const answers = [
        answer("q1", "Top tools:\n1. QuickBooks: the best choice, highly recommended.\n2. Wave: free.\n", []),
        answer("q2", "Top tools:\n1. Wave: simple.\n2. **Ledgerly**: new bookkeeping software for freelancers.\n", []),
        answer("q3", "Top tools:\n1. FreshBooks.\n", []),
    ];
    const startup = [
        parsed({ response_id: "q1", query_id: "q1", mentioned: false, position_score: null }),
        parsed({ response_id: "q2", query_id: "q2", mentioned: true, position_score: 0.5 }),
        parsed({ response_id: "q3", query_id: "q3", mentioned: false, position_score: null }),
    ];
    const { stats } = benchmarkCompetitors(benchInput(answers, startup));
    const quickbooks = stats.find((s) => s.competitor === "QuickBooks")!;
    const wave = stats.find((s) => s.competitor === "Wave")!;

    assert.ok(Math.abs((quickbooks.their_mention_rate as number) - 1 / 3) < 1e-9);
    assert.ok(Math.abs((quickbooks.our_mention_rate as number) - 1 / 3) < 1e-9);
    assert.deepEqual(quickbooks.queries_they_win, ["q1"], "mentioned where the startup is not");
    assert.deepEqual(wave.queries_they_win.sort(), ["q1", "q2"].sort(), "in q2 Wave outranks the startup");
    assert.equal(quickbooks.their_sentiment_score, 1);
    assert.ok(wave.their_avg_position_score !== null);
});

test("comparison answers are parsed for the named competitor so share of voice can be measured", () => {
    const comparison = raw({ response_id: "c1", query_id: "cmp_01__quickbooks", query_type: "comparison", response_text: "**Ledgerly** is a newer bookkeeping tool for freelancers, while **QuickBooks** is an established suite; QuickBooks has more integrations, and QuickBooks costs more." });
    const startup = parseResponse(comparison, parseCtx());
    const rivals = rivalsForComparisons([comparison], new Map([["cmp_01__quickbooks", "QuickBooks"]]), { startupName: "Ledgerly", competitors: ["QuickBooks"], groundTruth: GROUND_TRUTH, category: "bookkeeping software", categoryTerms: ["bookkeeping"], config: cfg });
    assert.equal(rivals.length, 1);
    assert.equal(rivals[0]?.mention_count, 3);
    assert.equal(startup.mention_count, 1);
    const score = computeScores({ startupResponses: [startup], competitorComparisons: rivals, competitorStats: null, accuracyEntries: [], groundTruth: GROUND_TRUTH, queriedModels: ["gemini"] }, cfg);
    assert.ok(Math.abs((score.scores.competitive_fairness as number) - (0.25 / 0.75)) < 1e-9);
});

// ---- recommendations ----

const SCORE: ScoreResult = {
    scores: { mention_rate: 0, position: null, accuracy: 0.4, sentiment: null, competitive_fairness: null }, composite: 0.1, dimensions_included: ["mention_rate", "accuracy"],
    weights_used: {}, mention_rate_by_model: { gemini: 0, claude: 0.1, perplexity: 0.9, chatgpt: null, grok: null }, mention_rate_by_query_type: {}, non_mention_count: 5, fairness_basis: "not_evaluable", limitations: [],
};

test("recommendations are per model, grounded in config heuristics, and each cites the finding that triggered it", () => {
    const recs = buildRecommendations({
        score: SCORE, queriedModels: ["gemini", "claude", "perplexity"],
        accuracyEntries: [{ model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "c", truth: "t", query_id: "q", response_id: "r", method: "structured" }],
        groundTruth: GROUND_TRUTH,
        cutoffFlags: [{ model: "gemini", field: "pricing_model", stale_value: "$19", current_value: "$29", query_id: "q", reason: "model_cutoff_precedes_update", surfaces_to_update_first: ["g2", "website"] }],
        sourceTrace: [{ domain: "g2.com", competitor_citations: 4, startup_present: false, signals: [], how_to_get_listed: "Create or claim a vendor profile on G2 and collect customer reviews." }],
        consistencyIssues: [{ surface: "g2", field: "tagline", value: "a", conflicts_with: "website", conflicting_value: "b" }],
        competitorStats: [{ competitor: "QuickBooks", their_mention_rate: 0.8, our_mention_rate: 0, their_avg_position_score: 1, their_sentiment_score: 1, queries_they_win: ["q1", "q2"], determinable_responses: 10 }],
        config: cfg,
    });

    assert.ok(recs.every((r) => r.triggered_by.length > 0), "every recommendation cites its trigger");
    const gemini = recs.filter((r) => r.model === "gemini");
    assert.ok(gemini.some((r) => /Google Business Profile/.test(r.action) && r.priority === "high" && r.triggered_by.includes("mention_rate_by_model.gemini=0.00")));
    assert.ok(gemini.some((r) => r.action.includes('still states "$19"') && r.action.includes("g2, website")));
    assert.ok(recs.some((r) => r.model === "claude" && /G2/.test(r.action) && r.triggered_by.includes("source_trace[g2.com]")), "Claude has no fixed heuristic, so it is advised from the observed source trace");
    assert.ok(!recs.some((r) => r.model === "perplexity"), "a model with a healthy mention rate gets no mention-rate advice");
    assert.ok(recs.some((r) => r.model === "all" && r.triggered_by.includes("consistency_issues")));
    const order = recs.map((r) => ({ high: 0, medium: 1, low: 2 })[r.priority]);
    assert.deepEqual(order, [...order].sort());
});

test("the heuristics come from config, so changing the config changes the advice", () => {
    const custom = config({ model_heuristics: { gemini: { label: "Gemini", focus: "x", actions: ["Do the custom thing."] } } });
    const recs = buildRecommendations({ score: SCORE, queriedModels: ["gemini"], accuracyEntries: [], groundTruth: GROUND_TRUTH, cutoffFlags: [], sourceTrace: [], consistencyIssues: [], competitorStats: null, config: custom });
    assert.equal(recs[0]?.action, "Do the custom thing.");
});

// ---- longitudinal deltas ----

const outputWith = (composite: number, byModel: Record<string, number | null>, dims: Record<string, number | null>, version = "v2") => {
    const base = failedReport({ runId: "r", runTimestamp: "2026-12-01T00:00:00.000Z", startupName: "Ledgerly", reason: "x", config: cfg });
    return {
        ...base,
        findings: { ...base.findings, metrics: { ...base.findings.metrics, composite_visibility_score: composite, mention_rate_by_model: byModel, mention_rate_by_query_type: { category: 0.5 } } },
        scoring_details: { ...base.scoring_details, scoring_version: version, component_scores: dims },
    };
};

test("deltas are computed per dimension, model and query type, with large swings flagged", () => {
    const previous = outputWith(0.5, { gemini: 0.4, grok: null }, { mention_rate: 0.4, accuracy: 0.9 });
    const current = outputWith(0.7, { gemini: 0.7, grok: null }, { mention_rate: 0.7, accuracy: 0.85 });
    const { deltas } = computeDeltas(current, { run_id: "prev", output: previous }, 0.15);
    assert.equal(deltas.baseline_run_id, "prev");
    assert.equal(deltas.composite, 0.2);
    assert.equal(deltas.by_model.gemini, 0.3);
    assert.equal(deltas.by_model.grok, null);
    assert.equal(deltas.by_dimension.accuracy, -0.05);
    assert.equal(deltas.by_query_type.category, 0);
    assert.deepEqual(deltas.large_swings.map((s) => `${s.scope}:${s.name}`).sort(), ["composite:composite", "dimension:mention_rate", "model:gemini"]);
});

test("the swing threshold is configurable", () => {
    const previous = outputWith(0.5, { gemini: 0.5 }, { mention_rate: 0.5 });
    const current = outputWith(0.52, { gemini: 0.52 }, { mention_rate: 0.52 });
    assert.equal(computeDeltas(current, { run_id: "p", output: previous }, 0.01).deltas.large_swings.length, 3);
    assert.equal(computeDeltas(current, { run_id: "p", output: previous }, 0.5).deltas.large_swings.length, 0);
});

test("no previous run, or a previous run under another scoring version, yields no deltas and says why", () => {
    const current = outputWith(0.5, { gemini: 0.5 }, { mention_rate: 0.5 });
    const none = computeDeltas(current, null, 0.15);
    assert.deepEqual(none.deltas, NO_BASELINE);
    assert.match(none.limitations[0] ?? "", /No previous run/);
    const old = computeDeltas(current, { run_id: "old", output: outputWith(0.9, { gemini: 0.9 }, { mention_rate: 0.9 }, "v1") }, 0.15);
    assert.equal(old.deltas.composite, null);
    assert.equal(old.deltas.baseline_run_id, "old");
    assert.match(old.limitations[0] ?? "", /scoring version v1/);
});

test("source-trace limitations never contradict each other when there are no citations and no SerpAPI", async () => {
    const result = await buildSourceTrace({ responses: [answer("a", "QuickBooks leads.", [])], startupParsed: [], startupName: "Ledgerly", competitors: ["QuickBooks"], ownSurfaces: [], serp: null, config: cfg });
    assert.deepEqual(result.entries, []);
    assert.equal(result.limitations.length, 1);
    assert.match(result.limitations[0] ?? "", /no citations and SerpAPI is not configured/);
});

test("with SerpAPI configured but no citations, the trace says it relies on SerpAPI", async () => {
    const result = await buildSourceTrace({ responses: [answer("a", "QuickBooks leads.", [])], startupParsed: [], startupName: "Ledgerly", competitors: ["QuickBooks"], ownSurfaces: [], serp: async () => [], config: cfg });
    assert.match(result.limitations.join(" "), /relies on SerpAPI results only/);
});
