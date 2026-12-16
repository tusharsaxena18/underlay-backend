// src/tests/traction/tools.test.ts
// Unit tests for traction tools.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDomain as normalizeTrafficDomain } from "../../agents/traction/tools/traffic";
import { normalizeDomain as normalizeArchiveDomain } from "../../agents/traction/tools/internetArchive";
import { normalizeDomain as normalizeSearXngDomain } from "../../agents/traction/tools/searxng";
import { computeVerdict } from "../../agents/traction/tools/traffic";
import { parseEmployeeRange, domainToLinkedInSlug } from "../../agents/traction/tools/linkedin";

// ==================== Traffic (OpenPageRank) Tests ====================

test("traffic: normalize domain - removes protocol, www, path", () => {
    assert.equal(normalizeTrafficDomain("https://www.Acme.com/pricing"), "acme.com");
    assert.equal(normalizeTrafficDomain("http://subdomain.example.com/page"), "subdomain.example.com");
    assert.equal(normalizeTrafficDomain("WWW.EXAMPLE.COM"), "example.com");
    assert.equal(normalizeTrafficDomain("example.com/path/to/page"), "example.com");
});

test("traffic: OPENPAGERANK_API_KEY unset skips fetch", async () => {
    const originalKey = process.env.OPENPAGERANK_API_KEY;
    delete process.env.OPENPAGERANK_API_KEY;

    // Need to reimport to get fresh function
    const { checkTraffic } = await import("../../agents/traction/tools/traffic");

    const result = await checkTraffic({ domain: "example.com", claimedMonthlyTraffic: null });

    assert.equal(result.claimed, null);
    assert.equal(result.estimate.status, "skipped");
    assert.equal(result.estimate.monthsUsed, 0);
    assert.equal(result.estimate.source, "openpagerank");

    process.env.OPENPAGERANK_API_KEY = originalKey;
});

test("traffic: verdict - no_claim when claimed is null", () => {
    assert.equal(computeVerdict({ claimed: null, status: "ok", pageRank: 5, monthlyVisits: 100000 }).verdict, "no_claim");
});

test("traffic: verdict - mismatch when claimed >> estimated monthly visits", () => {
    // PageRank 6 -> monthlyVisits = 100 * 10^6 = 100M, claim 2B = 20x -> mismatch
    const verdict = computeVerdict({ claimed: 2000000000, status: "ok", pageRank: 6, monthlyVisits: 100000000 });
    assert.equal(verdict.verdict, "mismatch");
    assert.deepEqual(verdict.flags, ["traffic_mismatch"]);
});

test("traffic: verdict - consistent when claimed within estimated monthly visits range", () => {
    // PageRank 6 -> monthlyVisits = 100 * 10^6 = 100M, claim 50M = within range -> consistent
    const verdict = computeVerdict({ claimed: 50000000, status: "ok", pageRank: 6, monthlyVisits: 100000000 });
    assert.equal(verdict.verdict, "consistent");
    assert.deepEqual(verdict.flags, []);
});

test("traffic: verdict - consistent when claimed < estimated monthly visits", () => {
    // PageRank 9.36 -> monthlyVisits ~229B, claim 50M = much lower -> consistent (not mismatch)
    const verdict = computeVerdict({ claimed: 50000000, status: "ok", pageRank: 9.36, monthlyVisits: 229086765277 });
    assert.equal(verdict.verdict, "consistent");
    assert.deepEqual(verdict.flags, []);
});

test("traffic: verdict - implausible when no PR data and claim >= 100k", () => {
    const verdict = computeVerdict({ claimed: 100000, status: "ok", pageRank: null, monthlyVisits: null });
    assert.equal(verdict.verdict, "implausible");
    assert.deepEqual(verdict.flags, ["traffic_implausible"]);
});

test("traffic: verdict - unverifiable when no PR data and claim < 100k", () => {
    const verdict = computeVerdict({ claimed: 99999, status: "ok", pageRank: null, monthlyVisits: null });
    assert.equal(verdict.verdict, "unverifiable");
    assert.deepEqual(verdict.flags, []);
});

test("traffic: verdict - unverifiable when status failed with claim", () => {
    const verdict = computeVerdict({ claimed: 100000, status: "failed", pageRank: null, monthlyVisits: null });
    assert.equal(verdict.verdict, "unverifiable");
    assert.deepEqual(verdict.flags, []);
});

// ==================== LinkedIn Tests ====================

test("linkedin: parse employee range - valid range", () => {
    assert.deepEqual(parseEmployeeRange("11-50"), { min: 11, max: 50 });
    assert.deepEqual(parseEmployeeRange("2-10"), { min: 2, max: 10 });
    assert.deepEqual(parseEmployeeRange("501-1000"), { min: 501, max: 1000 });
});

test("linkedin: parse employee range - single number", () => {
    assert.deepEqual(parseEmployeeRange("100"), { min: 100, max: 100 });
    assert.deepEqual(parseEmployeeRange("1"), { min: 1, max: 1 });
});

test("linkedin: parse employee range - invalid format returns null", () => {
    assert.equal(parseEmployeeRange("abc"), null);
    assert.equal(parseEmployeeRange("10-"), null);
    assert.equal(parseEmployeeRange("-50"), null);
    assert.equal(parseEmployeeRange(""), null);
});

test("linkedin: domain to LinkedIn slug normalization", () => {
    assert.equal(domainToLinkedInSlug("https://www.Acme.com"), "acme");
    assert.equal(domainToLinkedInSlug("http://subdomain.example.com/page"), "subdomain.example");
    assert.equal(domainToLinkedInSlug("WWW.EXAMPLE.COM"), "example");
    assert.equal(domainToLinkedInSlug("example.io"), "example");
    assert.equal(domainToLinkedInSlug("company.ai"), "company");
    assert.equal(domainToLinkedInSlug("startup.co"), "startup");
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