// src\tests\aiVisibility\textAndFacts.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { describePricing, extractPricing, normalizeStage, pricingTypesCompatible, stageRank } from "../../agents/aiVisibility/tools/facts";
import { dice, domainOf, recall, splitSentences, stem, tokenize } from "../../agents/aiVisibility/tools/text";

test("stemming matches common inflections", () => {
    assert.equal(stem("categorizes"), stem("categorization"));
    assert.equal(stem("categorizing"), stem("categorizes"));
    assert.equal(stem("invoices"), stem("invoice"));
});

test("tokenize drops stopwords and punctuation", () => {
    assert.deepEqual(tokenize("The AI-powered tool, for freelancers!"), ["ai", "power", "tool", "freelancer"]);
});

test("recall measures how much of the reference appears in the candidate", () => {
    assert.equal(recall("an app that categorizes expenses automatically", "automatic expense categorization") >= 0.5, true);
    assert.equal(recall("a payments processor for banks", "automatic expense categorization"), 0);
    assert.equal(recall("anything", ""), 0);
});

test("dice is symmetric and zero for unrelated text", () => {
    assert.equal(dice("scheduling meetings across time zones", "time zone aware scheduling") > 0.3, true);
    assert.equal(dice("alpha beta", "gamma delta"), 0);
});

test("sentences keep exact offsets so quotes are real substrings", () => {
    const text = "Orbit is a scheduling tool. It was founded in 2021!\n- Fast\n- Cheap";
    const sentences = splitSentences(text);
    assert.deepEqual(sentences.map((s) => s.text), ["Orbit is a scheduling tool.", "It was founded in 2021!", "- Fast", "- Cheap"]);
    for (const s of sentences) assert.equal(text.slice(s.start, s.end), s.text);
});

test("domainOf strips www and rejects garbage", () => {
    assert.equal(domainOf("https://www.G2.com/products/x"), "g2.com");
    assert.equal(domainOf("not a url"), null);
});

test("funding stages normalise and order correctly", () => {
    assert.equal(normalizeStage("We closed our Series A last year"), "series a");
    assert.equal(normalizeStage("Pre-seed stage"), "pre-seed");
    assert.equal(normalizeStage("a seed round"), "seed");
    assert.equal(normalizeStage("bootstrapped"), null);
    assert.ok(stageRank("seed") < stageRank("series a"));
});

test("pricing: model type, prices and periods are extracted", () => {
    const claim = extractPricing("Ledgerly costs $19 per month on a subscription basis.");
    assert.equal(claim?.model_type, "subscription");
    assert.deepEqual(claim?.prices, [{ amount: 19, period: "month" }]);
    assert.equal(describePricing(claim!), "subscription, $19/month");
});

test("pricing: freemium wins over subscription, and per-seat is recognised", () => {
    assert.equal(extractPricing("Freemium, with a paid plan at $12 per month")?.model_type, "freemium");
    assert.equal(extractPricing("$30 per seat per month")?.model_type, "per_seat");
    assert.equal(extractPricing("Pay-as-you-go pricing")?.model_type, "usage_based");
    assert.equal(extractPricing("They help teams schedule meetings."), null);
});

test("pricing: thousands separators and cents parse", () => {
    assert.deepEqual(extractPricing("Enterprise plans start at $1,200.50 per year")?.prices, [{ amount: 1200.5, period: "year" }]);
});

test("subscription-family models do not contradict each other", () => {
    assert.equal(pricingTypesCompatible("subscription", "per_seat"), true);
    assert.equal(pricingTypesCompatible("subscription", "usage_based"), false);
    assert.equal(pricingTypesCompatible("freemium", "freemium"), true);
});
