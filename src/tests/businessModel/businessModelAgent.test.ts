// src\tests\businessModel\businessModelAgent.test.ts
// Runs the full LangGraph pipeline offline with stubbed LLM steps.
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { runBusinessModelAgent, type BusinessModelAgentOptions } from "../../agents/businessModel/businessModelAgent";
import { BenchmarkProvider } from "../../agents/businessModel/tools/benchmarks";
import { FileTraceStore, InMemoryTraceStore } from "../../agents/businessModel/tools/trace";
import { BusinessModelOutputSchema, type BusinessModelLlmSteps } from "../../types/businessModel";
import {
    BENCHMARK_FIXTURE,
    DERIVABLE_DECK,
    DERIVABLE_MAPPER,
    EMPTY_DECK,
    EMPTY_USD_MAPPER,
    NO_MOAT,
    STATED_DECK,
    STATED_MAPPER,
    STATED_MOAT,
    baseInput,
    stubSteps,
} from "./fixtures/sampleDecks";
import { writeMinimalPdf } from "./fixtures/minimalPdf";

function options(llmSteps: BusinessModelLlmSteps, traceStore = new InMemoryTraceStore()): BusinessModelAgentOptions & { traceStore: InMemoryTraceStore } {
    return {
        llmSteps,
        traceStore,
        benchmarks: new BenchmarkProvider({ filePath: BENCHMARK_FIXTURE, now: () => new Date("2026-12-14") }),
        ingestionCacheDir: null,
    };
}

const flagged = (flags: string[], category: string) => flags.some((f) => f.includes(`] ${category}:`));
const fail = (message: string) => async (): Promise<never> => { throw new Error(message); };

test("fully stated deck: every metric extracted, verified, success", async () => {
    const opts = options(stubSteps(STATED_MAPPER, STATED_MOAT));
    const out = await runBusinessModelAgent(baseInput(STATED_DECK), opts);

    assert.doesNotThrow(() => BusinessModelOutputSchema.parse(out));
    assert.equal(out.agent_name, "business_model");
    assert.equal(out.status, "success");
    assert.equal(out.source_type, "verified");
    assert.equal(out.confidence, 0.9);

    const m = out.findings.metrics;
    assert.equal(m.cac.value, 1200);
    assert.equal(m.cac.provenance, "extracted");
    assert.equal(m.cac.source, "Slide 8");
    assert.equal(m.gross_margin_pct.value, 75);
    assert.equal(m.pricing_strategy.provenance, "extracted");
    assert.deepEqual(m.moat_type.value, ["network_effects"]);

    // The duplicate LLM flag is dropped; the new one is kept.
    assert.ok(flagged(out.findings.flags, "Customer Concentration"));
    assert.ok(!out.findings.flags.some((f) => f.includes("dup")));
    assert.ok(!out.sources_used.includes("benchmark-dataset"));
    assert.ok(opts.traceStore.traces.has(out.raw_trace_id));
});

test("derivable deck: metrics inferred with derivation steps and MEDIUM provenance flags", async () => {
    const out = await runBusinessModelAgent(baseInput(DERIVABLE_DECK), options(stubSteps(DERIVABLE_MAPPER, NO_MOAT)));
    const m = out.findings.metrics;

    assert.equal(out.source_type, "inferred");
    assert.equal(m.cac.value, 500);
    assert.equal(m.ltv.value, 1875);
    assert.equal(m.payback_period_months.value, 6.67);
    assert.equal(m.gross_margin_pct.value, 75);
    for (const metric of [m.cac, m.ltv, m.payback_period_months, m.gross_margin_pct]) {
        assert.equal(metric.provenance, "inferred");
        assert.ok(metric.derivation_steps && metric.derivation_steps.length > 0);
    }
    assert.ok(flagged(out.findings.flags, "CAC Provenance"));
    assert.ok(flagged(out.findings.flags, "Moat Missing"));
    assert.ok(out.confidence < 0.9);
});

