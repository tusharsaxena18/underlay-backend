// Flattens plans, action events and progress reports into rows for analysis (docs/Ai visibility advisor.md §11).
// Pure: the caller loads the data. Anonymous unless asked otherwise, because the rows describe real founders' work.
import {
    ACTION_CATEGORIES,
    type ActionCategory,
    type ActionEvent,
    type AdvisorAction,
    type AdvisorPlan,
    type ProgressReport,
    type ResearchExport,
    type ResearchRow,
    type ResearchSummaryRow,
} from "../../../../types/aiVisibilityAdvisor";
import { actionHistory, daysBetween } from "./progress";

/** Bumped when a column changes meaning, so analyses can tell exports apart. */
export const RESEARCH_EXPORT_VERSION = "r1";

export interface ResearchPlanData {
    plan: AdvisorPlan;
    startupId: string;
    events: ActionEvent[];
    reports: ProgressReport[];
    /** Run id to its run timestamp, for the days between completing an action and the follow-up. */
    runTimestamps: Record<string, string>;
}

export interface ResearchExportInput {
    plans: ResearchPlanData[];
    anonymize: boolean;
    /** Provider ids that answer with live search (advisor config `grounded_models`). */
    groundedModels: string[];
    generatedAt: string;
}

const NOTES = [
    "Founders choose which actions to do, so they self-select: compare outcomes as associations, not causal effects.",
    "Only the models listed in models_measured were queried; results say nothing about other assistants.",
    "Outcome counts in the summary cover done actions with a comparable follow-up; pairs where the model version changed are set aside (excluded_model_changed) because the model update alone can move every number.",
    "improvement is after - before, signed so that positive is better; metrics differ in scale (rates vs counts), so compare improvements within one verification_metric only.",
];

function rowsOf(data: ResearchPlanData, startup: string, o: ResearchExportInput): ResearchRow[] {
    const { plan } = data;
    const grounded = plan.baseline.models_measured.some((m) => o.groundedModels.includes(m));
    const base = (action: AdvisorAction, rank: number) => ({
        startup,
        plan_id: plan.plan_id,
        plan_generated_at: plan.generated_at,
        baseline_run_id: plan.run_id,
        action_id: action.action_id,
        category: action.category,
        priority_rank: rank,
        effort: action.effort,
        expected_impact: action.expected_impact,
        time_to_effect: action.time_to_effect,
        measured: action.measured,
        grounded_measured: grounded,
        models_measured: plan.baseline.models_measured.join(";"),
    });
    const url = (value: string | undefined): string | null => (o.anonymize ? null : value ?? null);

    const rows: ResearchRow[] = [];
    plan.actions.forEach((action, index) => {
        if (data.reports.length === 0) {
            const history = actionHistory(action, data.events);
            rows.push({
                ...base(action, index + 1),
                followup_run_id: null,
                days_between: null,
                status: action.status,
                completed_at: history.completedAt ?? null,
                days_since_done: null,
                published: history.publishedUrl !== undefined,
                published_url: url(history.publishedUrl),
                verification_metric: action.verification.metric,
                direction: null,
                before: null,
                after: null,
                improvement: null,
                outcome: null,
                comparable: null,
                model_changed: null,
            });
            return;
        }
        for (const report of data.reports) {
            // The report's snapshot, not today's plan: status and outcome must describe the same moment.
            const entry = report.actions.find((a) => a.action_id === action.action_id);
            const followupAt = data.runTimestamps[report.followup_run_id];
            const completedAt = entry?.completed_at ?? null;
            const change = entry && entry.before !== null && entry.after !== null
                ? Number(((entry.after - entry.before) * (entry.direction === "lower_is_better" ? -1 : 1)).toFixed(6))
                : null;
            rows.push({
                ...base(action, index + 1),
                followup_run_id: report.followup_run_id,
                days_between: report.days_between,
                status: entry?.status ?? action.status,
                completed_at: completedAt,
                days_since_done: completedAt && followupAt ? daysBetween(completedAt, followupAt) : null,
                published: entry?.published_url !== undefined,
                published_url: url(entry?.published_url),
                verification_metric: action.verification.metric,
                direction: entry?.direction ?? null,
                before: entry?.before ?? null,
                after: entry?.after ?? null,
                improvement: change,
                outcome: entry?.outcome ?? null,
                comparable: report.comparable,
                model_changed: report.model_changed,
            });
        }
    });
    return rows;
}

