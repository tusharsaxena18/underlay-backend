// Turns diagnoses into concrete, ranked actions for the founder. Pure and deterministic: step wording is filled from
// the audit and the founder's own ground truth, and ranking follows a documented formula (priorityScore).
import { GROUND_TRUTH_FIELDS, type VisibilityQuery } from "../../../../types/aiVisibility";
import {
    fieldLabel,
    type AdvisorAction,
    type AdvisorInput,
    type AdvisorPlan,
    type ActionCategory,
    type Diagnosis,
    type Draft,
    type Effort,
    type Impact,
    type Severity,
    type TimeToEffect,
} from "../../../../types/aiVisibilityAdvisor";
import type { AIVisibilityInput, AIVisibilityOutput } from "../../../../types/schema";
import { resolveConfig } from "../../config";
import { slug } from "../../tools/generateQueries";
import type { AdvisorConfig } from "../config";
import { buildCorrectionNote, buildJsonLd, type DeterministicDraft } from "./jsonLd";

export interface PlanActionsInput {
    diagnoses: Diagnosis[];
    output: AIVisibilityOutput;
    /** The audit's input, i.e. the founder's ground truth and public surfaces at the time of the audit. */
    inputSnapshot: AIVisibilityInput;
    queries: VisibilityQuery[];
    context: AdvisorInput;
    previousPlan: AdvisorPlan | null;
    config: AdvisorConfig;
}

export interface PlanActionsResult {
    actions: AdvisorAction[];
    schedule: { this_week: string[]; later: string[] };
    limitations: string[];
}

export interface PriorityFactors {
    severity: Severity;
    impact: Impact;
    effort: Effort;
    /** Share of the audit's queries this action is checked against (0..1). */
    queryShare: number;
    modelCount: number;
    measured: boolean;
}

/** severity × impact × reach × measured / effort, with reach = 1 + query share + a bonus per extra affected model. */
export function priorityScore(f: PriorityFactors, config: AdvisorConfig): number {
    const p = config.priority;
    const reach = 1 + Math.min(1, Math.max(0, f.queryShare)) + p.extra_model_reach * (Math.max(1, f.modelCount) - 1);
    return (p.severity[f.severity] * p.impact[f.impact] * reach * (f.measured ? 1 : p.unmeasured_factor)) / p.effort_cost[f.effort];
}

/** An action before ranking: everything except the computed score and status. */
type Candidate = Omit<AdvisorAction, "priority_score" | "status" | "effort" | "expected_impact" | "time_to_effect" | "measured"> & {
    effort?: Effort;
    expected_impact?: Impact;
    time_to_effect?: TimeToEffect;
};

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const TIME_RANK: Record<TimeToEffect, number> = { retrieval_days_to_weeks: 0, training_months: 1, measurement_only: 2 };
const MAX_QUOTED_QUERIES = 3;
const DOMAIN_SURFACE: Record<string, string> = { "g2.com": "g2", "producthunt.com": "product_hunt", "linkedin.com": "linkedin", "crunchbase.com": "crunchbase", "capterra.com": "capterra" };

const unique = <T>(values: T[]): T[] => [...new Set(values)];
const quoted = (texts: string[]): string[] => texts.slice(0, MAX_QUOTED_QUERIES).map((text) => `"${text}"`);

function deterministicDraft(kind: Draft["kind"], draft: DeterministicDraft): Draft {
    return { kind, content: draft.content, facts_used: draft.facts_used, generated_by: "deterministic", validation: { passed: true, problems: [] }, needs_review: true };
}

function groundTruthValue(snapshot: AIVisibilityInput, field: string): string | null {
    const value = (snapshot.ground_truth as Record<string, unknown>)[field];
    if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : null;
    if (typeof value === "number") return String(value);
    return typeof value === "string" && value.trim().length > 0 ? value : null;
}

class ActionBuilder {
    private readonly candidates = new Map<string, Candidate>();

    constructor(private readonly input: PlanActionsInput) {}

    private get name(): string { return this.input.output.startup_name; }
    private get measured(): string[] { return this.input.output.run_stats.models_queried; }

    private queryText(id: string): string | undefined {
        return this.input.queries.find((q) => q.query_id === id)?.text;
    }

    /** Adds a candidate; a second diagnosis producing the same action id is merged into it. */
    add(candidate: Candidate): void {
        const existing = this.candidates.get(candidate.action_id);
        if (existing) {
            existing.diagnosis_ids = unique([...existing.diagnosis_ids, ...candidate.diagnosis_ids]);
            existing.models = unique([...existing.models, ...candidate.models]);
            return;
        }
        this.candidates.set(candidate.action_id, candidate);
    }

