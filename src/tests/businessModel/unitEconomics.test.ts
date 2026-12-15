// src\tests\businessModel\unitEconomics.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { BenchmarkProvider } from "../../agents/businessModel/tools/benchmarks";
import { toMappedFields } from "../../agents/businessModel/tools/fieldMapper";
import {
    deriveCac,
    deriveGrossMargin,
    deriveLtv,
    derivePayback,
    resolveUnitEconomics,
} from "../../agents/businessModel/tools/unitEconomics";
import type { FieldMapperResponse, Quantity } from "../../types/businessModel";
import { BENCHMARK_FIXTURE, DERIVABLE_MAPPER, EMPTY_MAPPER, EMPTY_USD_MAPPER, STATED_MAPPER } from "./fixtures/sampleDecks";

const q = (value: number, overrides: Partial<Quantity> = {}): Quantity => ({
    value, provenance: "extracted", confidence: 0.9, source: "Slide 1", method: "text", range: null, ...overrides,
});
const benchmarks = new BenchmarkProvider({ filePath: BENCHMARK_FIXTURE, now: () => new Date("2026-12-14") });
const ctx = { sector: "test_saas", stage: "seed" };
const noBenchmarks = new BenchmarkProvider({ filePath: "/nonexistent/benchmarks.json" });

test("gross margin derives from unit price and COGS", () => {
    assert.equal(deriveGrossMargin({ price_per_unit: q(100), cogs_per_unit: q(25) })?.value, 75);
});

test("gross margin derives from annual revenue and COGS", () => {
    const d = deriveGrossMargin({ annual_revenue: q(1_000_000), annual_cogs: q(400_000) });
    assert.equal(d?.value, 60);
    assert.deepEqual(d?.inputNames, ["annual_revenue", "annual_cogs"]);
});

test("CAC derives from spend and new customers, and refuses zero customers", () => {
    assert.equal(deriveCac({ marketing_spend: q(60_000), new_customers: q(120) })?.value, 500);
    assert.equal(deriveCac({ marketing_spend: q(60_000), new_customers: q(0) }), null);
});

test("LTV derives from ARPU and churn, margin-adjusted, with each step logged", () => {
    const d = deriveLtv({ arpu_monthly: q(100), monthly_churn_pct: q(4) }, q(75));
    assert.equal(d?.value, 1875);
    assert.equal(d?.steps.length, 2);
    assert.equal(d?.steps[0]?.result, 25);
});

test("LTV without gross margin is flagged as revenue-based", () => {
    const d = deriveLtv({ arpu_monthly: q(100), customer_lifetime_months: q(20) }, null);
    assert.equal(d?.value, 2000);
    assert.match(d?.notes.join(" ") ?? "", /revenue-based/);
});

test("LTV needs a lifetime or churn figure", () => {
    assert.equal(deriveLtv({ arpu_monthly: q(100) }, q(75)), null);
});

test("payback derives from CAC and monthly gross contribution", () => {
    const d = derivePayback({ arpu_monthly: q(100) }, q(500), q(75));
    assert.equal(d?.value, 6.67);
    assert.equal(d?.steps.length, 2);
});

test("stated values are extracted and never re-derived", () => {
    const { metrics } = resolveUnitEconomics(toMappedFields(STATED_MAPPER), ctx, benchmarks);
    for (const m of Object.values(metrics)) {
        assert.equal(m.provenance, "extracted");
        assert.equal(m.confidence, 0.9);
        assert.equal(m.derivation.length, 0);
    }
    assert.equal(metrics.cac.source, "Slide 8");
});

test("derivable values are inferred with a derivation trail", () => {
    const { metrics, events } = resolveUnitEconomics(toMappedFields(DERIVABLE_MAPPER), ctx, benchmarks);
    assert.equal(metrics.gross_margin_pct.value, 75);
    assert.equal(metrics.cac.value, 500);
    assert.equal(metrics.ltv.value, 1875);
    assert.equal(metrics.payback_period_months.value, 6.67);
    for (const m of Object.values(metrics)) {
        assert.equal(m.provenance, "inferred");
        assert.equal(m.confidence, 0.6);
        assert.ok(m.derivation.length > 0);
    }
    assert.equal(events.length, 4);
});

