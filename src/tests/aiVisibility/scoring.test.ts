// src\tests\aiVisibility\scoring.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
    accuracyScore,
    compositeScore,
    computeConfidence,
    computeScores,
    determinable,
    fairnessScore,
    mentionRate,
} from "../../agents/aiVisibility/tools/calculateVisibilityScore";
import type { AccuracyDiffEntry, DimensionScores, ParsedResponse } from "../../types/aiVisibility";
import { config, GROUND_TRUTH, groundTruthWithout, parsed } from "./helpers";

const cfg = config();
const entry = (field: AccuracyDiffEntry["field"], verdict: AccuracyDiffEntry["verdict"]): AccuracyDiffEntry => ({
    model: "gemini", field, verdict, claimed: "c", truth: "t", query_id: "q", response_id: "r", method: "structured",
});
const discovery = (mentioned: boolean | null, extra: Partial<ParsedResponse> = {}) =>
    parsed({ query_type: "category", mentioned, response_id: `d${Math.random()}`, ...extra });

// ---- ACCEPTANCE 2: no vibe scores ----

test("ACCEPTANCE 2: the composite equals the documented weighted formula exactly", () => {
    const scores: DimensionScores = { mention_rate: 0.5, accuracy: 0.8, position: 0.4, sentiment: 0.6, competitive_fairness: 0.2 };
    // 0.30*0.5 + 0.25*0.8 + 0.15*0.4 + 0.15*0.6 + 0.15*0.2
    const expected = 0.3 * 0.5 + 0.25 * 0.8 + 0.15 * 0.4 + 0.15 * 0.6 + 0.15 * 0.2;
    const result = compositeScore(scores, cfg);
    assert.ok(Math.abs((result.composite as number) - expected) < 1e-12, `${result.composite} vs ${expected}`);
    assert.deepEqual(result.included, ["mention_rate", "position", "accuracy", "sentiment", "competitive_fairness"]);
    assert.ok(Math.abs(Object.values(result.weights).reduce((a, b) => a + b, 0) - 1) < 1e-12);
});

test("default weights are the documented ones and come from config", () => {
    assert.deepEqual(cfg.weights, { mention_rate: 0.3, accuracy: 0.25, position: 0.15, sentiment: 0.15, competitive_fairness: 0.15 });
    const custom = config({ weights: { mention_rate: 1, accuracy: 0, position: 0, sentiment: 0, competitive_fairness: 0 } });
    assert.equal(compositeScore({ mention_rate: 0.4, accuracy: 0.9, position: 0.9, sentiment: 0.9, competitive_fairness: 0.9 }, custom).composite, 0.4);
});

test("a dimension that is not evaluable is dropped and the remaining weights are renormalised", () => {
    const scores: DimensionScores = { mention_rate: 0.5, accuracy: null, position: 0.4, sentiment: 0.6, competitive_fairness: null };
    const result = compositeScore(scores, cfg);
    const total = 0.3 + 0.15 + 0.15;
    const expected = (0.3 * 0.5 + 0.15 * 0.4 + 0.15 * 0.6) / total;
    assert.ok(Math.abs((result.composite as number) - expected) < 1e-12);
    assert.deepEqual(result.included, ["mention_rate", "position", "sentiment"]);
    assert.ok(Math.abs((result.weights.mention_rate as number) - 0.3 / total) < 1e-12);
});

test("nothing evaluable means no composite", () => {
    const none: DimensionScores = { mention_rate: null, accuracy: null, position: null, sentiment: null, competitive_fairness: null };
    assert.equal(compositeScore(none, cfg).composite, null);
});

// ---- ACCEPTANCE 3: mention-rate integrity ----

test("ACCEPTANCE 3: direct queries never change the mention rate", () => {
    const base = [discovery(true), discovery(false), discovery(false), discovery(true)];
    const withDirect = [...base, ...Array.from({ length: 10 }, () => parsed({ query_type: "direct", mentioned: true }))];
    assert.equal(mentionRate(base, ["category", "problem"]), 0.5);
    assert.equal(mentionRate(withDirect, ["category", "problem"]), 0.5);
    const full = computeScores({ startupResponses: withDirect, competitorComparisons: [], competitorStats: null, accuracyEntries: [], groundTruth: GROUND_TRUTH, queriedModels: ["gemini"] }, cfg);
    assert.equal(full.scores.mention_rate, 0.5);
});

