// src/tests/traction/tools.test.ts
// Unit tests for traction tools.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDomain as normalizeTrafficDomain } from "../../agents/traction/tools/traffic";
import { normalizeDomain as normalizeArchiveDomain } from "../../agents/traction/tools/internetArchive";
import { normalizeDomain as normalizeSearXngDomain } from "../../agents/traction/tools/searxng";
import { computeVerdict, type TrafficEstimate } from "../../agents/traction/tools/traffic";
import { parseEmployeeRange } from "../../agents/traction/tools/linkedin";

// ==================== Traffic Tests ====================

test("traffic: normalize domain - removes protocol, www, path", () => {
    assert.equal(normalizeTrafficDomain("https://www.Acme.com/pricing"), "acme.com");
    assert.equal(normalizeTrafficDomain("http://subdomain.example.com/page"), "subdomain.example.com");
    assert.equal(normalizeTrafficDomain("WWW.EXAMPLE.COM"), "example.com");
    assert.equal(normalizeTrafficDomain("example.com/path/to/page"), "example.com");
});

test("traffic: SIMILARWEB_API_KEY unset skips fetch", async () => {
    const originalKey = process.env.SIMILARWEB_API_KEY;
    delete process.env.SIMILARWEB_API_KEY;

    // Need to reimport to get fresh function
    const { checkTraffic } = await import("../../agents/traction/tools/traffic");

    const result = await checkTraffic({ domain: "example.com", claimedMonthlyTraffic: null });

    assert.equal(result.claimed, null);
    assert.equal(result.estimate.status, "skipped");
    assert.equal(result.estimate.monthsUsed, 0);

    process.env.SIMILARWEB_API_KEY = originalKey;
});

test("traffic: verdict - no_claim when claimed is null", () => {
    const result: TrafficEstimate = {
        claimed: null,
        estimate: { source: "similarweb", status: "ok", monthsUsed: 0, monthlyVisits: null, last12Months: [], trust: "measured" },
        verdict: "no_claim",
        flags: [],
    };

    assert.equal(computeVerdict({ claimed: null, status: "ok", monthlyVisits: 1000 }).verdict, "no_claim");
});

test("traffic: verdict - mismatch when claimed > 2x estimate", () => {
    const verdict = computeVerdict({ claimed: 200001, status: "ok", monthlyVisits: 100000 });
    assert.equal(verdict.verdict, "mismatch");
    assert.deepEqual(verdict.flags, ["traffic_mismatch"]);
});

test("traffic: verdict - consistent when claimed <= 2x estimate", () => {
    const verdict = computeVerdict({ claimed: 200000, status: "ok", monthlyVisits: 100000 });
    assert.equal(verdict.verdict, "consistent");
    assert.deepEqual(verdict.flags, []);
});

test("traffic: verdict - implausible when no data and claim >= 100k", () => {
    const verdict = computeVerdict({ claimed: 100000, status: "ok", monthlyVisits: null });
    assert.equal(verdict.verdict, "implausible");
    assert.deepEqual(verdict.flags, ["traffic_implausible"]);
});

test("traffic: verdict - unverifiable when no data and claim < 100k", () => {
    const verdict = computeVerdict({ claimed: 99999, status: "ok", monthlyVisits: null });
    assert.equal(verdict.verdict, "unverifiable");
    assert.deepEqual(verdict.flags, []);
});

test("traffic: verdict - unverifiable when status failed with claim", () => {
    const verdict = computeVerdict({ claimed: 100000, status: "failed", monthlyVisits: null });
    assert.equal(verdict.verdict, "unverifiable");
    assert.deepEqual(verdict.flags, []);
});

// ==================== LinkedIn Tests ====================

test("linkedin: parse employee range - valid range", () => {
    assert.deepEqual(parseEmployeeRange("11-50"), { min: 11, max: 50 });
    assert.deepEqual(parseEmployeeRange("2-10"), { min: 2, max: 10 });
    assert.deepEqual(parseEmployeeRange("501-1000"), { min: 501, max: 1000 });
});

// ==================== Internet Archive Tests ====================

test("internetArchive: normalize domain", () => {
    assert.equal(normalizeArchiveDomain("https://www.Archive.org/page"), "archive.org");
    assert.equal(normalizeArchiveDomain("WWW.Example.COM"), "example.com");
    assert.equal(normalizeArchiveDomain("example.com/path"), "example.com");
});

// ==================== SearXNG Tests ====================

test("searxng: normalize domain", () => {
    assert.equal(normalizeSearXngDomain("https://www.SearXNG.com/search"), "searxng.com");
    assert.equal(normalizeSearXngDomain("WWW.EXAMPLE.COM"), "example.com");
    assert.equal(normalizeSearXngDomain("example.com/path"), "example.com");
});