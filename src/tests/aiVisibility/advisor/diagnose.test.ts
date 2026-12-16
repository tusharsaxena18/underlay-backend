import assert from "node:assert/strict";
import test from "node:test";
import { diagnose } from "../../../agents/aiVisibility/advisor/tools/diagnose";
import type { Diagnosis } from "../../../types/aiVisibilityAdvisor";
import { parsed } from "../helpers";
import { advisorConfig, auditOutput, QUERIES } from "./fixtures";

const run = (output = auditOutput(), parsedRows = [] as ReturnType<typeof parsed>[]) =>
    diagnose({ output, parsed: parsedRows, queries: QUERIES, config: advisorConfig() });
const types = (diagnoses: Diagnosis[]) => diagnoses.map((d) => d.type);
const byType = (diagnoses: Diagnosis[], type: Diagnosis["type"]) => diagnoses.filter((d) => d.type === type);

test("a healthy audit produces no diagnoses", () => {
    assert.deepEqual(run(), []);
});

test("low discovery mention rate is diagnosed with the queries where the startup was missing", () => {
    const missed = [
        parsed({ response_id: "p_cat_01", query_id: "cat_01", query_type: "category", mentioned: false }),
        parsed({ response_id: "p_prob_01", query_id: "prob_01", query_type: "problem", mentioned: false }),
        parsed({ response_id: "p_cat_02", query_id: "cat_02", query_type: "category", mentioned: true }),
    ];
    const out = run(auditOutput({ discovery_mention_rate: 0.2, accuracy_score: 0.4 }), missed);
    const [d] = byType(out, "invisible_in_discovery");
    assert.ok(d, `got ${types(out).join(", ")}`);
    assert.equal(d.severity, "warning");
    assert.deepEqual(d.affected_models, ["gemini"]);
    assert.deepEqual(d.affected_query_types, ["category", "problem"]);
    const answers = d.evidence.filter((e) => e.kind === "ai_answer");
    assert.deepEqual(answers.map((e) => e.ref).sort(), ["cat_01", "prob_01"]);
    assert.equal(answers.find((e) => e.ref === "cat_01")?.quote, "What is the best bookkeeping software for freelancers?", "the query text is shown");
});

test("a discovery mention rate below the critical threshold is critical", () => {
    const [d] = byType(run(auditOutput({ discovery_mention_rate: 0.05, accuracy_score: 0.4 })), "invisible_in_discovery");
    assert.equal(d?.severity, "critical");
});

test("a mention rate exactly at the threshold is not diagnosed", () => {
    const threshold = advisorConfig().thresholds.low_discovery_mention_rate;
    assert.deepEqual(types(run(auditOutput({ discovery_mention_rate: threshold }))), []);
});

test("recognized by name but not recommended replaces the plain discovery diagnosis", () => {
    const out = run(auditOutput({ discovery_mention_rate: 0.1, accuracy_score: 0.9, mention_rate_by_query_type: { category: 0.1, problem: 0.1, comparison: 1, direct: 1 } }));
    assert.equal(byType(out, "recognized_not_recommended").length, 1);
    assert.equal(byType(out, "invisible_in_discovery").length, 0, "the more specific diagnosis wins");
});

test("incorrect facts are diagnosed per field, with claimed and true values", () => {
    const out = run(auditOutput({
        findings: {
            accuracy_diff: [
                { model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "subscription $19/month", query_id: "dir_01", response_id: "r1", evidence_quote: "Ledgerly is free", method: "structured" },
                { model: "gemini", field: "pricing_model", verdict: "correct", claimed: "$19", truth: "subscription $19/month", query_id: "dir_01", response_id: "r2", method: "structured" },
                { model: "gemini", field: "product_description", verdict: "partially_correct", claimed: "an accounting app", truth: "AI bookkeeping assistant", query_id: "dir_01", response_id: "r3", method: "lexical" },
            ],
        },
    }));
    const wrong = byType(out, "wrong_facts");
    assert.deepEqual(wrong.map((d) => d.affected_fields?.[0]).sort(), ["pricing_model", "product_description"]);

    const pricing = wrong.find((d) => d.affected_fields?.[0] === "pricing_model");
    assert.equal(pricing?.severity, "critical", "a structured incorrect verdict is critical");
    assert.equal(pricing?.evidence.length, 1, "correct verdicts are not evidence of a problem");
    assert.equal(pricing?.evidence[0]?.claimed, "free");
    assert.equal(pricing?.evidence[0]?.truth, "subscription $19/month");
    assert.equal(pricing?.evidence[0]?.quote, "Ledgerly is free");

    // Changed in the Canva follow-up: word-overlap verdicts on free text flagged correct paraphrases as wrong (16 of a
    // market leader's descriptions), so lexical-only evidence is now a note to verify ("info"), not a warning.
    const description = wrong.find((d) => d.affected_fields?.[0] === "product_description");
    assert.equal(description?.severity, "info", "lexical-only evidence is a note to verify");
    assert.match(description?.summary ?? "", /verify/i);
    assert.match(description?.summary ?? "", /paraphrase/i);
});