    all(): Candidate[] { return [...this.candidates.values()]; }

    weakMeasurement(d: Diagnosis): void {
        const snapshot = this.input.inputSnapshot;
        const missing = GROUND_TRUTH_FIELDS.filter((field) => groundTruthValue(snapshot, field) === null).map(fieldLabel);
        const surfaces = snapshot.public_surfaces;
        const hasSurfaces = surfaces !== undefined && Object.values(surfaces).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
        const steps = [
            ...(missing.length > 0 ? [`Add your ${missing.join(", ")} to the startup profile so every AI answer can be checked against them.`] : []),
            ...(!hasSurfaces ? ["Add your public surfaces (website, G2, LinkedIn, Product Hunt, press) so the audit can check them for contradictions."] : []),
            ...(d.evidence.some((e) => e.ref === "run_stats.undetermined_responses")
                ? [`Pair ${this.name} with its category in the profile so answers about it can be told apart from other uses of the name.`]
                : []),
            "Re-run the audit once the profile is complete.",
        ];
        this.add({
            action_id: "a_improve_measurement",
            title: "Complete your profile so the audit can check more",
            category: "improve_measurement",
            diagnosis_ids: [d.diagnosis_id],
            surface: null,
            steps,
            impact_basis: "Each missing fact removes a check from the audit and lowers its confidence.",
            time_to_effect: "measurement_only",
            models: this.measured,
            verification: { metric: "confidence_breakdown.ground_truth_completeness", query_ids: [], how_to_check: "The next audit reports a more complete ground truth and fewer undetermined answers." },
        });
    }

    discovery(d: Diagnosis): void {
        const snapshot = this.input.inputSnapshot;
        const missedIds = d.evidence.filter((e) => e.kind === "ai_answer").map((e) => e.ref);
        const missedTexts = missedIds.map((id) => this.queryText(id)).filter((t): t is string => t !== undefined);
        const recognized = d.type === "recognized_not_recommended";
        this.add({
            action_id: "a_create_content_discovery",
            title: recognized ? "Turn name recognition into recommendations" : "Publish pages that answer the questions where you are missing",
            category: "create_content",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                `Publish a page (FAQ, guide or use-case page) that explains how ${this.name} helps ${snapshot.icp} with ${snapshot.problem_statement}.`,
                ...(missedTexts.length > 0 ? [`Make sure it directly answers questions such as ${quoted(missedTexts).join(", ")}.`] : []),
                `Describe ${this.name} in the words buyers use: "${snapshot.category}" for "${snapshot.icp}".`,
            ],
            impact_basis: "Category and problem answers are where buyers find options they have not heard of; this is the largest weight in the visibility score.",
            models: d.affected_models.length > 0 ? d.affected_models : this.measured,
            verification: { metric: "scoring_details.component_scores.mention_rate", query_ids: missedIds, how_to_check: "The next audit mentions you in more category and problem answers, starting with the questions listed." },
        });