test("undetermined responses are excluded from the denominator", () => {
    const responses = [discovery(true), discovery(false), discovery(null, { status: "undetermined", parse_confidence: 0 })];
    assert.equal(determinable(responses).length, 2);
    assert.equal(mentionRate(responses, ["category", "problem"]), 0.5);
});

test("mention rate is reported per model with null for models that were not queried", () => {
    const responses = [discovery(true, { provider: "gemini" }), discovery(false, { provider: "gemini" })];
    const result = computeScores({ startupResponses: responses, competitorComparisons: [], competitorStats: null, accuracyEntries: [], groundTruth: GROUND_TRUTH, queriedModels: ["gemini"] }, cfg);
    assert.equal(result.mention_rate_by_model.gemini, 0.5);
    assert.equal(result.mention_rate_by_model.grok, null);
    assert.equal(result.mention_rate_by_model.chatgpt, null);
});

// ---- position / sentiment ----

test("position averages mentioned responses only and counts non-mentions separately", () => {
    const responses = [discovery(true, { position_score: 1 }), discovery(true, { position_score: 0.5 }), discovery(false, { position_score: null })];
    const result = computeScores({ startupResponses: responses, competitorComparisons: [], competitorStats: null, accuracyEntries: [], groundTruth: GROUND_TRUTH, queriedModels: ["gemini"] }, cfg);
    assert.equal(result.scores.position, 0.75);
    assert.equal(result.non_mention_count, 1);
});

test("sentiment maps framing labels through the configured table", () => {
    const responses = [
        discovery(true, { framing: "recommended" }), discovery(true, { framing: "caveated" }),
        discovery(true, { framing: "misattributed" }), discovery(true, { framing: "neutral_listing" }),
    ];
    const result = computeScores({ startupResponses: responses, competitorComparisons: [], competitorStats: null, accuracyEntries: [], groundTruth: GROUND_TRUTH, queriedModels: ["gemini"] }, cfg);
    assert.ok(Math.abs((result.scores.sentiment as number) - (1 + 0.4 + 0 + 0.6) / 4) < 1e-12);
});

// ---- accuracy ----

test("accuracy is the weighted share of correct fields; partial counts half; not_stated is excluded", () => {
    const entries = [
        entry("product_description", "correct"), entry("key_differentiators", "partially_correct"),
        entry("pricing_model", "incorrect"), entry("current_stage", "not_stated"), entry("founding_year", "outdated"),
    ];
    // evaluable: description .30*1, differentiators .25*.5, pricing .20*0, founding .10*0 ; stage excluded
    const expected = (0.3 * 1 + 0.25 * 0.5) / (0.3 + 0.25 + 0.2 + 0.1);
    assert.ok(Math.abs((accuracyScore(entries, GROUND_TRUTH, cfg) as number) - expected) < 1e-12);
});

test("unverified claims are left out of accuracy, like not_stated: they are neither right nor wrong", () => {
    const withUnverified = [entry("pricing_model", "correct"), entry("product_description", "unverified"), entry("key_differentiators", "unverified")];
    assert.equal(accuracyScore(withUnverified, GROUND_TRUTH, cfg), 1, "only the verified pricing counts");
    assert.equal(accuracyScore([entry("product_description", "unverified")], GROUND_TRUTH, cfg), null, "nothing verifiable means not evaluable");
});

test("accuracy is not evaluable when every field is not_stated or the ground truth is missing", () => {
    assert.equal(accuracyScore([entry("pricing_model", "not_stated")], GROUND_TRUTH, cfg), null);
    assert.equal(accuracyScore([entry("pricing_model", "correct")], groundTruthWithout("pricing_model"), cfg), null);
});

// ---- fairness ----