test("a field with any structured verdict is a real finding, even when other verdicts are lexical", () => {
    const out = run(auditOutput({
        findings: {
            accuracy_diff: [
                { model: "gemini", field: "pricing_model", verdict: "partially_correct", claimed: "$15 per month", truth: "$18 per month", query_id: "dir_01", response_id: "r1", method: "structured" },
                { model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "pay per design", truth: "$18 per month", query_id: "dir_01", response_id: "r2", method: "lexical" },
            ],
        },
    }));
    const [pricing] = byType(out, "wrong_facts");
    assert.equal(pricing?.severity, "warning", "structured partial evidence is a warning");
    assert.doesNotMatch(pricing?.summary ?? "", /verify/i);
});

test("outdated facts from cutoff flags are diagnosed as stale, per field", () => {
    const out = run(auditOutput({
        findings: {
            knowledge_cutoff_flags: [
                { model: "gemini", field: "current_stage", stale_value: "Seed", current_value: "Series A", evidence_quote: "a seed-stage startup", query_id: "dir_01", reason: "earlier_stage", surfaces_to_update_first: ["linkedin", "press"] },
            ],
        },
    }));
    const [d] = byType(out, "stale_facts");
    assert.ok(d);
    assert.deepEqual(d.affected_fields, ["current_stage"]);
    assert.equal(d.evidence[0]?.claimed, "Seed");
    assert.equal(d.evidence[0]?.truth, "Series A");
});

test("surface contradictions, uncited sources and competitor wins each produce a diagnosis", () => {
    const out = run(auditOutput({
        findings: {
            consistency_issues: [{ surface: "g2", field: "pricing_model", value: "Free", conflicts_with: "website", conflicting_value: "From $19/mo" }],
            source_trace: [
                { domain: "g2.com", competitor_citations: 5, startup_present: false, signals: [], how_to_get_listed: "Create or claim a vendor profile on G2." },
                { domain: "capterra.com", competitor_citations: 0, startup_present: false, signals: [], how_to_get_listed: "x" },
                { domain: "reddit.com", competitor_citations: 3, startup_present: true, signals: [], how_to_get_listed: "x" },
            ],
            competitive_gap: [
                { competitor: "QuickBooks", their_mention_rate: 0.9, our_mention_rate: 0.8, queries_they_win: ["cat_01"] },
                { competitor: "Wave", their_mention_rate: 0.5, our_mention_rate: 0.8, queries_they_win: [] },
            ],
        },
    }));
    assert.equal(byType(out, "inconsistent_surfaces").length, 1);

    const [sources] = byType(out, "missing_from_cited_sources");
    assert.deepEqual(sources?.evidence.map((e) => e.ref), ["g2.com"], "only domains that cite competitors and not the startup");

    const losing = byType(out, "losing_to_competitor");
    assert.equal(losing.length, 1, "only competitors that actually win queries");
    assert.match(losing[0]?.summary ?? "", /QuickBooks/);
    assert.ok(losing[0]?.evidence.some((e) => e.kind === "ai_answer" && e.ref === "cat_01"));
});

test("misattribution and an unreachable website come from the audit's flags", () => {
    // Low visibility: a refused fetch is only worth checking when AI answers rarely mention the startup (see below).
    const out = run(auditOutput({
        discovery_mention_rate: 0.1,
        mention_rate_by_query_type: { category: 0.1, problem: 0.1, comparison: 0.2, direct: 0.3 },
        findings: {
            flag_details: [
                { code: "misattribution", severity: "warning", message: "3 of 10 answers attribute a different product to the name.", evidence_ids: ["r4", "r5"] },
                { code: "run_error", severity: "warning", message: "consistency_audit: website could not be fetched (HTTP 403)" },
                { code: "run_error", severity: "warning", message: "consistency_audit: linkedin could not be fetched (HTTP 999)" },
            ],
        },
    }));
    assert.equal(byType(out, "misattributed")[0]?.severity, "critical");
    const unreachable = byType(out, "surfaces_unreachable");
    assert.equal(unreachable.length, 1, "only the startup's own website, since LinkedIn and G2 routinely block fetches");
    assert.equal(unreachable[0]?.severity, "info", "a refusal (403) to our fetcher is not proof that AI crawlers are blocked");
    assert.match(unreachable[0]?.summary ?? "", /refused/i);
});

const websiteError = (message: string, visible: boolean) => run(auditOutput({
    ...(visible ? {} : { discovery_mention_rate: 0.1, mention_rate_by_query_type: { category: 0.1, problem: 0.1, comparison: 0.2, direct: 0.3 } }),
    findings: { flag_details: [{ code: "run_error", severity: "warning", message: `consistency_audit: website could not be fetched (${message})` }] },
}));