        // Per-model advice from the audit's own model heuristics, for the models that actually under-mention the startup.
        const heuristics = resolveConfig().model_heuristics;
        for (const model of d.affected_models) {
            const heuristic = heuristics[model];
            if (!heuristic || heuristic.actions.length === 0) continue;
            this.add({
                action_id: `a_get_listed_${slug(model)}`,
                title: `Strengthen the sources ${heuristic.label} draws on`,
                category: "get_listed",
                diagnosis_ids: [d.diagnosis_id],
                surface: null,
                steps: heuristic.actions,
                impact_basis: `${heuristic.label} tends to draw on ${heuristic.focus}.`,
                models: [model],
                verification: { metric: `metrics.mention_rate_by_model.${model}`, query_ids: missedIds, how_to_check: `The next audit shows a higher mention rate for ${heuristic.label}.` },
            });
        }
    }

    wrongFacts(d: Diagnosis): void {
        const field = d.affected_fields?.[0];
        // An info finding is word-overlap only (see diagnose): the founder verifies it, there is nothing to correct yet.
        if (!field || d.severity === "info") return;
        const entries = this.input.output.findings.accuracy_diff.filter((e) => e.field === field && (e.verdict === "incorrect" || e.verdict === "partially_correct"));
        const truth = entries.find((e) => e.truth)?.truth ?? groundTruthValue(this.input.inputSnapshot, field);
        const claimed = unique(entries.map((e) => e.claimed).filter((c): c is string => Boolean(c)));
        const label = fieldLabel(field);
        const surfaces = this.input.config.fact_surfaces[field] ?? ["website"];
        this.add({
            action_id: `a_fix_facts_${slug(field)}`,
            title: `Correct your ${label} wherever it is published`,
            category: "fix_facts",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                truth ? `State your ${label} exactly as "${truth}" on: ${surfaces.join(", ")}.` : `State your current ${label} clearly on: ${surfaces.join(", ")}.`,
                ...(claimed.length > 0 ? [`Find and update older pages, listings or articles that say ${quoted(claimed).join(" or ")}.`] : []),
                "Add the structured-data block from the structured-data action so crawlers read the same fact.",
            ],
            impact_basis: `AI answers state the wrong ${label}; accuracy is a quarter of the visibility score and wrong facts mislead buyers directly.`,
            models: d.affected_models,
            verification: { metric: `accuracy_diff.${field}`, query_ids: unique(entries.map((e) => e.query_id)), how_to_check: `The next audit's accuracy check marks ${label} correct.` },
        });
    }

    staleFacts(d: Diagnosis): void {
        const field = d.affected_fields?.[0];
        if (!field) return;
        const flags = this.input.output.findings.knowledge_cutoff_flags.filter((f) => f.field === field);
        const label = fieldLabel(field);
        const surfaces = unique(flags.flatMap((f) => f.surfaces_to_update_first));
        const ordered = surfaces.length > 0 ? surfaces : (this.input.config.fact_surfaces[field] ?? ["website"]);
        const stale = d.evidence.find((e) => e.claimed)?.claimed;
        const current = d.evidence.find((e) => e.truth)?.truth ?? groundTruthValue(this.input.inputSnapshot, field);
        const [first, ...rest] = ordered;

        const draft = current && stale ? deterministicDraft("correction_note", { content: buildCorrectionNote(this.name, label, current, stale), facts_used: [{ field, value: current }] }) : undefined;
        this.add({
            action_id: `a_refresh_stale_${slug(field)}`,
            title: `Replace your outdated ${label} on the pages AI tools read`,
            category: "refresh_stale",
            diagnosis_ids: [d.diagnosis_id],
            surface: first ?? null,
            steps: [
                `Update your ${label}${current ? ` to "${current}"` : ""} on ${first ?? "your website"} first.`,
                ...(rest.length > 0 ? [`Then update it on: ${rest.join(", ")}.`] : []),
                ...(draft ? ["Publish a short dated update (draft below) so search engines and AI tools see the change."] : []),
            ],
            impact_basis: `AI answers still give an earlier ${label}; the surfaces are ordered by where models are most likely to pick up the change.`,
            models: d.affected_models,
            ...(draft ? { draft } : {}),
            verification: { metric: `knowledge_cutoff_flags.${field}`, query_ids: unique(flags.map((f) => f.query_id)), how_to_check: `The next audit raises no outdated-${label} flag.` },
        });
    }

    inconsistentSurfaces(d: Diagnosis): void {
        const field = d.affected_fields?.[0];
        if (!field) return;
        const issues = this.input.output.findings.consistency_issues.filter((i) => i.field === field);
        const label = fieldLabel(field);
        const truth = groundTruthValue(this.input.inputSnapshot, field);
        this.add({
            action_id: `a_fix_consistency_${slug(field)}`,
            title: `Make your ${label} the same on every public page`,
            category: "fix_consistency",
            diagnosis_ids: [d.diagnosis_id],
            surface: issues[0]?.surface ?? null,
            steps: [
                ...issues.map((i) => `${i.surface} says "${i.value}" but ${i.conflicts_with} says "${i.conflicting_value}".`),
                `Use one wording for your ${label} everywhere${truth ? `: "${truth}"` : ""}.`,
            ],
            impact_basis: "Contradicting pages give every model mixed signals about the same fact.",
            models: d.affected_models,
            verification: { metric: `consistency_issues.${field}`, query_ids: [], how_to_check: `The next audit finds no contradiction about your ${label}.` },
        });
    }

    missingFromCitedSources(d: Diagnosis): void {
        const config = this.input.config;
        const owned = this.input.context.surfaces_owned ?? {};
        const gaps = this.input.output.findings.source_trace
            .filter((s) => !s.startup_present && s.competitor_citations > 0)
            .sort((a, b) => b.competitor_citations - a.competitor_citations || a.domain.localeCompare(b.domain))
            .slice(0, config.max_listing_actions);
        for (const gap of gaps) {
            const surfaceKey = DOMAIN_SURFACE[gap.domain] ?? gap.domain.split(".")[0] ?? gap.domain;
            const hasProfile = owned[surfaceKey] === "has_profile";
            this.add({
                action_id: `a_get_listed_${slug(gap.domain)}`,
                title: hasProfile ? `Update your ${gap.domain} profile so it gets cited` : `Get listed on ${gap.domain}`,
                category: "get_listed",
                diagnosis_ids: [d.diagnosis_id],
                surface: gap.domain,
                steps: hasProfile
                    ? [`Your ${gap.domain} profile exists but was not cited. Complete its description, category, pricing and reviews so it matches your website.`]
                    : [gap.how_to_get_listed, "Use the same description and pricing as your website so the facts match."],
                ...(gap.competitor_citations >= config.thresholds.high_impact_competitor_citations ? { expected_impact: "high" as const } : {}),
                impact_basis: `AI answers cited ${gap.domain} ${gap.competitor_citations} time(s) alongside competitors, and you are not on it.`,
                models: d.affected_models,
                verification: { metric: `source_trace.${gap.domain}.startup_present`, query_ids: [], how_to_check: `The next audit finds you on ${gap.domain} when it is cited.` },
            });
        }
    }

    losingToCompetitor(d: Diagnosis): void {
        const gap = this.input.output.findings.competitive_gap.find((g) => `d_losing_to_competitor_${slug(g.competitor)}` === d.diagnosis_id);
        if (!gap) return;
        const texts = gap.queries_they_win.map((id) => this.queryText(id)).filter((t): t is string => t !== undefined);
        this.add({
            action_id: `a_competitive_content_${slug(gap.competitor)}`,
            title: `Publish an honest comparison: ${this.name} vs ${gap.competitor}`,
            category: "competitive_content",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                `Write a comparison page covering who each product is for, pricing and the real differences, using only claims you can back up.`,
                ...(texts.length > 0 ? [`Make sure it answers questions such as ${quoted(texts).join(", ")}.`] : []),
                "Link it from your homepage or pricing page so crawlers find it.",
            ],
            impact_basis: `${gap.competitor} is ahead of you in ${gap.queries_they_win.length} discovery answer(s).`,
            models: d.affected_models,
            verification: { metric: `competitive_gap.${gap.competitor}.queries_they_win`, query_ids: gap.queries_they_win, how_to_check: `The next audit shows ${gap.competitor} ahead in fewer of these answers.` },
        });
    }

    negativeFraming(d: Diagnosis): void {
        this.add({
            action_id: "a_address_caveats",
            title: "Address the caveats AI answers repeat about you",
            category: "create_content",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                "Read the answers listed in the evidence and note the caveat they repeat (price, missing features, maturity, support).",
                "Publish factual content that addresses it: an FAQ entry, documentation, a changelog entry or a customer story.",
            ],
            impact_basis: "Sentiment is 15% of the visibility score, and a repeated caveat discourages buyers even when you are mentioned.",
            models: d.affected_models,
            verification: { metric: "metrics.sentiment_score", query_ids: [], how_to_check: "The next audit shows fewer caveated or negative mentions." },
        });
    }

    misattributed(d: Diagnosis): void {
        const snapshot = this.input.inputSnapshot;
        this.add({
            action_id: "a_disambiguate",
            title: `Make it clear which ${this.name} you are`,
            category: "create_content",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                `Pair your name with your category everywhere: "${this.name}, ${snapshot.category} for ${snapshot.icp}".`,
                "Link your profiles to each other and to your website (the sameAs list in the structured-data block does this for crawlers).",
                "If another company shares the name, add one line on your About page saying what you are not.",
            ],
            expected_impact: "high",
            impact_basis: "Answers about a different company under your name count against you and confuse buyers.",
            models: d.affected_models,
            verification: { metric: "findings.flag_details.misattribution", query_ids: [], how_to_check: "The next audit raises no misattribution flag." },
        });
    }

    surfacesUnreachable(d: Diagnosis): void {
        this.add({
            action_id: "a_technical_access_website",
            // An info diagnosis means the site refused our fetcher, which may be harmless bot protection: ask for a check.
            title: d.severity === "info" ? "Check that AI crawlers can read your website" : "Make your website readable by crawlers",
            category: "technical_access",
            diagnosis_ids: [d.diagnosis_id],
            surface: "website",
            steps: [
                "Check that robots.txt does not block the AI crawlers you want to reach you (for example GPTBot, ClaudeBot, PerplexityBot and Google-Extended).",
                "Make sure the homepage returns HTTP 200 to non-browser clients and is not behind a bot challenge.",
                "Put key facts (what you do, pricing, stage) in the page HTML, not only in JavaScript-rendered content.",
            ],
            impact_basis: "A page crawlers cannot read cannot inform AI answers.",
            models: d.affected_models,
            verification: { metric: "consistency_audit.website.reachable", query_ids: [], how_to_check: "The next audit fetches your website without an error." },
        });
    }

    /** One structured-data action shared by every diagnosis it helps (wrong facts, misattribution). */
    structuredData(diagnoses: Diagnosis[]): void {
        if (diagnoses.length === 0) return;
        const jsonLd = buildJsonLd(this.input.inputSnapshot);
        if (jsonLd.facts_used.length === 0) return;
        this.add({
            action_id: "a_structured_data",
            title: "Add structured data with your key facts",
            category: "structured_data",
            diagnosis_ids: diagnoses.map((d) => d.diagnosis_id),
            surface: "website",
            steps: [
                "Add the JSON-LD block below to the <head> of your homepage.",
                "Check it with a schema.org validator before publishing.",
            ],
            impact_basis: "Structured data states your facts in a form search engines and crawlers read unambiguously.",
            models: unique(diagnoses.flatMap((d) => d.affected_models)),
            draft: deterministicDraft("json_ld", jsonLd),
            verification: { metric: "metrics.accuracy_score", query_ids: [], how_to_check: "The next audit's accuracy check marks more facts correct." },
        });
    }
}