test("deck with no numbers: benchmarked metrics are labelled as such and drag confidence down", async () => {
    const out = await runBusinessModelAgent(baseInput(EMPTY_DECK), options(stubSteps(EMPTY_USD_MAPPER, NO_MOAT)));
    const m = out.findings.metrics;

    assert.equal(out.status, "partial");
    assert.equal(out.source_type, "benchmark");
    assert.ok(out.confidence <= 0.3, `confidence ${out.confidence}`);
    assert.equal(m.cac.provenance, "benchmarked");
    assert.match(m.cac.source, /TEST FIXTURE/);
    assert.equal(m.payback_period_months.value, null);
    assert.ok(out.sources_used.includes("benchmark-dataset"));
    assert.ok(out.findings.flags[0]?.startsWith("[HIGH]"));
    assert.ok(flagged(out.findings.flags, "CAC Provenance"));
    assert.ok(flagged(out.findings.flags, "Pricing Missing"));
});

test("a failed moat call degrades to partial without claiming there is no moat", async () => {
    const out = await runBusinessModelAgent(
        baseInput(STATED_DECK),
        options(stubSteps(STATED_MAPPER, STATED_MOAT, { classifyMoat: fail("moat LLM down") })),
    );
    assert.equal(out.status, "partial");
    assert.equal(out.findings.metrics.moat_type.value, null);
    assert.ok(flagged(out.findings.flags, "Moat Not Assessed"));
    assert.ok(!flagged(out.findings.flags, "Moat Missing"));
    assert.ok(!out.sources_used.includes("gemini-moat-classifier"));
    // Unit economics are unaffected.
    assert.equal(out.findings.metrics.cac.provenance, "extracted");
});

test("a failed narrative call falls back to a deterministic summary", async () => {
    const out = await runBusinessModelAgent(
        baseInput(STATED_DECK),
        options(stubSteps(STATED_MAPPER, STATED_MOAT, { narrate: fail("narrative LLM down") })),
    );
    assert.equal(out.status, "partial");
    assert.match(out.findings.summary, /4 of 4 unit-economics metrics were resolved/);
    assert.ok(!out.sources_used.includes("gemini-narrative"));
});

test("invalid input fails cleanly with a trace", async () => {
    const opts = options(stubSteps(STATED_MAPPER, STATED_MOAT));
    const out = await runBusinessModelAgent({ startup_name: "", document: STATED_DECK }, opts);

    assert.doesNotThrow(() => BusinessModelOutputSchema.parse(out));
    assert.equal(out.status, "failed");
    assert.equal(out.confidence, 0);
    assert.match(out.findings.flags[0] ?? "", /invalid input/);
    assert.ok(opts.traceStore.traces.has(out.raw_trace_id));
});

test("a failed field mapper fails the run instead of silently benchmarking everything", async () => {
    const out = await runBusinessModelAgent(
        baseInput(STATED_DECK),
        options(stubSteps(STATED_MAPPER, STATED_MOAT, { mapFields: fail("mapper LLM down") })),
    );
    assert.equal(out.status, "failed");
    assert.match(out.findings.flags[0] ?? "", /field mapping failed/);
});

test("a missing PDF fails at ingestion", async () => {
    const out = await runBusinessModelAgent(baseInput("/no/such/deck.pdf"), options(stubSteps(STATED_MAPPER, STATED_MOAT)));
    assert.equal(out.status, "failed");
    assert.match(out.findings.flags[0] ?? "", /PDF file not found/);
});