test("a refused fetch is dropped when AI answers clearly know the startup; a real outage never is", () => {
    for (const refusal of ["HTTP 401", "HTTP 403", "HTTP 429"]) {
        assert.deepEqual(byType(websiteError(refusal, true), "surfaces_unreachable"), [], `${refusal} for a visible startup`);
    }
    for (const outage of ["HTTP 503", "HTTP 404", "fetch timed out after 10000ms", "getaddrinfo ENOTFOUND ledgerly.example.com"]) {
        const [d] = byType(websiteError(outage, true), "surfaces_unreachable");
        assert.equal(d?.severity, "warning", `${outage} is a real failure, visible or not`);
        assert.match(d?.summary ?? "", /could not be fetched/i);
    }
});

test("competitor diagnoses need a real gap: they are mentioned more, or win several answers while behind overall", () => {
    const gap = (their: number, ours: number, wins: string[]) => byType(run(auditOutput({
        findings: { competitive_gap: [{ competitor: "QuickBooks", their_mention_rate: their, our_mention_rate: ours, queries_they_win: wins }] },
    })), "losing_to_competitor");
    assert.equal(gap(0.83, 1, ["cat_01"]).length, 0, "ahead overall and losing one answer is noise (the Canva vs Adobe Express case)");
    assert.equal(gap(0.83, 1, ["cat_01", "cat_02"]).length, 0, "still below the default of 3 answers");
    assert.equal(gap(0.83, 1, ["cat_01", "cat_02", "prob_01"]).length, 1, "ahead overall but losing 3 answers is a pattern");
    assert.equal(gap(0.9, 0.2, ["cat_01"]).length, 1, "a competitor mentioned more often is always a gap");
    assert.equal(gap(0.5, 0.5, ["cat_01"]).length, 0, "level, with a single lost answer, is not");
    const configured = diagnose({
        output: auditOutput({ findings: { competitive_gap: [{ competitor: "QuickBooks", their_mention_rate: 0.83, our_mention_rate: 1, queries_they_win: ["cat_01"] }] } }),
        parsed: [], queries: QUERIES, config: advisorConfig({ thresholds: { competitor_wins_when_ahead: 1 } }),
    });
    assert.equal(byType(configured, "losing_to_competitor").length, 1, "the threshold is configurable");
});

test("negative or caveated framing is diagnosed when it is a meaningful share of mentions", () => {
    const rows = [
        parsed({ response_id: "a", framing: "caveated" }),
        parsed({ response_id: "b", framing: "negative" }),
        parsed({ response_id: "c", framing: "recommended" }),
        parsed({ response_id: "d", framing: "neutral_listing" }),
        parsed({ response_id: "e", framing: "negative", mentioned: false }),
    ];
    const [d] = byType(run(auditOutput(), rows), "negative_or_caveated_framing");
    assert.ok(d, "2 of 4 mentions are negative or caveated");
    assert.deepEqual(d.evidence.map((e) => e.ref).sort(), ["a", "b"]);

    assert.equal(byType(run(auditOutput(), rows.slice(2)), "negative_or_caveated_framing").length, 0);
});

test("weak measurement is driven by what the founder can fix, not by how many models were queried", () => {
    const [veryThin] = byType(run(auditOutput({ ground_truth_completeness: 0.2 })), "weak_measurement");
    assert.equal(veryThin?.severity, "critical");
    const [thin] = byType(run(auditOutput({ ground_truth_completeness: 0.6 })), "weak_measurement");
    assert.equal(thin?.severity, "warning");
    const [undetermined] = byType(run(auditOutput({ undetermined_responses: 20 })), "weak_measurement");
    assert.equal(undetermined?.severity, "warning");
    // Overall confidence is low whenever only one of five models is queried; that alone is a setup limit, not a founder task.
    assert.equal(byType(run(auditOutput({ confidence: 0.2 })), "weak_measurement").length, 0);
});

test("diagnoses are ordered by severity and have stable, unique ids", () => {
    const output = auditOutput({
        ground_truth_completeness: 0.2,
        discovery_mention_rate: 0.2,
        accuracy_score: 0.3,
        findings: { consistency_issues: [{ surface: "g2", field: "pricing_model", value: "Free", conflicts_with: "website", conflicting_value: "$19" }] },
    });
    const first = run(output);
    const second = run(output);
    assert.deepEqual(first, second, "deterministic");
    const rank = { critical: 0, warning: 1, info: 2 } as const;
    for (let i = 1; i < first.length; i += 1) assert.ok(rank[(first[i - 1] as Diagnosis).severity] <= rank[(first[i] as Diagnosis).severity]);
    assert.equal(new Set(first.map((d) => d.diagnosis_id)).size, first.length);
});

test("evidence per diagnosis is capped", () => {
    const cap = advisorConfig().max_evidence_per_diagnosis;
    const entries = Array.from({ length: cap + 4 }, (_, i) => ({
        model: "gemini", field: "founding_year" as const, verdict: "incorrect" as const, claimed: "2019", truth: "2022",
        query_id: "dir_01", response_id: `r${i}`, method: "structured" as const,
    }));
    const [d] = byType(run(auditOutput({ findings: { accuracy_diff: entries } })), "wrong_facts");
    assert.equal(d?.evidence.length, cap);
});