test("non-derivable values fall back to sector/stage benchmarks", () => {
    const { metrics } = resolveUnitEconomics(toMappedFields(EMPTY_USD_MAPPER), ctx, benchmarks);
    assert.equal(metrics.cac.provenance, "benchmarked");
    assert.equal(metrics.cac.confidence, 0.3);
    assert.match(metrics.cac.source, /^benchmark: /);
    assert.deepEqual(metrics.cac.range, { low: 300, high: 800 });
    assert.equal(metrics.gross_margin_pct.provenance, "benchmarked");
    // The only payback entry is a REPLACE placeholder, so payback stays unresolved.
    assert.equal(metrics.payback_period_months.provenance, null);
    assert.equal(metrics.payback_period_months.value, null);
});

test("without benchmarks, unsupported metrics are left unresolved rather than invented", () => {
    const { metrics } = resolveUnitEconomics(toMappedFields(EMPTY_MAPPER), ctx, noBenchmarks);
    for (const m of Object.values(metrics)) assert.equal(m.value, null);
});

test("a value derived from a benchmarked input stays benchmarked", () => {
    const mapper: FieldMapperResponse = {
        ...EMPTY_MAPPER,
        fields: [
            { field: "arpu_monthly", value: 100, unit: "USD", slide: 2, read_from: "text", evidence: "ARPU", low: null, high: null },
            { field: "monthly_churn_pct", value: 5, unit: "%", slide: 2, read_from: "text", evidence: "churn", low: null, high: null },
        ],
    };
    // Derivation is tried before the LTV benchmark, and it uses the benchmarked margin.
    const { metrics } = resolveUnitEconomics(toMappedFields(mapper), ctx, benchmarks);
    assert.equal(metrics.gross_margin_pct.provenance, "benchmarked");
    assert.equal(metrics.ltv.provenance, "benchmarked");
    assert.equal(metrics.ltv.value, 1400);
    assert.equal(metrics.ltv.confidence, 0.3);
});

test("a derived value is never more confident than its weakest input", () => {
    const mapper: FieldMapperResponse = {
        ...EMPTY_MAPPER,
        fields: [
            { field: "marketing_spend", value: 50_000, unit: "USD", slide: 4, read_from: "chart", evidence: "bar chart", low: 45_000, high: 55_000 },
            { field: "new_customers", value: 100, unit: "count", slide: 4, read_from: "text", evidence: "100 customers", low: null, high: null },
        ],
    };
    const { metrics } = resolveUnitEconomics(toMappedFields(mapper), ctx, noBenchmarks);
    assert.equal(metrics.cac.provenance, "inferred");
    assert.equal(metrics.cac.confidence, 0.6);
    assert.match(metrics.cac.notes.join(" "), /chart-read/);
});

test("chart-read values are extracted with a penalty and a range", () => {
    const mapper: FieldMapperResponse = {
        ...EMPTY_MAPPER,
        fields: [{ field: "gross_margin_pct", value: 0.62, unit: "%", slide: 7, read_from: "chart", evidence: "margin chart", low: 0.58, high: 0.66 }],
    };
    const { metrics } = resolveUnitEconomics(toMappedFields(mapper), ctx, noBenchmarks);
    // A fraction is rescaled to the 0-100 scale.
    assert.equal(metrics.gross_margin_pct.value, 62);
    assert.equal(metrics.gross_margin_pct.confidence, 0.75);
    assert.deepEqual(metrics.gross_margin_pct.range, { low: 58, high: 66 });
});

test("with the deck's currency unknown, CAC and LTV are not benchmarked but gross margin still is", () => {
    const { metrics } = resolveUnitEconomics(toMappedFields(EMPTY_MAPPER), ctx, benchmarks);
    assert.equal(metrics.cac.value, null);
    assert.equal(metrics.ltv.value, null);
    assert.equal(metrics.gross_margin_pct.provenance, "benchmarked");
});