test("fairness: equal share of voice scores 1, a minority share scores below 1, capped at 1", () => {
    const startup = (count: number, qid: string) => parsed({ query_type: "comparison", query_id: qid, mention_count: count });
    const rival = (count: number, qid: string) => parsed({ query_type: "comparison", query_id: qid, mention_count: count, subject: "QuickBooks" });

    const equal = fairnessScore({ startupResponses: [startup(3, "a")], competitorComparisons: [rival(3, "a")], competitorStats: null }, cfg);
    assert.equal(equal.score, 1);
    assert.equal(equal.basis, "comparison_only");

    const minority = fairnessScore({ startupResponses: [startup(1, "a")], competitorComparisons: [rival(3, "a")], competitorStats: null }, cfg);
    assert.ok(Math.abs((minority.score as number) - (0.25 / 0.75)) < 1e-12);

    const dominant = fairnessScore({ startupResponses: [startup(9, "a")], competitorComparisons: [rival(1, "a")], competitorStats: null }, cfg);
    assert.equal(dominant.score, 1);
});

test("fairness is multiplied by (1 - misattribution rate)", () => {
    const startup = [
        parsed({ query_type: "comparison", query_id: "a", mention_count: 2, framing: "misattributed" }),
        parsed({ query_type: "comparison", query_id: "b", mention_count: 2 }),
    ];
    const rivals = [parsed({ query_type: "comparison", query_id: "a", mention_count: 2, subject: "X" }), parsed({ query_type: "comparison", query_id: "b", mention_count: 2, subject: "X" })];
    assert.equal(fairnessScore({ startupResponses: startup, competitorComparisons: rivals, competitorStats: null }, cfg).score, 0.5);
});

test("fairness blends in the benchmark ratio when benchmarking succeeded, and says so", () => {
    const startup = [parsed({ query_type: "comparison", query_id: "a", mention_count: 2 }), discovery(true), discovery(false)];
    const rivals = [parsed({ query_type: "comparison", query_id: "a", mention_count: 2, subject: "X" })];
    const stats = [{ competitor: "X", their_mention_rate: 1, our_mention_rate: 0.5, their_avg_position_score: null, their_sentiment_score: null, queries_they_win: [], determinable_responses: 2 }];
    const result = fairnessScore({ startupResponses: startup, competitorComparisons: rivals, competitorStats: stats }, cfg);
    // comparison part 1.0, benchmark ratio 0.5/1.0, equal blend
    assert.equal(result.basis, "comparison_and_benchmark");
    assert.ok(Math.abs((result.score as number) - (0.5 * 1 + 0.5 * 0.5)) < 1e-12);
});

test("fairness is not evaluable without comparison answers", () => {
    assert.deepEqual(fairnessScore({ startupResponses: [discovery(true)], competitorComparisons: [], competitorStats: null }, cfg), { score: null, basis: "not_evaluable" });
});

// ---- confidence ----

test("confidence is ground-truth completeness x model coverage x mean parse confidence", () => {
    const result = computeConfidence({
        groundTruthCompleteness: 0.8,
        providerStats: [{ provider: "a", attempted: 10, succeeded: 10 }, { provider: "b", attempted: 10, succeeded: 1 }],
        startupResponses: [parsed({ parse_confidence: 0.9 }), parsed({ parse_confidence: 0.7 }), parsed({ mentioned: null, status: "undetermined", parse_confidence: 0 })],
    }, cfg);
    assert.equal(result.model_coverage, 0.5);
    assert.ok(Math.abs(result.mean_parse_confidence - 0.8) < 1e-9);
    assert.ok(Math.abs(result.confidence - 0.8 * 0.5 * 0.8) < 1e-3);
});

test("confidence drops on its own when ground truth is thin, with no hard-coded penalty", () => {
    const providerStats = [{ provider: "a", attempted: 5, succeeded: 5 }];
    const startupResponses = [parsed({ parse_confidence: 1 })];
    const full = computeConfidence({ groundTruthCompleteness: 1, providerStats, startupResponses }, cfg).confidence;
    const thin = computeConfidence({ groundTruthCompleteness: 0.4, providerStats, startupResponses }, cfg).confidence;
    assert.equal(full, 1);
    assert.equal(thin, 0.4);
});

test("no successful models or no determinable responses means zero confidence", () => {
    assert.equal(computeConfidence({ groundTruthCompleteness: 1, providerStats: [], startupResponses: [parsed()] }, cfg).confidence, 0);
    assert.equal(computeConfidence({ groundTruthCompleteness: 1, providerStats: [{ provider: "a", attempted: 1, succeeded: 1 }], startupResponses: [] }, cfg).confidence, 0);
});