test("PDF deck: text layer and vision pass both feed the mapper, chart reads are penalised", async () => {
    const pdf = writeMinimalPdf("Acme Analytics pitch deck. Pricing $200 per seat per month. Gross margin chart on slide 1.");
    let renderedDoc = "";
    const chartMapper = {
        ...STATED_MAPPER,
        fields: [
            ...STATED_MAPPER.fields.filter((f) => f.field !== "gross_margin_pct"),
            { field: "gross_margin_pct" as const, value: 72, unit: "%", slide: 1, read_from: "chart" as const, evidence: "margin bar chart", low: 68, high: 76 },
        ],
    };
    const steps = stubSteps(chartMapper, STATED_MOAT, {
        extractVision: async () => ({
            slides: [{ slide: 1, text: "Gross margin bar chart trending to 72%" }],
            tables: [],
            metrics: [{ label: "Gross margin", value: 72, low: 68, high: 76, unit: "%", slide: 1, read_from: "chart", context: "bar chart" }],
        }),
        mapFields: async (doc) => {
            renderedDoc = doc;
            return chartMapper;
        },
    });

    const out = await runBusinessModelAgent(baseInput(pdf), options(steps));
    assert.equal(out.status, "success");
    assert.deepEqual(out.sources_used.slice(0, 2), ["pdf-parse-fork", "gemini-vision-extraction"]);
    assert.match(renderedDoc, /\[pdf-text slide 1\] Acme Analytics pitch deck/);
    assert.match(renderedDoc, /read from chart/);

    const gm = out.findings.metrics.gross_margin_pct;
    assert.equal(gm.confidence, 0.75);
    assert.deepEqual(gm.range, { low: 68, high: 76 });
    assert.ok(flagged(out.findings.flags, "Gross margin Chart Read"));
});

test("PDF deck: a failed vision pass degrades to the text layer and is flagged", async () => {
    const pdf = writeMinimalPdf("Acme Analytics pitch deck. CAC 1200 USD, LTV 7200 USD, payback 8 months, gross margin 75 percent.");
    const out = await runBusinessModelAgent(
        baseInput(pdf),
        options(stubSteps(STATED_MAPPER, STATED_MOAT, { extractVision: fail("vision LLM down") })),
    );
    assert.equal(out.status, "partial");
    assert.deepEqual(out.sources_used.slice(0, 1), ["pdf-parse-fork"]);
    assert.ok(flagged(out.findings.flags, "Vision Pass Failed"));
});

test("the file trace store writes the full extraction/derivation log", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-trace-"));
    const out = await runBusinessModelAgent(baseInput(DERIVABLE_DECK), {
        ...options(stubSteps(DERIVABLE_MAPPER, NO_MOAT)),
        traceStore: new FileTraceStore(dir),
    });

    const saved = JSON.parse(fs.readFileSync(path.join(dir, `${out.raw_trace_id}.json`), "utf-8")) as {
        events: { stage: string; message: string }[];
    };
    const stages = new Set(saved.events.map((e) => e.stage));
    for (const stage of ["validate", "ingestion", "field-mapper", "moat", "unit-economics", "flags", "narrative", "agent"]) {
        assert.ok(stages.has(stage), `missing trace stage ${stage}`);
    }
    assert.ok(saved.events.some((e) => e.message === "cac: INFERRED (derived)"));
});

test("Indian-market dataset end to end: an AI SaaS seed deck in INR gets cited, flagged benchmarks", async () => {
    const out = await runBusinessModelAgent(
        baseInput(EMPTY_DECK, { sector: "AI SaaS", stage: "Seed" }),
        {
            ...options(stubSteps({ ...EMPTY_USD_MAPPER, currency: "INR" }, NO_MOAT)),
            benchmarks: new BenchmarkProvider({ filePath: path.join(process.cwd(), "data", "benchmarks.json"), now: () => new Date("2026-12-14") }),
        },
    );
    const m = out.findings.metrics;

    assert.equal(m.cac.value, 17500);
    assert.equal(m.cac.provenance, "benchmarked");
    assert.deepEqual(m.cac.range, { low: 10000, high: 25000 });
    assert.match(m.cac.source, /ai_saas -> saas\/seed: FirstUnicorn .*https:\/\/firstunicornstartup\.com/);
    assert.equal(m.gross_margin_pct.value, 65);
    assert.equal(m.payback_period_months.value, 15);
    // No LTV benchmark is shipped, and none can be derived from an empty deck.
    assert.equal(m.ltv.value, null);
    assert.equal(out.source_type, "benchmark");
    assert.ok(out.confidence <= 0.3);
    assert.ok(out.findings.flags.some((f) => f.startsWith("[HIGH] CAC Provenance") && f.includes("does not describe this startup")));
});