/** Links the audit's own one-line recommendations to the action that expands on them. */
function linkRecommendations(actions: AdvisorAction[], output: AIVisibilityOutput): void {
    const byId = new Map(actions.map((a) => [a.action_id, a]));
    const firstOf = (category: ActionCategory) => actions.find((a) => a.category === category);
    for (const rec of output.findings.model_recommendations) {
        const t = rec.triggered_by;
        const cutoff = /^knowledge_cutoff_flags\[[^/\]]+\/([^\]]+)\]/.exec(t);
        const consistency = /^consistency_issues\[[^/\]]+\/([^\]]+)\]/.exec(t);
        const competitor = /^competitive_gap\[([^\]]+)\]/.exec(t);
        const mentions = /^metrics\.mention_rate_by_model\.([a-z0-9_]+)/.exec(t);
        const target = cutoff ? byId.get(`a_refresh_stale_${slug(cutoff[1] ?? "")}`)
            : consistency ? byId.get(`a_fix_consistency_${slug(consistency[1] ?? "")}`)
                : competitor ? byId.get(`a_competitive_content_${slug(competitor[1] ?? "")}`)
                    : mentions ? byId.get(`a_get_listed_${slug(mentions[1] ?? "")}`) ?? byId.get("a_create_content_discovery")
                        : t.startsWith("accuracy_diff[") ? firstOf("fix_facts")
                            : undefined;
        if (target && !target.source_recommendation) target.source_recommendation = t;
    }
}