function summarize(rows: ResearchRow[]): ResearchSummaryRow[] {
    const out: ResearchSummaryRow[] = [];
    for (const category of ACTION_CATEGORIES) {
        for (const grounded of [false, true]) {
            const group = rows.filter((r) => r.category === category && r.grounded_measured === grounded);
            if (group.length === 0) continue;
            const done = group.filter((r) => r.status === "done");
            const counted = done.filter((r) => r.followup_run_id !== null && r.comparable === true && r.model_changed === false);
            const count = (outcome: ResearchRow["outcome"]) => counted.filter((r) => r.outcome === outcome).length;
            const [improved, unchanged, worse] = [count("improved"), count("unchanged"), count("worse")];
            const judged = improved + unchanged + worse;
            out.push({
                category: category as ActionCategory,
                grounded_measured: grounded,
                actions: group.length,
                done: done.length,
                done_with_followup: counted.length,
                improved,
                unchanged,
                worse,
                too_early: count("too_early"),
                not_evaluable: count("not_evaluable"),
                improved_share: judged === 0 ? null : Number((improved / judged).toFixed(4)),
                excluded_model_changed: done.filter((r) => r.model_changed === true).length,
            });
        }
    }
    return out;
}

export function buildResearchExport(o: ResearchExportInput): ResearchExport {
    // Pseudonyms follow sorted startup ids, so the same data always gets the same labels.
    const ids = [...new Set(o.plans.map((p) => p.startupId))].sort();
    const label = new Map(ids.map((id, i) => [id, o.anonymize ? `S${String(i + 1).padStart(3, "0")}` : id]));

    const rows = o.plans
        .flatMap((data) => rowsOf(data, label.get(data.startupId) ?? data.startupId, o))
        .sort((a, b) => a.startup.localeCompare(b.startup)
            || a.plan_generated_at.localeCompare(b.plan_generated_at)
            || a.plan_id.localeCompare(b.plan_id)
            || a.priority_rank - b.priority_rank
            || (a.followup_run_id ?? "").localeCompare(b.followup_run_id ?? ""));

    const notes = [...NOTES];
    const changed = rows.filter((r) => r.model_changed === true).length;
    if (changed > 0) notes.push(`The model version changed between baseline and follow-up for ${changed} row(s); see model_changed.`);

    return {
        export_version: RESEARCH_EXPORT_VERSION,
        generated_at: o.generatedAt,
        anonymized: o.anonymize,
        startups: ids.length,
        plans: o.plans.length,
        rows,
        summary: summarize(rows),
        notes,
    };
}

// ==================== CSV ====================

// Same order as rows are built in: plan and action context first, then the follow-up and its measurements.
const COLUMNS: (keyof ResearchRow)[] = [
    "startup", "plan_id", "plan_generated_at", "baseline_run_id", "action_id", "category", "priority_rank", "effort",
    "expected_impact", "time_to_effect", "measured", "grounded_measured", "models_measured", "followup_run_id", "days_between",
    "status", "completed_at", "days_since_done", "published", "published_url", "verification_metric", "direction", "before",
    "after", "improvement", "outcome", "comparable", "model_changed",
];

function cell(value: ResearchRow[keyof ResearchRow]): string {
    if (value === null) return "";
    if (typeof value !== "string") return String(value);
    // A text cell starting like a formula would run as one when opened in a spreadsheet.
    const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\r\n']/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** RFC 4180 CSV (CRLF line ends), header first. */
export function toCsv(rows: ResearchRow[]): string {
    const lines = [COLUMNS.join(","), ...rows.map((row) => COLUMNS.map((column) => cell(row[column])).join(","))];
    return `${lines.join("\r\n")}\r\n`;
}
