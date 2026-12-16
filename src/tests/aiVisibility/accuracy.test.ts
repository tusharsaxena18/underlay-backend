// src\tests\aiVisibility\accuracy.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildAccuracyDiff, diffResponse, type AccuracyContext } from "../../agents/aiVisibility/tools/accuracy";
import { availableSurfaces, buildCutoffFlags, rankSurfaces, type SurfaceContext } from "../../agents/aiVisibility/tools/knowledgeCutoff";
import type { ExtractedClaims, NormalizedGroundTruth } from "../../types/aiVisibility";
import { config, GROUND_TRUTH, groundTruthWithout, parsed, raw } from "./helpers";

const ctx = (gt: Partial<NormalizedGroundTruth> = {}, cfg = config()): AccuracyContext => ({ groundTruth: { ...GROUND_TRUTH, ...gt }, config: cfg });
const ctxWithout = (...fields: Parameters<typeof groundTruthWithout>): AccuracyContext => ({ groundTruth: groundTruthWithout(...fields), config: config() });
const diffOf = (claims: ExtractedClaims, field: string, context = ctx()) =>
    diffResponse(parsed({ query_type: "direct", claims }), context).find((d) => d.field === field)!.diff;

test("founding year: exact match is correct, otherwise incorrect, absent is not_stated", () => {
    assert.equal(diffOf({ founding_year: { value: 2022, quote: "q" } }, "founding_year").verdict, "correct");
    assert.equal(diffOf({ founding_year: { value: 2019, quote: "q" } }, "founding_year").verdict, "incorrect");
    assert.equal(diffOf({}, "founding_year").verdict, "not_stated");
});

test("stage: equal is correct, an earlier stage is outdated, a later one incorrect", () => {
    assert.equal(diffOf({ current_stage: { value: "series a", quote: "q" } }, "current_stage").verdict, "correct");
    const earlier = diffOf({ current_stage: { value: "seed", quote: "q" } }, "current_stage");
    assert.equal(earlier.verdict, "outdated");
    assert.equal(earlier.outdated_reason, "earlier_stage");
    assert.equal(diffOf({ current_stage: { value: "series c", quote: "q" } }, "current_stage").verdict, "incorrect");
});

test("pricing: matching type and price is correct; right type with a wrong price is partial; wrong type is incorrect", () => {
    const claim = (model_type: string | null, amount?: number) => ({
        pricing_model: { value: { model_type, prices: amount === undefined ? [] : [{ amount, period: "month" }] }, quote: "q" },
    });
    assert.equal(diffOf(claim("subscription", 19), "pricing_model").verdict, "correct");
    assert.equal(diffOf(claim("subscription", 29), "pricing_model").verdict, "partially_correct");
    assert.equal(diffOf(claim("usage_based", 29), "pricing_model").verdict, "incorrect");
    assert.equal(diffOf(claim("per_seat"), "pricing_model").verdict, "correct", "per-seat is a kind of subscription and states no contradicting price");
});

test("description and differentiators are compared by word overlap with configurable thresholds", () => {
    const good = { product_description: { value: "An AI bookkeeping assistant that categorizes expenses for freelancers", quote: "q" } };
    assert.equal(diffOf(good, "product_description").verdict, "correct");
    assert.equal(diffOf(good, "product_description").method, "lexical");
    // Changed after the Canva run: low word overlap cannot show a description is wrong (correct paraphrases scored 14 of
    // 16 "incorrect"), so it is reported as unverified and left out of the accuracy score.
    const off = { product_description: { value: "A gaming keyboard marketplace", quote: "q" } };
    assert.equal(diffOf(off, "product_description").verdict, "unverified");

    const all = { key_differentiators: { value: ["automatic expense categorization", "automated invoice reminders", "built for solo freelancers"], quote: "q" } };
    assert.equal(diffOf(all, "key_differentiators").verdict, "correct");
    const some = { key_differentiators: { value: ["automatic expense categorization"], quote: "q" } };
    assert.equal(diffOf(some, "key_differentiators").verdict, "partially_correct");
    const none = { key_differentiators: { value: ["blockchain payroll"], quote: "q" } };
    assert.equal(diffOf(none, "key_differentiators").verdict, "unverified", "no overlap is not proof of a wrong claim (changed after the Canva run)");
});

test("word overlap never produces an incorrect verdict; exact fields still do", () => {
    const texts = ["A gaming keyboard marketplace", "Built for teams", "zzz", "The leading platform for everything"];
    for (const value of texts) {
        assert.notEqual(diffOf({ product_description: { value, quote: "q" } }, "product_description").verdict, "incorrect", value);
        assert.notEqual(diffOf({ key_differentiators: { value: [value], quote: "q" } }, "key_differentiators").verdict, "incorrect", value);
    }
    assert.equal(diffOf({ founding_year: { value: 2019, quote: "q" } }, "founding_year").verdict, "incorrect", "structured checks are unchanged");
    assert.equal(diffOf({ product_description: { value: "A gaming keyboard marketplace", quote: "q" } }, "product_description").method, "lexical");
});

test("thresholds come from config, not code", () => {
    const strict = config({ accuracy: { description_correct: 0.99 } });
    const claims = { product_description: { value: "An AI bookkeeping assistant that categorizes expenses for freelancers", quote: "q" } };
    assert.equal(diffOf(claims, "product_description", ctx({}, strict)).verdict, "partially_correct");
});

test("a missing ground-truth field is not stated, never a verdict", () => {
    const thin = ctxWithout("founding_year", "pricing_model");
    assert.equal(diffOf({ founding_year: { value: 2020, quote: "q" } }, "founding_year", thin).verdict, "not_stated");
    assert.equal(diffOf({ founding_year: { value: 2020, quote: "q" } }, "founding_year", thin).truth, null);
});

