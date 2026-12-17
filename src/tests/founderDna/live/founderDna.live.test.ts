// src\tests\founderDna\live\founderDna.live.test.ts
// Real SearXNG + Gemini (and Apify when APIFY_TOKEN is set) on a well-documented public founder.
// Skipped unless SEARXNG_URL and a Gemini key are configured. Run: npm run test:founder-dna-live
import assert from "node:assert/strict";
import test from "node:test";
import { runFounderDnaAgent } from "../../../agents/founderDna/founderDnaAgent";
import { FounderDnaOutputSchema } from "../../../types/founderDna";

const configured = Boolean(process.env.SEARXNG_URL && Object.keys(process.env).some((k) => /^GEMINI_KEY_\d+$/.test(k)));

test("live: public founder resolves and produces a schema-valid output", { skip: !configured && "SEARXNG_URL or GEMINI_KEY_n not set", timeout: 600_000 }, async () => {
    const out = await runFounderDnaAgent({
        startup_name: "Stripe",
        website_url: "https://stripe.com",
        founders: [{
            claimed_name: "Patrick Collison",
            claimed_role: "CEO & Co-founder",
            claimed_background: "Co-founded Auctomatic, which was acquired by Live Current Media in 2008.",
        }],
    });

    assert.doesNotThrow(() => FounderDnaOutputSchema.parse(out));
    assert.notEqual(out.status, "failed", out.findings.limitations.join("\n"));
    console.log(JSON.stringify(out, null, 2));
});
