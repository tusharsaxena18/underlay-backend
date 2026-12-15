// src\tests\businessModel\flags.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { applyRealismChecks, buildRuleFlags, formatFlag, sortFlags, REALISM_CONFIDENCE_CAP } from "../../agents/businessModel/tools/flags";
import { EMPTY_MOAT } from "../../agents/businessModel/tools/moatClassifier";
import type { MappedFields, MoatResult, ResolvedMetric, ResolvedMetrics } from "../../types/businessModel";

const metric = (value: number | null, overrides: Partial<ResolvedMetric> = {}): ResolvedMetric => ({
    value,
    provenance: value === null ? null : "extracted",
    confidence: value === null ? 0 : 0.9,
    source: value === null ? "not found" : "Slide 8",
    method: value === null ? null : "text",
    range: null,
    derivation: [],
    notes: [],
    ...overrides,
});

const metrics = (overrides: Partial<ResolvedMetrics> = {}): ResolvedMetrics => ({
    cac: metric(1000), ltv: metric(5000), payback_period_months: metric(10), gross_margin_pct: metric(70), ...overrides,
});

const mapped: MappedFields = { currency: "USD", pricing: { value: "Per seat", page: 5, evidence: null }, fields: {} };
const moat: MoatResult = { ...EMPTY_MOAT, types: ["switching_costs"], provenance: "extracted", confidence: 0.9, thinWrapperRisk: "low" };

const ctx = (m: ResolvedMetrics, extra: Partial<Parameters<typeof buildRuleFlags>[0]> = {}) => ({
    metrics: m, inputs: {}, mapped, moat, moatFailed: false, visionFailed: false, benchmarksUnavailable: false, ...extra,
});
const categories = (flags: { category: string }[]) => flags.map((f) => f.category);

test("clean stated metrics raise no rule flags", () => {
    assert.deepEqual(buildRuleFlags(ctx(metrics())), []);
});

test("benchmarked metrics raise a HIGH provenance flag naming the benchmark", () => {
    const flags = buildRuleFlags(ctx(metrics({ cac: metric(500, { provenance: "benchmarked", source: "benchmark: saas/seed" }) })));
    const flag = flags.find((f) => f.category === "CAC Provenance");
    assert.equal(flag?.severity, "HIGH");
    assert.match(flag?.issue ?? "", /benchmark: saas\/seed/);
});

test("inferred, missing and chart-read metrics are flagged at their own severities", () => {
    const flags = buildRuleFlags(ctx(metrics({
        ltv: metric(4000, { provenance: "inferred", source: "derived from arpu_monthly" }),
        payback_period_months: metric(null),
        gross_margin_pct: metric(65, { method: "chart", range: { low: 60, high: 70 } }),
    })));
    assert.equal(flags.find((f) => f.category === "LTV Provenance")?.severity, "MEDIUM");
    assert.equal(flags.find((f) => f.category === "Payback period Missing")?.severity, "MEDIUM");
    assert.equal(flags.find((f) => f.category === "Gross margin Chart Read")?.severity, "LOW");
});

test("an implausible payback is flagged and its confidence capped", () => {
    const { metrics: checked, flags } = applyRealismChecks(metrics({ payback_period_months: metric(0.2) }));
    assert.ok(categories(flags).includes("Payback Realism"));
    assert.equal(checked.payback_period_months.confidence, REALISM_CONFIDENCE_CAP);
});

test("realism checks do not mutate their input", () => {
    const original = metrics({ payback_period_months: metric(0.2) });
    applyRealismChecks(original);
    assert.equal(original.payback_period_months.confidence, 0.9);
    assert.equal(original.payback_period_months.notes.length, 0);
});

test("LTV:CAC below 1 is HIGH and below 3 is MEDIUM", () => {
    assert.equal(applyRealismChecks(metrics({ ltv: metric(800) })).flags[0]?.severity, "HIGH");
    assert.equal(applyRealismChecks(metrics({ ltv: metric(2000) })).flags[0]?.severity, "MEDIUM");
    assert.equal(applyRealismChecks(metrics()).flags.length, 0);
});

test("a headline margin that disagrees with the deck's P&L is flagged", () => {
    const q = (value: number) => ({ value, provenance: "extracted" as const, confidence: 0.9, source: "Slide 12", method: "table" as const, range: null });
    const flags = buildRuleFlags(ctx(metrics({ gross_margin_pct: metric(80) }), {
        inputs: { annual_revenue: q(1_000_000), annual_cogs: q(500_000) },
    }));
    assert.ok(categories(flags).includes("Margin Discrepancy"));
});

test("moat flags: missing, inferred, failed, and thin-wrapper risk", () => {
    assert.ok(categories(buildRuleFlags(ctx(metrics(), { moat: EMPTY_MOAT }))).includes("Moat Missing"));
    assert.ok(categories(buildRuleFlags(ctx(metrics(), { moat: { ...moat, provenance: "inferred" } }))).includes("Moat Inferred"));

    const failed = categories(buildRuleFlags(ctx(metrics(), { moat: EMPTY_MOAT, moatFailed: true })));
    assert.ok(failed.includes("Moat Not Assessed"));
    // A failed call must not be reported as "the startup has no moat".
    assert.ok(!failed.includes("Moat Missing"));

    const wrapper = buildRuleFlags(ctx(metrics(), { moat: { ...moat, thinWrapperRisk: "high" } }));
    assert.equal(wrapper.find((f) => f.category === "Thin-Wrapper Risk")?.severity, "HIGH");
});

test("missing pricing, failed vision and missing benchmarks are reported", () => {
    const flags = categories(buildRuleFlags(ctx(metrics({ cac: metric(null) }), {
        mapped: { ...mapped, pricing: { value: null, page: null, evidence: null } },
        visionFailed: true,
        benchmarksUnavailable: true,
    })));
    assert.ok(flags.includes("Pricing Missing"));
    assert.ok(flags.includes("Vision Pass Failed"));
    assert.ok(flags.includes("Benchmarks Unavailable"));
});

test("flags sort by severity and format as readable strings", () => {
    const sorted = sortFlags([
        { severity: "LOW", category: "a", issue: "i", recommendation: "r" },
        { severity: "HIGH", category: "b", issue: "i", recommendation: "r" },
    ]);
    assert.equal(sorted[0]?.severity, "HIGH");
    assert.equal(formatFlag(sorted[0]!), "[HIGH] b: i Recommendation: r");
});
