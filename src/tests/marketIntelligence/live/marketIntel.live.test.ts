// src\tests\marketIntelligence\live\marketIntel.live.test.ts
// Real SearXNG + Gemini + Tranco + Wikipedia on a well-covered category.
// Skipped unless SEARXNG_URL and a Gemini key are configured. Run: npm run test:market-intel-live
import assert from "node:assert/strict";
import test from "node:test";
import { runMarketIntelligenceAgent } from "../../../agents/marketIntelligence/marketIntelligenceAgent";
import { MarketIntelligenceOutputSchema } from "../../../types/marketIntelligence";

const configured = Boolean(process.env.SEARXNG_URL && Object.keys(process.env).some((k) => /^GEMINI_KEY_\d+$/.test(k)));

test("live: a well-covered category produces a schema-valid output", { skip: !configured && "SEARXNG_URL or GEMINI_KEY_n not set", timeout: 900_000 }, async () => {
    const out = await runMarketIntelligenceAgent({
        company_id: "live-test",
        stage: "seed",
        category: "help desk software",
        icp: "small and medium-sized businesses",
        problem_statement: "Small support teams need help desk software to manage customer tickets across email and chat.",
        geography: "US",
        known_competitors: ["Zendesk", "Freshdesk"],
        unit_economics: { target_price_point: 49, pricing_model: "per agent per month" },
    });

    assert.doesNotThrow(() => MarketIntelligenceOutputSchema.parse(out));
    assert.notEqual(out.status, "failed", out.findings.limitations.join("\n"));
    console.log(JSON.stringify(out, null, 2));
});