function schedule(actions: AdvisorAction[], capacity: number, config: AdvisorConfig): PlanActionsResult["schedule"] {
    const thisWeek: string[] = [];
    const later: string[] = [];
    let used = 0;
    for (const action of actions.filter((a) => a.status === "todo")) {
        const hours = config.effort_hours[action.effort];
        if (used + hours <= capacity) {
            thisWeek.push(action.action_id);
            used += hours;
        } else {
            later.push(action.action_id);
        }
    }
    // A plan always has a first step, even when the top action is bigger than the weekly capacity.
    if (thisWeek.length === 0 && later.length > 0) thisWeek.push(later.shift() as string);
    return { this_week: thisWeek, later };
}

export function planActions(input: PlanActionsInput): PlanActionsResult {
    const { diagnoses, output, context, previousPlan, config } = input;
    const builder = new ActionBuilder(input);
    const limitations: string[] = [];

    // Keep comparison pages for the competitors that win the most answers; the rest would be near-identical tasks.
    const rivals = output.findings.competitive_gap
        .filter((g) => g.queries_they_win.length > 0)
        .sort((a, b) => b.queries_they_win.length - a.queries_they_win.length || a.competitor.localeCompare(b.competitor));
    const keptRivals = new Set(rivals.slice(0, config.max_competitor_actions).map((g) => `d_losing_to_competitor_${slug(g.competitor)}`));
    const cutRivals = rivals.slice(config.max_competitor_actions).map((g) => g.competitor);
    if (cutRivals.length > 0) {
        limitations.push(`Comparison pages are suggested only for the ${config.max_competitor_actions} competitor(s) that win the most answers; also ahead of you: ${cutRivals.join(", ")}.`);
    }

    for (const d of diagnoses) {
        if (d.type === "losing_to_competitor" && !keptRivals.has(d.diagnosis_id)) continue;
        switch (d.type) {
            case "weak_measurement": builder.weakMeasurement(d); break;
            case "invisible_in_discovery":
            case "recognized_not_recommended": builder.discovery(d); break;
            case "wrong_facts": builder.wrongFacts(d); break;
            case "stale_facts": builder.staleFacts(d); break;
            case "inconsistent_surfaces": builder.inconsistentSurfaces(d); break;
            case "missing_from_cited_sources": builder.missingFromCitedSources(d); break;
            case "losing_to_competitor": builder.losingToCompetitor(d); break;
            case "negative_or_caveated_framing": builder.negativeFraming(d); break;
            case "misattributed": builder.misattributed(d); break;
            case "surfaces_unreachable": builder.surfacesUnreachable(d); break;
        }
    }
    builder.structuredData(diagnoses.filter((d) => (d.type === "wrong_facts" && d.severity !== "info") || d.type === "misattributed"));

    const measured = output.run_stats.models_queried;
    const grounded = measured.some((m) => config.grounded_models.includes(m));
    const webTime: TimeToEffect = grounded ? "retrieval_days_to_weeks" : "training_months";
    const severityOf = new Map(diagnoses.map((d) => [d.diagnosis_id, d.severity]));
    const queriesGenerated = Math.max(1, output.run_stats.queries_generated);
    const excluded = new Set(context.exclusions ?? []);
    const previous = new Map((previousPlan?.actions ?? []).map((a) => [a.action_id, a]));

    let actions: AdvisorAction[] = builder.all()
        .filter((c) => !excluded.has(c.category))
        .map((c): AdvisorAction => {
            const defaults = config.categories[c.category];
            const effort = c.effort ?? defaults.effort;
            const impact = c.expected_impact ?? defaults.impact;
            const severity = c.diagnosis_ids
                .map((id) => severityOf.get(id) ?? "info")
                .sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])[0] ?? "info";
            const models = c.models.length > 0 ? c.models : measured;
            const isMeasured = models.every((m) => measured.includes(m));
            const score = priorityScore({ severity, impact, effort, queryShare: c.verification.query_ids.length / queriesGenerated, modelCount: models.length, measured: isMeasured }, config);

            const prior = previous.get(c.action_id);
            const carried = prior && (prior.status === "skipped" || prior.status === "not_applicable") ? prior.status : "todo";
            const reopened = prior?.status === "done"
                ? { history_note: `Marked done in plan ${previousPlan?.plan_id ?? "(previous)"}, but this audit still shows the problem. Changes can take time to reach AI answers; check that the update is live.` }
                : {};

            return {
                ...c,
                effort,
                expected_impact: impact,
                time_to_effect: c.time_to_effect ?? webTime,
                priority_score: Number(score.toFixed(4)),
                models,
                measured: isMeasured,
                status: carried,
                ...reopened,
            };
        });

    // When the profile is too thin to trust the audit, completing it comes before acting on the findings.
    const pinMeasurement = diagnoses.some((d) => d.type === "weak_measurement" && d.severity === "critical");
    const pinned = (a: AdvisorAction): number => (pinMeasurement && a.category === "improve_measurement" ? 0 : 1);
    actions.sort((a, b) => pinned(a) - pinned(b)
        || b.priority_score - a.priority_score
        || TIME_RANK[a.time_to_effect] - TIME_RANK[b.time_to_effect]
        || a.action_id.localeCompare(b.action_id));

    if (actions.length > config.max_actions) {
        limitations.push(`${actions.length - config.max_actions} lower-priority action(s) were left out of this plan (limit ${config.max_actions}).`);
        actions = actions.slice(0, config.max_actions);
    }
    linkRecommendations(actions, output);

    return {
        actions,
        schedule: schedule(actions, context.capacity_hours_per_week ?? config.default_capacity_hours_per_week, config),
        limitations,
    };
}