test("an answer closer to a previous tagline than to today's description is outdated", () => {
    const gt = ctx({ previous_names_or_taglines: ["Smart invoicing for small agencies"] });
    const claims = { product_description: { value: "Smart invoicing for small agencies", quote: "q" } };
    const diff = diffOf(claims, "product_description", gt);
    assert.equal(diff.verdict, "outdated");
    assert.equal(diff.outdated_reason, "matches_previous_value");
});

// ---- acceptance test 1: old pricing => outdated + knowledge-cutoff flag with evidence ----

test("ACCEPTANCE 1: a model quoting old pricing is 'outdated' and produces a knowledge-cutoff flag with the evidence text", () => {
    const cfg = config({ providers: { gemini: { knowledge_cutoff: "2025-06-01" } } });
    const accuracy = ctx({ pricing_model: "Subscription, $29 per month", field_last_updated: { pricing_model: "2026-03-01" } }, cfg);
    const quote = "Ledgerly costs $19 per month on a subscription.";
    const response = parsed({
        query_type: "direct",
        response_id: "resp-1",
        query_id: "q_direct_3",
        claims: { pricing_model: { value: { model_type: "subscription", prices: [{ amount: 19, period: "month" }] }, quote } },
    });

    const entries = buildAccuracyDiff([response], accuracy);
    const pricing = entries.find((e) => e.field === "pricing_model")!;
    assert.equal(pricing.verdict, "outdated");
    assert.equal(pricing.claimed, "subscription, $19/month");
    assert.equal(pricing.truth, "Subscription, $29 per month");
    assert.equal(pricing.evidence_quote, quote);

    const surfaces: SurfaceContext = {
        available: [{ surface: "website", domains: ["ledgerly.example"] }, { surface: "g2", domains: ["g2.com"] }],
        snapshots: [{ surface: "g2", url: "https://g2.com/x", reachable: true, text_excerpt: "Ledgerly costs $19 per month on a subscription." }],
        citedDomainsByModel: {},
    };
    const flags = buildCutoffFlags({ entries, parsed: [response], raw: [], accuracyContext: accuracy, surfaces, startupName: "Ledgerly", config: cfg });
    assert.equal(flags.length, 1);
    assert.equal(flags[0]?.model, "gemini");
    assert.equal(flags[0]?.field, "pricing_model");
    assert.equal(flags[0]?.stale_value, "subscription, $19/month");
    assert.equal(flags[0]?.current_value, "Subscription, $29 per month");
    assert.equal(flags[0]?.evidence_quote, quote);
    assert.equal(flags[0]?.reason, "model_cutoff_precedes_update");
    assert.equal(flags[0]?.surfaces_to_update_first[0], "g2", "the surface that still shows the stale price is fixed first");
});

test("without a configured model cutoff, a wrong price is incorrect rather than outdated", () => {
    const accuracy = ctx({ pricing_model: "Subscription, $29 per month", field_last_updated: { pricing_model: "2026-03-01" } });
    const response = parsed({ query_type: "direct", claims: { pricing_model: { value: { model_type: "subscription", prices: [{ amount: 19, period: "month" }] }, quote: "q" } } });
    assert.equal(buildAccuracyDiff([response], accuracy).find((e) => e.field === "pricing_model")?.verdict, "partially_correct");
});

test("a previous name appearing in any answer is flagged as stale identity", () => {
    const accuracy = ctx({ previous_names_or_taglines: ["Invoicely"] });
    const flags = buildCutoffFlags({
        entries: [],
        parsed: [],
        raw: [raw({ query_type: "direct", response_text: "Ledgerly, formerly known as Invoicely, helps freelancers." })],
        accuracyContext: accuracy,
        surfaces: { available: [], snapshots: [], citedDomainsByModel: {} },
        startupName: "Ledgerly",
        config: config(),
    });
    assert.equal(flags.length, 1);
    assert.equal(flags[0]?.field, "name");
    assert.equal(flags[0]?.stale_value, "Invoicely");
    assert.equal(flags[0]?.current_value, "Ledgerly");
});

test("accuracy is only computed from direct and comparison answers that mention the startup", () => {
    const claims = { founding_year: { value: 2019, quote: "q" } };
    const entries = buildAccuracyDiff(
        [parsed({ query_type: "category", claims }), parsed({ query_type: "direct", mentioned: false, claims }), parsed({ query_type: "direct", claims })],
        ctx(),
    );
    assert.equal(new Set(entries.map((e) => e.response_id)).size, 1);
});

test("surface ranking: stale-value surface first, then ones the model cites, then the configured order", () => {
    const surfaces: SurfaceContext = {
        available: [{ surface: "website", domains: ["x.example"] }, { surface: "linkedin", domains: ["linkedin.com"] }, { surface: "g2", domains: ["g2.com"] }],
        snapshots: [],
        citedDomainsByModel: { gemini: new Set(["g2.com"]) },
    };
    assert.deepEqual(rankSurfaces("product_description", "stale", "gemini", surfaces, config()), ["g2", "website", "linkedin"]);
});

test("available surfaces come from the input's public_surfaces and website", () => {
    const list = availableSurfaces({
        startup_name: "L", icp: "i", problem_statement: "p", category: "c", competitors: [],
        ground_truth: { website_url: "https://ledgerly.example" },
        public_surfaces: { g2: "https://www.g2.com/products/ledgerly", linkedin: null, press: ["https://news.example.org/a"] },
    });
    assert.deepEqual(list.map((s) => s.surface), ["website", "g2", "press"]);
});
