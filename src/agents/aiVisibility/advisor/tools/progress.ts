// Compares a plan's baseline audit with a follow-up audit, action by action. Pure and deterministic, with no LLM:
// it reads each action's verification metric before and after and labels the change. A label states what moved, not
// why; ATTRIBUTION_NOTE says so on every report.
import type { StoredRun } from "../../../../services/persistence/visibilityStore";
import type { ParsedResponse, RawResponse } from "../../../../types/aiVisibility";
import type { ActionEvent, AdvisorAction, AdvisorPlan, ProgressAction, ProgressOutcome, ProgressReport } from "../../../../types/aiVisibilityAdvisor";
import { computeDeltas } from "../../tools/compareLongitudinalRuns";
import type { AdvisorConfig } from "../config";
import { mentionModelOf, readVerificationMetric, watchedMentionRate, type MetricReading } from "./verificationMetric";

export const ATTRIBUTION_NOTE =
    "These results compare two audits. A change after an action is consistent with that action having helped, but it does not prove it: model updates, competitors' activity and the randomness of AI answers also move these numbers.";

export interface ProgressInput {
    plan: AdvisorPlan;
    baseline: StoredRun;
    followup: StoredRun;
    /** Parsed answers, used to re-measure mentions on the exact questions an action targeted; null when not stored. */
    parsed: { baseline: ParsedResponse[] | null; followup: ParsedResponse[] | null };
    /** Raw responses, used only to compare model versions; null when not stored. */
    raw: { baseline: RawResponse[] | null; followup: RawResponse[] | null };
    events: ActionEvent[];
    config: AdvisorConfig;
    generatedAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const daysBetween = (from: string, to: string): number => Math.floor((Date.parse(to) - Date.parse(from)) / DAY_MS);

/** Model id to the version(s) that answered, e.g. { gemini: "gemini-2.5-flash-lite-001" }. */
function modelVersions(rows: RawResponse[]): Record<string, string> {
    const versions = new Map<string, Set<string>>();
    for (const row of rows.filter((r) => r.status === "success")) {
        const set = versions.get(row.provider) ?? new Set<string>();
        set.add(row.model_version);
        versions.set(row.provider, set);
    }
    return Object.fromEntries([...versions].sort(([a], [b]) => a.localeCompare(b)).map(([model, set]) => [model, [...set].sort().join(", ")]));
}

export interface ActionHistory {
    completedAt?: string;
    publishedUrl?: string;
}

/**
 * The plan's status is the current one: it is written with every event, and events in the same millisecond have no
 * reliable order. Events add the last "done" time (while the action is still done) and the latest published URL.
 */
export function actionHistory(action: AdvisorAction, events: ActionEvent[]): ActionHistory {
    const own = events.filter((e) => e.action_id === action.action_id).sort((a, b) => a.ts.localeCompare(b.ts));
    const history: ActionHistory = {};
    const lastDone = own.filter((e) => e.to_status === "done").at(-1);
    if (action.status === "done" && lastDone) history.completedAt = lastDone.ts;
    const url = own.filter((e) => e.published_url).at(-1)?.published_url;
    if (url) history.publishedUrl = url;
    return history;
}

/**
 * Before and after for one action. A mention-rate action is measured on the questions it targeted when both runs have
 * parsed answers for them, since the aggregate rate dilutes the change; otherwise both sides use the audit metric.
 */
function readBoth(action: AdvisorAction, input: ProgressInput): { before: MetricReading; after: MetricReading; watched: number } {
    const metric = action.verification.metric;
    const mention = mentionModelOf(metric);
    const { baseline: pb, followup: pf } = input.parsed;
    if (mention && action.verification.query_ids.length > 0 && pb && pf) {
        const options = { subject: input.plan.startup_name, queryIds: action.verification.query_ids, ...mention };
        const before = watchedMentionRate(pb, options);
        const after = watchedMentionRate(pf, options);
        if (before !== null && after !== null) {
            return { before: { value: before, better: "higher" }, after: { value: after, better: "higher" }, watched: action.verification.query_ids.length };
        }
    }
    return { before: readVerificationMetric(input.baseline.output, metric), after: readVerificationMetric(input.followup.output, metric), watched: 0 };
}

// Rates are stored to many decimals; changes smaller than this are noise, not movement.
const EPSILON = 1e-9;

function judge(action: AdvisorAction, input: ProgressInput, comparable: string | null): ProgressAction {
    const history = actionHistory(action, input.events);
    const { before, after, watched } = readBoth(action, input);
    const base: ProgressAction = {
        action_id: action.action_id,
        title: action.title,
        status: action.status,
        ...(history.completedAt ? { completed_at: history.completedAt } : {}),
        ...(history.publishedUrl ? { published_url: history.publishedUrl } : {}),
        verification_metric: action.verification.metric,
        direction: before.better === "higher" ? "higher_is_better" : "lower_is_better",
        before: before.value,
        after: after.value,
        outcome: "not_evaluable",
        note: "",
    };

    const notes: string[] = [];
    if (action.status !== "done") notes.push("Not marked done, so any change here is not credited to this action.");
    if (watched > 0) notes.push(`Measured on the ${watched} question(s) this action targets.`);

    if (comparable) return { ...base, note: [comparable, ...notes].join(" ") };
    if (before.value === null || after.value === null) {
        return { ...base, note: ["This metric was not measured in both audits.", ...notes].join(" ") };
    }

    const change = after.value - before.value;
    const improved = before.better === "higher" ? change > EPSILON : change < -EPSILON;
    const worse = before.better === "higher" ? change < -EPSILON : change > EPSILON;
    // Count from when the work was done when we know it, otherwise from the baseline audit.
    const since = history.completedAt ?? input.baseline.run_timestamp;
    const days = daysBetween(since, input.followup.run_timestamp);
    const waitDays = input.config.progress.min_days_for_training_effect;

    let outcome: ProgressOutcome;
    if (improved) outcome = "improved";
    else if (action.time_to_effect === "training_months" && days < waitDays) {
        outcome = "too_early";
        const from = history.completedAt ? "it was marked done" : "the baseline audit";
        notes.unshift(`The measured model answers from training data, so changes usually take about ${waitDays} days to show; ${Math.max(days, 0)} days passed between ${from} and the follow-up.`);
    } else outcome = worse ? "worse" : "unchanged";
    if (history.completedAt && days < 0) notes.push("It was marked done after the follow-up audit ran, so that audit cannot reflect it.");

    return { ...base, outcome, note: notes.join(" ") };
}

const pct = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);

