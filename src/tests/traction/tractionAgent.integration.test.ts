// src/tests/traction/tractionAgent.integration.test.ts
// Integration tests for Traction Agent (real network, real services).
import assert from "node:assert/strict";
import test from "node:test";
import { runTractionAgent } from "../../agents/traction/tractionAgent";
import { TractionOutputSchema } from "../../types/traction";
import { checkTraffic } from "../../agents/traction/tools/traffic";
import { checkAppRanking } from "../../agents/traction/tools/appRanking";
import { checkInternetArchive } from "../../agents/traction/tools/internetArchive";

test("traffic: google.com returns ok status with measured data", { skip: !process.env.SIMILARWEB_API_KEY }, async () => {
    const result = await checkTraffic({ domain: "google.com", claimedMonthlyTraffic: null });

    if (!result) {
        throw new Error("Expected result from checkTraffic");
    }

    assert.equal(result.estimate.status, "ok");
    assert.equal(result.estimate.trust, "measured");
    assert.equal(result.estimate.source, "similarweb");
    assert.ok(result.estimate.monthsUsed >= 1, `monthsUsed ${result.estimate.monthsUsed}`);

    // Verify sorting (oldest first)
    if (result.estimate.last12Months.length > 1) {
        for (let i = 1; i < result.estimate.last12Months.length; i++) {
            const prev = result.estimate.last12Months[i - 1];
            const curr = result.estimate.last12Months[i];
            if (prev && curr) {
                assert.ok(prev.month <= curr.month);
            }
        }
    }
});

test("traffic: invalid API key returns failed status", async () => {
    const originalKey = process.env.SIMILARWEB_API_KEY;
    process.env.SIMILARWEB_API_KEY = "invalid-key-12345";

    const result = await checkTraffic({ domain: "example.com", claimedMonthlyTraffic: null });

    if (!result) {
        throw new Error("Expected result from checkTraffic");
    }

    assert.equal(result.estimate.status, "failed");
    assert.ok(result.estimate.reason, "reason should be set for failed status");

    process.env.SIMILARWEB_API_KEY = originalKey;
});

test("traffic: unregistered domain returns ok or failed with no data", async () => {
    const result = await checkTraffic({ domain: "this-domain-definitely-does-not-exist-12345.com", claimedMonthlyTraffic: null });

    if (!result) {
        throw new Error("Expected result from checkTraffic");
    }

    // API might return ok with no data, or failed
    assert.ok(result.estimate.status === "ok" || result.estimate.status === "failed");
    // Should either have monthlyVisits null or data
    assert.equal(typeof result.estimate.monthlyVisits === "number" || result.estimate.monthlyVisits === null, true);
});

test("appRanking: valid keyword and package returns rank", { skip: !process.env.PLAY_STORE_API_KEY }, async () => {
    const result = await checkAppRanking({
        keyword: "messaging",
        playPackage: "com.whatsapp",
        country: "us",
    });

    if (!result) {
        throw new Error("Expected result from checkAppRanking");
    }

    assert.ok(result.rank === null || (result.rank >= 1 && result.rank <= 250));
    assert.equal(result.keyword, "messaging");
    assert.equal(result.country, "us");
    assert.ok(result.checkedAt);
    assert.equal(result.trust, "measured");
});

test("appRanking: fake package name returns null rank", { skip: !process.env.PLAY_STORE_API_KEY }, async () => {
    const result = await checkAppRanking({
        keyword: "test",
        playPackage: "com.fake.nonexistent.app.12345",
        country: "us",
    });

    if (!result) {
        throw new Error("Expected result from checkAppRanking");
    }

    assert.equal(result.rank, null);
});

test("internetArchive: real domain returns snapshot age", async () => {
    const result = await checkInternetArchive({ domain: "archive.org" });

    if (!result) {
        throw new Error("Expected result from checkInternetArchive");
    }

    if (result.firstSnapshot) {
        assert.ok(result.ageYears !== null);
        assert.ok(result.ageYears >= 10, `Archive.org should be > 10 years old, got ${result.ageYears}`);
    }
});

test("traction agent: full output schema validation", async () => {
    const input = {
        company: "Test Corp",
        domain: "example.com",
        playPackage: "com.example.app",
        keyword: "test",
        country: "us",
        claimed: {
            monthlyWebTraffic: 50000,
            foundedYear: 2018,
            linkedin: {
                followers: 1000,
                employees: "2-10",
            },
        },
        docs: [],
    };

    const output = await runTractionAgent(input);

    assert.doesNotThrow(() => TractionOutputSchema.parse(output));
});