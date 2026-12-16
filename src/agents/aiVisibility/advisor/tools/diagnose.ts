// Turns a stored audit into diagnoses: named problems, each with the evidence behind it. Pure and deterministic, with no
// LLM, so the same audit always yields the same diagnoses and every one can be traced to a field of the audit output.
import { DISCOVERY_QUERY_TYPES, GROUND_TRUTH_FIELDS, type ParsedResponse, type QueryType, type VisibilityQuery } from "../../../../types/aiVisibility";
import { DIAGNOSIS_TYPES, fieldLabel, type Diagnosis, type DiagnosisType, type Evidence, type Severity } from "../../../../types/aiVisibilityAdvisor";
import type { AIVisibilityOutput } from "../../../../types/schema";
import { slug } from "../../tools/generateQueries";
import type { AdvisorConfig } from "../config";

export interface DiagnoseInput {
    output: AIVisibilityOutput;
    /** The startup's parsed answers; empty when none were stored (framing checks are then skipped). */
    parsed: ParsedResponse[];
    /** The audit's query set, used to show query text; empty when unavailable. */
    queries: VisibilityQuery[];
    config: AdvisorConfig;
}

type Context = DiagnoseInput & { measured: string[]; queryText: Map<string, string> };

/**
 * The audit's flag for the startup's own website failing to fetch, if any. Only the website counts: LinkedIn and G2
 * routinely block automated fetches, so their failures say nothing. Shared with the progress report's re-check.
 */
export const websiteFetchError = (flags: AIVisibilityOutput["findings"]["flag_details"]) =>
    flags.find((f) => f.code === "run_error" && f.message.startsWith("consistency_audit: website could not be fetched"));

// Statuses a site sends a client it chose not to serve (auth wall, bot block, rate limit), as opposed to an outage.
const REFUSAL_STATUS = /\bHTTP (401|403|429)\b/;
const isBotRefusal = (message: string): boolean => REFUSAL_STATUS.test(message);

/** Whether some query type mentions the startup often enough that AI systems clearly have information about it. */
function isVisible(ctx: Context): boolean {
    const rates = Object.values(ctx.output.findings.metrics.mention_rate_by_query_type).filter((r): r is number => r !== null);
    return rates.some((r) => r >= ctx.config.thresholds.visible_mention_rate);
}

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const pct = (value: number): string => `${Math.round(value * 100)}%`;
const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** Optional evidence fields are only set when present, so absent values never appear as undefined keys. */
function evidence(kind: Evidence["kind"], ref: string, extra: { quote?: string | undefined; claimed?: string | null | undefined; truth?: string | null | undefined } = {}): Evidence {
    return {
        kind,
        ref,
        ...(extra.quote ? { quote: extra.quote } : {}),
        ...(extra.claimed ? { claimed: extra.claimed } : {}),
        ...(extra.truth ? { truth: extra.truth } : {}),
    };
}

function answerEvidence(ctx: Context, queryId: string): Evidence {
    return evidence("ai_answer", queryId, { quote: ctx.queryText.get(queryId) });
}

function weakMeasurement(ctx: Context): Diagnosis[] {
    const { output, config } = ctx;
    const t = config.thresholds;
    const breakdown = output.confidence_breakdown;
    const succeeded = output.run_stats.calls_succeeded;
    const problems: Evidence[] = [];

    if (breakdown.ground_truth_completeness < t.min_ground_truth_completeness) {
        problems.push(evidence("metric", "confidence_breakdown.ground_truth_completeness", { quote: `${pct(breakdown.ground_truth_completeness)} of the ground-truth profile was provided` }));
    }
    if (succeeded > 0 && breakdown.mean_parse_confidence < t.min_mean_parse_confidence) {
        problems.push(evidence("metric", "confidence_breakdown.mean_parse_confidence", { quote: `answers were read with ${pct(breakdown.mean_parse_confidence)} mean confidence` }));
    }
    const undeterminedShare = succeeded > 0 ? output.run_stats.undetermined_responses / succeeded : 0;
    if (undeterminedShare > t.max_undetermined_share) {
        problems.push(evidence("metric", "run_stats.undetermined_responses", { quote: `${output.run_stats.undetermined_responses} of ${succeeded} answers could not be determined` }));
    }
    if (problems.length === 0) return [];

    return [{
        diagnosis_id: "d_weak_measurement",
        type: "weak_measurement",
        severity: breakdown.ground_truth_completeness < t.critical_ground_truth_completeness ? "critical" : "warning",
        summary: `The audit had too little to check against: ${problems.map((p) => p.quote).join("; ")}. Findings below may be incomplete.`,
        affected_models: ctx.measured,
        evidence: problems,
    }];
}

