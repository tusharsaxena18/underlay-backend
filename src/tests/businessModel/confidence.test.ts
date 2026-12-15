// src\tests\businessModel\confidence.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { rollupConfidence, rollupSourceType, scoreConfidence } from "../../agents/businessModel/tools/confidence";

const all = (c: number) => ({
    cac: c, ltv: c, payback_period_months: c, gross_margin_pct: c, pricing_strategy: c, moat_type: c,
});

test("base confidence follows extracted > inferred > benchmarked", () => {
    assert.equal(scoreConfidence("extracted", "text"), 0.9);
    assert.equal(scoreConfidence("extracted", "table"), 0.9);
    assert.equal(scoreConfidence("inferred", "derived"), 0.6);
    assert.equal(scoreConfidence("benchmarked", "benchmark"), 0.3);
});

test("chart reads are penalised", () => {
    assert.equal(scoreConfidence("extracted", "chart"), 0.75);
});

test("uniform confidence rolls up to itself", () => {
    assert.equal(rollupConfidence(all(0.9)), 0.9);
});

test("one strong field cannot mask several benchmarked ones", () => {
    const score = rollupConfidence({ ...all(0.3), cac: 0.9 });
    assert.ok(score < 0.45, `expected rollup near the weak fields, got ${score}`);
});

test("missing core metrics cap the rollup", () => {
    assert.ok(rollupConfidence({ ...all(0.9), ltv: 0 }) <= 0.6);
    assert.ok(rollupConfidence({ ...all(0.9), ltv: 0, cac: 0 }) <= 0.5);
});

test("nothing resolved means zero confidence", () => {
    assert.equal(rollupConfidence(all(0)), 0);
});

test("source type takes the weakest provenance", () => {
    assert.equal(rollupSourceType(["extracted", "extracted"]), "verified");
    assert.equal(rollupSourceType(["extracted", "inferred"]), "inferred");
    assert.equal(rollupSourceType(["extracted", "inferred", "benchmarked"]), "benchmark");
    assert.equal(rollupSourceType([null, null]), "inferred");
});