function summarize(actions: ProgressAction[], o: { composite: [number | null, number | null]; comparableReason: string | null; modelChanged: boolean }): string {
    const done = actions.filter((a) => a.status === "done");
    const count = (outcome: ProgressOutcome) => done.filter((a) => a.outcome === outcome).length;
    const parts: string[] = [];
    if (o.comparableReason) parts.push(`The two audits are not comparable (${o.comparableReason.replace(/\.$/, "")}), so no action was judged.`);
    else {
        parts.push(done.length === 0
            ? "No action is marked done yet."
            : `${done.length} action${done.length === 1 ? "" : "s"} marked done: ${count("improved")} improved, ${count("unchanged")} unchanged, ${count("worse")} worse, ${count("too_early")} too early to judge, ${count("not_evaluable")} not evaluable.`);
    }
    parts.push(`Composite visibility went from ${pct(o.composite[0])} to ${pct(o.composite[1])}.`);
    if (o.modelChanged) parts.push("The model version changed between the audits, so some of the movement may come from the model rather than from your work.");
    return parts.join(" ");
}

/** Why the two runs cannot be compared action by action, or null when they can. */
function incomparability(baseline: StoredRun, followup: StoredRun): string | null {
    if (baseline.scoring_version !== followup.scoring_version) return `the audits used scoring versions ${baseline.scoring_version} and ${followup.scoring_version}.`;
    if (baseline.inputs_hash !== followup.inputs_hash) return "the startup profile changed between the audits, so they asked different questions.";
    return null;
}

export function compareProgress(input: ProgressInput): ProgressReport {
    const { plan, baseline, followup } = input;
    const limitations: string[] = [];

    const versions = { baseline: modelVersions(input.raw.baseline ?? []), followup: modelVersions(input.raw.followup ?? []) };
    for (const [side, rows, run] of [["baseline", input.raw.baseline, baseline], ["follow-up", input.raw.followup, followup]] as const) {
        if (!rows) limitations.push(`Raw responses were not stored for the ${side} run ${run.run_id}, so a model update between the audits cannot be ruled out.`);
    }
    const modelChanged = Object.keys(versions.baseline).some((model) => model in versions.followup && versions.followup[model] !== versions.baseline[model]);

    const reason = incomparability(baseline, followup);
    const reasonText = reason ? `Not comparable: ${reason}` : null;
    const { deltas, limitations: deltaLimits } = computeDeltas(followup.output, { run_id: baseline.run_id, output: baseline.output }, input.config.progress.swing_threshold);
    limitations.push(...deltaLimits);

    const actions = plan.actions.map((action) => judge(action, input, reasonText));
    return {
        plan_id: plan.plan_id,
        baseline_run_id: baseline.run_id,
        followup_run_id: followup.run_id,
        generated_at: input.generatedAt,
        days_between: daysBetween(baseline.run_timestamp, followup.run_timestamp),
        comparable: reason === null,
        model_versions: versions,
        model_changed: modelChanged,
        metric_deltas: deltas,
        actions,
        summary: summarize(actions, {
            composite: [baseline.output.findings.metrics.composite_visibility_score, followup.output.findings.metrics.composite_visibility_score],
            comparableReason: reason,
            modelChanged,
        }),
        attribution_note: ATTRIBUTION_NOTE,
        limitations,
    };
}