function discovery(ctx: Context): Diagnosis[] {
    const { output, config } = ctx;
    const t = config.thresholds;
    const metrics = output.findings.metrics;
    const rate = output.scoring_details.component_scores.mention_rate;
    if (rate === null || rate === undefined || rate >= t.low_discovery_mention_rate) return [];

    const byType = metrics.mention_rate_by_query_type;
    const lowTypes = DISCOVERY_QUERY_TYPES.filter((type) => {
        const value = byType[type];
        return value !== null && value !== undefined && value < t.low_discovery_mention_rate;
    });
    const affectedTypes: QueryType[] = lowTypes.length > 0 ? lowTypes : [...DISCOVERY_QUERY_TYPES];
    const lowModels = Object.entries(metrics.mention_rate_by_model)
        .filter((entry): entry is [string, number] => entry[1] !== null && entry[1] < t.low_discovery_mention_rate)
        .map(([model]) => model);

    const typeRates = DISCOVERY_QUERY_TYPES.map((type) => `${type} ${byType[type] === null || byType[type] === undefined ? "n/a" : pct(byType[type] as number)}`).join(", ");
    const missed = unique(ctx.parsed.filter((r) => DISCOVERY_QUERY_TYPES.includes(r.query_type) && r.mentioned === false).map((r) => r.query_id));
    const proof = [
        evidence("metric", "scoring_details.component_scores.mention_rate", { quote: `mentioned in ${pct(rate)} of category and problem answers (${typeRates})` }),
        ...missed.map((id) => answerEvidence(ctx, id)),
    ];

    const direct = byType.direct;
    const accuracy = metrics.accuracy_score;
    const recognized = direct !== null && direct !== undefined && direct >= t.recognized_direct_mention_rate
        && accuracy !== null && accuracy >= t.recognized_accuracy;
    const severity: Severity = rate < t.critical_discovery_mention_rate ? "critical" : "warning";
    const name = output.startup_name;

    if (recognized) {
        return [{
            diagnosis_id: "d_recognized_not_recommended",
            type: "recognized_not_recommended",
            severity,
            summary: `AI answers describe ${name} correctly when asked by name (accuracy ${pct(accuracy)}), but mention it in only ${pct(rate)} of category and problem answers.`,
            affected_models: lowModels,
            affected_query_types: affectedTypes,
            evidence: [evidence("metric", "metrics.mention_rate_by_query_type.direct", { quote: `answered about by name in ${pct(direct)} of direct questions` }), ...proof],
        }];
    }
    return [{
        diagnosis_id: "d_invisible_in_discovery",
        type: "invisible_in_discovery",
        severity,
        summary: `${name} is mentioned in only ${pct(rate)} of category and problem answers, where buyers look for options without naming a product.`,
        affected_models: lowModels,
        affected_query_types: affectedTypes,
        evidence: proof,
    }];
}

function wrongFacts(ctx: Context): Diagnosis[] {
    const wrong = ctx.output.findings.accuracy_diff.filter((e) => e.verdict === "incorrect" || e.verdict === "partially_correct");
    return GROUND_TRUTH_FIELDS.flatMap((field): Diagnosis[] => {
        const entries = wrong.filter((e) => e.field === field);
        if (entries.length === 0) return [];
        const allLexical = entries.every((e) => e.method === "lexical");
        const structuredIncorrect = entries.some((e) => e.verdict === "incorrect" && e.method === "structured");
        const first = entries[0] as (typeof entries)[number];
        const claimed = first.claimed ? `"${first.claimed}"` : "a different value";
        const truth = first.truth ? ` instead of "${first.truth}"` : "";
        // Word overlap reads a correct paraphrase as wrong (a real market leader got 16 such "wrong" descriptions), so a
        // field with only lexical verdicts is a note to verify, which planActions turns into no fix action.
        if (allLexical) {
            return [{
                diagnosis_id: `d_wrong_facts_${field}`,
                type: "wrong_facts",
                severity: "info",
                summary: `AI answers describe your ${fieldLabel(field)} differently from your profile in ${entries.length} answer(s), e.g. ${claimed}. This comes from word overlap, which often flags a correct paraphrase; verify a few answers before changing anything.`,
                affected_models: unique(entries.map((e) => e.model)),
                affected_fields: [field],
                evidence: entries.map((e) => evidence("accuracy_diff", e.response_id, { quote: e.evidence_quote, claimed: e.claimed, truth: e.truth })),
            }];
        }
        return [{
            diagnosis_id: `d_wrong_facts_${field}`,
            type: "wrong_facts",
            severity: structuredIncorrect ? "critical" : "warning",
            summary: `AI answers state the wrong ${fieldLabel(field)} in ${entries.length} answer(s), e.g. ${claimed}${truth}.`,
            affected_models: unique(entries.map((e) => e.model)),
            affected_fields: [field],
            evidence: entries.map((e) => evidence("accuracy_diff", e.response_id, { quote: e.evidence_quote, claimed: e.claimed, truth: e.truth })),
        }];
    });
}

