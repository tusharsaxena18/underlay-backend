// Assembles the final AdvisorPlan from the graph's results, and the failed plan used when there is nothing to advise on.
// Every plan leaves here validated against AdvisorPlanSchema.
import { KNOWN_MODELS } from "../../../../types/aiVisibility";
import {
    ADVISOR_VERSION,
    AdvisorPlanSchema,
    type AdvisorAction,
    type AdvisorPlan,
    type Diagnosis,
} from "../../../../types/aiVisibilityAdvisor";
import type { AIVisibilityOutput } from "../../../../types/schema";
import type { AdvisorConfig } from "../config";

const pct = (value: number): string => `${Math.round(value * 100)}%`;

function baselineOf(output: AIVisibilityOutput | null): AdvisorPlan["baseline"] {
    if (!output) {
        return {
            composite_visibility_score: null, mention_rate_by_query_type: {}, accuracy_score: null, sentiment_score: null,
            competitive_fairness_score: null, audit_confidence: 0, models_measured: [],
        };
    }
    const m = output.findings.metrics;
    return {
        composite_visibility_score: m.composite_visibility_score,
        mention_rate_by_query_type: m.mention_rate_by_query_type,
        accuracy_score: m.accuracy_score,
        sentiment_score: m.sentiment_score,
        competitive_fairness_score: m.competitive_fairness_score,
        audit_confidence: output.confidence,
        models_measured: output.run_stats.models_queried,
    };
}

function notMeasured(output: AIVisibilityOutput | null): AdvisorPlan["not_measured"] {
    const queried = new Set(output?.run_stats.models_queried ?? []);
    return KNOWN_MODELS.filter((model) => !queried.has(model)).map((model) => ({
        model,
        note: "Not queried in this audit, so this plan cannot say how it describes you; general advice may still apply.",
    }));
}

function nextCheck(output: AIVisibilityOutput, config: AdvisorConfig): AdvisorPlan["next_check"] {
    const grounded = output.run_stats.models_queried.some((m) => config.grounded_models.includes(m));
    return grounded
        ? { after_days: config.recheck_days.grounded, reason: "The measured model searches the web when it answers, so published changes can show up within weeks." }
        : {
            after_days: config.recheck_days.training,
            reason: "The measured model answers from its training data, so most web changes show up only after it is retrained; checking sooner mostly measures noise.",
        };
}

function headline(output: AIVisibilityOutput, diagnoses: Diagnosis[]): string {
    const rate = output.scoring_details.component_scores.mention_rate;
    const models = output.run_stats.models_queried.join(", ") || "no model";
    const reach = rate === null || rate === undefined
        ? `Discovery mentions for ${output.startup_name} could not be evaluated.`
        : `${output.startup_name} was mentioned in ${pct(rate)} of category and problem answers from ${models}.`;
    // Info diagnoses are notes to verify (e.g. a likely paraphrase), never top issues.
    const notes = diagnoses.filter((d) => d.severity === "info").length;
    const issues = diagnoses.filter((d) => d.severity !== "info");
    if (issues.length === 0) {
        return `No issues above the advisor's thresholds were found. ${reach}${notes > 0 ? ` ${notes} finding(s) to verify are listed below.` : ""}`;
    }
    // The reach sentence already states the discovery rate, so discovery diagnoses are not repeated as top issues.
    const recognized = issues.some((d) => d.type === "recognized_not_recommended")
        ? " It is described correctly when asked by name, so the gap is being recommended, not being known."
        : "";
    const others = issues.filter((d) => d.type !== "invisible_in_discovery" && d.type !== "recognized_not_recommended").slice(0, 2);
    return `${reach}${recognized}${others.length > 0 ? ` Top issues: ${others.map((d) => d.summary).join(" ")}` : ""}`;
}

export interface AssembleInput {
    planId: string;
    generatedAt: string;
    output: AIVisibilityOutput;
    diagnoses: Diagnosis[];
    actions: AdvisorAction[];
    schedule: AdvisorPlan["schedule"];
    limitations: string[];
    hadErrors: boolean;
    config: AdvisorConfig;
}

export function assemblePlan(i: AssembleInput): AdvisorPlan {
    const limitations = [...i.limitations];
    if (i.output.status === "partial") limitations.push("The audit this plan is built from was partial, so some problems may be missing.");
    return AdvisorPlanSchema.parse({
        agent_name: "ai_visibility_advisor",
        advisor_version: ADVISOR_VERSION,
        plan_id: i.planId,
        run_id: i.output.run_id,
        startup_name: i.output.startup_name,
        generated_at: i.generatedAt,
        status: i.hadErrors ? "partial" : "success",
        baseline: baselineOf(i.output),
        headline: headline(i.output, i.diagnoses),
        diagnoses: i.diagnoses,
        actions: i.actions,
        schedule: i.schedule,
        not_measured: notMeasured(i.output),
        next_check: nextCheck(i.output, i.config),
        limitations,
        raw_trace_id: i.planId,
    });
}

const RERUN_ACTION: AdvisorAction = {
    action_id: "a_rerun_audit",
    title: "Re-run the AI visibility audit",
    category: "improve_measurement",
    diagnosis_ids: [],
    surface: null,
    steps: [
        "Re-run the audit; the last run failed, so there is nothing reliable to act on yet.",
        "If it fails again, check the AI provider keys and quota before retrying.",
    ],
    effort: "S",
    expected_impact: "medium",
    impact_basis: "No plan can be built without a completed audit.",
    time_to_effect: "measurement_only",
    priority_score: 0,
    models: [],
    measured: true,
    verification: { metric: "status", query_ids: [], how_to_check: "The next audit finishes with status success or partial." },
    status: "todo",
};

export interface FailedInput {
    planId: string;
    generatedAt: string;
    reason: string;
    runId: string;
    /** The audit output, when the run was found but had failed. */
    output: AIVisibilityOutput | null;
    limitations: string[];
}

export function failedPlan(i: FailedInput): AdvisorPlan {
    const auditFailed = i.output?.status === "failed";
    return AdvisorPlanSchema.parse({
        agent_name: "ai_visibility_advisor",
        advisor_version: ADVISOR_VERSION,
        plan_id: i.planId,
        run_id: i.runId,
        startup_name: i.output?.startup_name ?? "",
        generated_at: i.generatedAt,
        status: "failed",
        baseline: baselineOf(i.output),
        headline: `No advisor plan could be built: ${i.reason}.`,
        diagnoses: [],
        actions: auditFailed ? [RERUN_ACTION] : [],
        schedule: { this_week: auditFailed ? [RERUN_ACTION.action_id] : [], later: [] },
        not_measured: notMeasured(i.output),
        next_check: { after_days: 0, reason: auditFailed ? "Re-run the audit before anything else." : "Fix the problem above and request a new plan." },
        limitations: [...i.limitations, i.reason],
        raw_trace_id: i.planId,
    });
}
