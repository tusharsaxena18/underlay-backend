// src\tests\businessModel\benchmarks.test.ts
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { BenchmarkProvider, normalizeKey } from "../../agents/businessModel/tools/benchmarks";
import { BENCHMARK_FIXTURE } from "./fixtures/sampleDecks";

const NOW = () => new Date("2026-12-14T00:00:00Z");
const provider = () => new BenchmarkProvider({ filePath: BENCHMARK_FIXTURE, now: NOW });

test("keys are normalised so orchestrator labels match dataset keys", () => {
    assert.equal(normalizeKey(" Series A "), "series_a");
    assert.equal(normalizeKey("Test-SaaS"), "test_saas");
});

test("exact sector + stage match wins and carries its range", () => {
    const hit = provider().lookup("Test SaaS", "Seed", "cac", "USD");
    assert.equal(hit?.value, 500);
    assert.deepEqual(hit?.range, { low: 300, high: 800 });
    assert.equal(hit?.stale, false);
    assert.match(hit?.label ?? "", /TEST FIXTURE/);
});

test("a '*' stage entry applies to any stage in the sector", () => {
    assert.equal(provider().lookup("test_saas", "series_b", "gross_margin_pct", "INR")?.value, 70);
});

test("there is no cross-sector fallback", () => {
    assert.equal(provider().lookup("hardware", "seed", "cac", "USD"), null);
});

test("placeholder entries whose source starts with REPLACE are never used", () => {
    assert.equal(provider().lookup("test_saas", "seed", "payback_period_months", "USD"), null);
});

test("old entries are returned but marked stale", () => {
    assert.equal(provider().lookup("test_stale", "seed", "cac", "USD")?.stale, true);
});

test("a missing dataset disables the fallback with a warning", () => {
    const p = new BenchmarkProvider({ filePath: path.join(os.tmpdir(), "does-not-exist-benchmarks.json") });
    assert.equal(p.lookup("test_saas", "seed", "cac", "USD"), null);
    assert.match(p.warning ?? "", /not found/);
});

test("an invalid dataset disables the fallback with a warning", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-bench-"));
    const file = path.join(dir, "bad.json");
    fs.writeFileSync(file, JSON.stringify({ entries: [{ sector: "x", metric: "cac" }] }));
    const p = new BenchmarkProvider({ filePath: file });
    assert.equal(p.lookup("x", "seed", "cac", "USD"), null);
    assert.match(p.warning ?? "", /invalid/);
});

test("the example dataset only contains placeholders, so it never produces a value", () => {
    const p = new BenchmarkProvider({ filePath: path.join(process.cwd(), "data", "benchmarks.example.json") });
    assert.equal(p.warning, null);
    assert.equal(p.lookup("saas", "seed", "cac", "INR"), null);
});

test("monetary benchmarks only apply when the currency matches the deck", () => {
    assert.equal(provider().lookup("test_saas", "seed", "cac", "INR"), null);
    assert.equal(provider().lookup("test_saas", "seed", "cac", "Unknown"), null);
    assert.equal(provider().lookup("test_saas", "seed", "cac", " usd ")?.value, 500);
});

test("percentage and month metrics do not depend on currency", () => {
    assert.equal(provider().lookup("test_saas", "seed", "gross_margin_pct", "Unknown")?.value, 70);
});

test("sector aliases map sub-sectors onto a sourced sector, and the label says so", () => {
    const hit = provider().lookup("Test AI SaaS", "seed", "gross_margin_pct", "USD");
    assert.equal(hit?.value, 70);
    assert.match(hit?.label ?? "", /test_ai_saas -> test_saas/);
});

test("a monetary entry without a currency makes the dataset invalid", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-bench-"));
    const file = path.join(dir, "no-currency.json");
    fs.writeFileSync(file, JSON.stringify({
        entries: [{ sector: "x", stage: "seed", metric: "cac", value: 1, source: "s", as_of: "2026-01-01" }],
    }));
    const p = new BenchmarkProvider({ filePath: file });
    assert.equal(p.lookup("x", "seed", "cac", "USD"), null);
    assert.match(p.warning ?? "", /invalid/);
});

// ---- The shipped Indian-market dataset ----
const real = () => new BenchmarkProvider({ filePath: path.join(process.cwd(), "data", "benchmarks.json"), now: NOW });

test("the Indian-market dataset loads cleanly and every entry cites a URL", () => {
    const p = real();
    assert.equal(p.warning, null);
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "benchmarks.json"), "utf-8")) as {
        market: string; entries: { source: string; metric: string; currency?: string }[];
    };
    assert.equal(raw.market, "IN");
    for (const e of raw.entries) {
        assert.match(e.source, /https:\/\//, `entry without a source URL: ${e.source}`);
        if (e.metric === "cac" || e.metric === "ltv") assert.equal(e.currency, "INR");
    }
    // No free source publishes absolute LTV, so none is shipped rather than invented.
    assert.ok(raw.entries.every((e) => e.metric !== "ltv"));
});

test("the Indian-market dataset resolves AI SaaS via the SaaS figures", () => {
    const gm = real().lookup("ai_saas", "seed", "gross_margin_pct", "INR");
    assert.equal(gm?.value, 65);
    assert.deepEqual(gm?.range, { low: 60, high: 70 });
    assert.equal(real().lookup("ai_saas", "seed", "cac", "INR")?.value, 17500);
    // Rupee CAC must never be applied to a dollar deck.
    assert.equal(real().lookup("ai_saas", "seed", "cac", "USD"), null);
});