function staleFacts(ctx: Context): Diagnosis[] {
    const flags = ctx.output.findings.knowledge_cutoff_flags;
    const outdated = ctx.output.findings.accuracy_diff.filter((e) => e.verdict === "outdated");
    const fields = unique([...flags.map((f) => f.field), ...outdated.map((e) => e.field as string)]);
    return fields.map((field): Diagnosis => {
        const fieldFlags = flags.filter((f) => f.field === field);
        const fieldOutdated = outdated.filter((e) => e.field === field);
        const proof = [
            ...fieldFlags.map((f) => evidence("cutoff_flag", f.query_id, { quote: f.evidence_quote, claimed: f.stale_value, truth: f.current_value })),
            ...fieldOutdated.map((e) => evidence("accuracy_diff", e.response_id, { quote: e.evidence_quote, claimed: e.claimed, truth: e.truth })),
        ];
        const example = proof[0] as Evidence;
        return {
            diagnosis_id: `d_stale_facts_${slug(field)}`,
            type: "stale_facts",
            severity: "warning",
            summary: `AI answers still give an outdated ${fieldLabel(field)}${example.claimed ? `: "${example.claimed}"` : ""}${example.truth ? ` (now "${example.truth}")` : ""}.`,
            affected_models: unique([...fieldFlags.map((f) => f.model), ...fieldOutdated.map((e) => e.model)]),
            affected_fields: [field],
            evidence: proof,
        };
    });
}

function inconsistentSurfaces(ctx: Context): Diagnosis[] {
    const issues = ctx.output.findings.consistency_issues;
    const fields = unique(issues.map((i) => i.field));
    return fields.map((field): Diagnosis => {
        const fieldIssues = issues.filter((i) => i.field === field);
        return {
            diagnosis_id: `d_inconsistent_surfaces_${slug(field)}`,
            type: "inconsistent_surfaces",
            severity: "warning",
            summary: `Your public pages disagree about your ${fieldLabel(field)} (${fieldIssues.length} contradiction(s)), which gives AI models mixed signals.`,
            affected_models: ctx.measured,
            affected_fields: [field],
            evidence: fieldIssues.map((i) => evidence("consistency_issue", `${i.surface}/${i.field}`, {
                quote: `${i.surface} says "${i.value}"; ${i.conflicts_with} says "${i.conflicting_value}"`,
            })),
        };
    });
}

function missingFromCitedSources(ctx: Context): Diagnosis[] {
    const gaps = ctx.output.findings.source_trace
        .filter((s) => !s.startup_present && s.competitor_citations > 0)
        .sort((a, b) => b.competitor_citations - a.competitor_citations || a.domain.localeCompare(b.domain));
    if (gaps.length === 0) return [];
    return [{
        diagnosis_id: "d_missing_from_cited_sources",
        type: "missing_from_cited_sources",
        severity: "warning",
        summary: `AI answers cite ${gaps.length} source(s) that list your competitors but not you, led by ${(gaps[0] as (typeof gaps)[number]).domain}.`,
        affected_models: ctx.measured,
        evidence: gaps.map((g) => evidence("source_trace", g.domain, { quote: `cited ${g.competitor_citations} time(s) alongside competitors; ${ctx.output.startup_name} not present` })),
    }];
}

/**
 * A real gap: the competitor is mentioned more often, or wins several answers even though the startup leads overall.
 * A leader losing one answer (Canva vs Adobe Express) is noise and would only produce a needless comparison page.
 */
function isRealGap(gap: AIVisibilityOutput["findings"]["competitive_gap"][number], config: AdvisorConfig): boolean {
    if (gap.queries_they_win.length === 0) return false;
    const behind = gap.their_mention_rate !== null && (gap.our_mention_rate === null || gap.their_mention_rate > gap.our_mention_rate);
    return behind || gap.queries_they_win.length >= config.thresholds.competitor_wins_when_ahead;
}

function losingToCompetitor(ctx: Context): Diagnosis[] {
    const queryType = new Map(ctx.queries.map((q) => [q.query_id, q.query_type]));
    return ctx.output.findings.competitive_gap
        .filter((gap) => isRealGap(gap, ctx.config))
        .map((gap): Diagnosis => {
            const theirs = gap.their_mention_rate === null ? "n/a" : pct(gap.their_mention_rate);
            const ours = gap.our_mention_rate === null ? "n/a" : pct(gap.our_mention_rate);
            const types = unique(gap.queries_they_win.map((id) => queryType.get(id)).filter((t): t is QueryType => t !== undefined));
            return {
                diagnosis_id: `d_losing_to_competitor_${slug(gap.competitor)}`,
                type: "losing_to_competitor",
                severity: "warning",
                summary: `${gap.competitor} appears ahead of ${ctx.output.startup_name} in ${gap.queries_they_win.length} discovery answer(s) (mentioned in ${theirs} of answers vs ${ours}).`,
                affected_models: ctx.measured,
                affected_query_types: types.length > 0 ? types : [...DISCOVERY_QUERY_TYPES],
                evidence: [
                    evidence("competitive_gap", gap.competitor, { quote: `${gap.competitor} ${theirs} vs ${ctx.output.startup_name} ${ours}` }),
                    ...gap.queries_they_win.map((id) => answerEvidence(ctx, id)),
                ],
            };
        });
}

function negativeFraming(ctx: Context): Diagnosis[] {
    const mentions = ctx.parsed.filter((r) => r.mentioned === true && r.status !== "undetermined");
    const negative = mentions.filter((r) => r.framing === "negative" || r.framing === "caveated");
    if (mentions.length === 0 || negative.length / mentions.length < ctx.config.thresholds.negative_framing_share) return [];
    return [{
        diagnosis_id: "d_negative_or_caveated_framing",
        type: "negative_or_caveated_framing",
        severity: "warning",
        summary: `${negative.length} of ${mentions.length} answers that mention ${ctx.output.startup_name} do so with a caveat or negatively.`,
        affected_models: unique(negative.map((r) => r.provider)),
        evidence: negative.map((r) => evidence("ai_answer", r.response_id, { quote: ctx.queryText.get(r.query_id) })),
    }];
}

function fromAuditFlags(ctx: Context): Diagnosis[] {
    const out: Diagnosis[] = [];
    const flags = ctx.output.findings.flag_details;

    const misattribution = flags.find((f) => f.code === "misattribution");
    if (misattribution) {
        out.push({
            diagnosis_id: "d_misattributed",
            type: "misattributed",
            severity: "critical",
            summary: `Some AI answers describe a different product under the name ${ctx.output.startup_name}.`,
            affected_models: ctx.measured,
            evidence: [
                evidence("audit_flag", "misattribution", { quote: misattribution.message }),
                ...(misattribution.evidence_ids ?? []).map((id) => evidence("ai_answer", id)),
            ],
        });
    }

    const website = websiteFetchError(flags);
    if (website) {
        const refused = isBotRefusal(website.message);
        // Bot protection refuses our generic fetcher on sites AI crawlers read fine; when answers clearly know the
        // startup, the refusal says nothing about AI access. An outage (5xx, 404, timeout, DNS) is always reported.
        if (!(refused && isVisible(ctx))) {
            out.push({
                diagnosis_id: "d_surfaces_unreachable",
                type: "surfaces_unreachable",
                severity: refused ? "info" : "warning",
                summary: refused
                    ? "Your website refused our automated fetch. That is often bot protection that still lets AI crawlers in, so check that it does."
                    : "Your website could not be fetched by an automated client, so crawlers may not be able to read it either.",
                affected_models: ctx.measured,
                evidence: [evidence("audit_flag", "consistency_audit.website", { quote: website.message })],
            });
        }
    }
    return out;
}

const TYPE_RANK = new Map<DiagnosisType, number>(DIAGNOSIS_TYPES.map((type, index) => [type, index]));

export function diagnose(input: DiagnoseInput): Diagnosis[] {
    // Only the startup's own parses count; a store may also hold competitor parses for the same answers.
    const parsed = input.parsed.filter((r) => r.subject === input.output.startup_name);
    const ctx: Context = {
        ...input,
        parsed,
        measured: input.output.run_stats.models_queried,
        queryText: new Map(input.queries.map((q) => [q.query_id, q.text])),
    };
    const cap = input.config.max_evidence_per_diagnosis;

    return [
        ...weakMeasurement(ctx),
        ...discovery(ctx),
        ...wrongFacts(ctx),
        ...staleFacts(ctx),
        ...inconsistentSurfaces(ctx),
        ...missingFromCitedSources(ctx),
        ...losingToCompetitor(ctx),
        ...negativeFraming(ctx),
        ...fromAuditFlags(ctx),
    ]
        .map((d) => ({ ...d, evidence: d.evidence.slice(0, cap) }))
        .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
            || (TYPE_RANK.get(a.type) ?? 0) - (TYPE_RANK.get(b.type) ?? 0)
            || a.diagnosis_id.localeCompare(b.diagnosis_id));
}
