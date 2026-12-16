// A baseline audit with three fixable problems and a plan built from it, shared by the progress, tracking and route tests.
import { runVisibilityAdvisor } from "../../../agents/aiVisibility/advisor/advisorAgent";
import { InMemoryAdvisorStore } from "../../../services/persistence/advisorStore";
import { InMemoryVisibilityStore, type StoredRun } from "../../../services/persistence/visibilityStore";
import type { ParsedResponse, RawResponse } from "../../../types/aiVisibility";
import type { AdvisorPlan } from "../../../types/aiVisibilityAdvisor";
import type { AIVisibilityOutput } from "../../../types/schema";
import { parsed, raw } from "../helpers";
import { auditOutput, storedRun } from "./fixtures";

export const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
export const PLAN_ID = "plan_progress";
export const PLAN_TIME = "2026-12-02T00:00:00.000Z";

type Findings = AIVisibilityOutput["findings"];
const WRONG_PRICE: Findings["accuracy_diff"][number] = { model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "Subscription, $19 per month", query_id: "dir_01", response_id: "r_dir", method: "structured" };
const PRICE_CONFLICT: Findings["consistency_issues"][number] = { surface: "g2", field: "pricing_model", value: "Free", conflicts_with: "website", conflicting_value: "$19/mo" };

/** The same audit output, re-keyed as another run (run id, timestamps, trace id). */
export function asRun(output: AIVisibilityOutput, runId: string, timestamp: string): AIVisibilityOutput {
    return { ...output, run_id: runId, run_timestamp: timestamp, generated_at: timestamp, raw_trace_id: runId };
}

/** Wrong price, a price conflict between surfaces, QuickBooks winning a discovery answer, and few discovery mentions. */
export function baselineOutput(): AIVisibilityOutput {
    return auditOutput({
        discovery_mention_rate: 0.1,
        accuracy_score: 0.4,
        findings: {
            accuracy_diff: [WRONG_PRICE],
            consistency_issues: [PRICE_CONFLICT],
            competitive_gap: [{ competitor: "QuickBooks", their_mention_rate: 0.9, our_mention_rate: 0.1, queries_they_win: ["cat_01"] }],
        },
    });
}

export type FollowupChanges = {
    pricingVerdict?: "correct" | "incorrect";
    consistencyIssues?: Findings["consistency_issues"];
    quickbooksWins?: string[] | null;
    discovery?: number;
};

/** A follow-up run; by default the price is fixed, the conflict remains and QuickBooks no longer wins any answer. */
export function followupOutput(runId: string, timestamp: string, c: FollowupChanges = {}): AIVisibilityOutput {
    const verdict = c.pricingVerdict ?? "correct";
    const wins = c.quickbooksWins === undefined ? [] : c.quickbooksWins;
    return asRun(auditOutput({
        discovery_mention_rate: c.discovery ?? 0.3,
        accuracy_score: verdict === "correct" ? 0.9 : 0.4,
        findings: {
            accuracy_diff: [{ ...WRONG_PRICE, verdict, claimed: verdict === "correct" ? "$19 per month" : "free" }],
            consistency_issues: c.consistencyIssues ?? [PRICE_CONFLICT],
            competitive_gap: wins === null ? [] : [{ competitor: "QuickBooks", their_mention_rate: 0.5, our_mention_rate: 0.3, queries_they_win: wins }],
        },
    }), runId, timestamp);
}

/** The startup's parsed answers: mentioned in the listed discovery questions only (direct question always mentioned). */
export function parsedFor(mentionedIn: string[]): ParsedResponse[] {
    const rows: ParsedResponse[] = ["cat_01", "cat_02", "prob_01"].map((id) => parsed({
        response_id: `r_${id}`, query_id: id, query_type: id.startsWith("cat") ? "category" : "problem", mentioned: mentionedIn.includes(id),
    }));
    rows.push(parsed({ response_id: "r_dir", query_id: "dir_01", query_type: "direct", mentioned: true }));
    // A competitor's row for the same question must never count as the startup's mention.
    rows.push(parsed({ response_id: "r_cat_02", query_id: "cat_02", subject: "QuickBooks", mentioned: true }));
    return rows;
}

export const rawFor = (runId: string, version: string): RawResponse[] => [raw({ response_id: `${runId}_r1`, run_id: runId, model_version: version })];

export function followupRun(output: AIVisibilityOutput, overrides: Partial<StoredRun> = {}): StoredRun {
    return { ...storedRun(output), ...overrides };
}

/** Stores with the baseline run (and its parsed answers and raw responses) and a plan built from it. */
export async function plannedStores() {
    const visibilityStore = new InMemoryVisibilityStore();
    await visibilityStore.saveRun(storedRun(baselineOutput()));
    await visibilityStore.saveParsedResults("run_1", parsedFor([]));
    await visibilityStore.saveRawResponses("run_1", rawFor("run_1", "gemini-2.5-flash-lite-001"));
    const advisorStore = new InMemoryAdvisorStore();
    const plan: AdvisorPlan = await runVisibilityAdvisor({ run_id: "run_1" }, {
        visibilityStore, advisorStore, logger: quiet, draft: null, planId: PLAN_ID, now: () => new Date(PLAN_TIME),
    });
    return { visibilityStore, advisorStore, plan };
}

export const actionFor = (plan: AdvisorPlan, metric: string) => {
    const action = plan.actions.find((a) => a.verification.metric === metric);
    if (!action) throw new Error(`fixture plan has no action verified by ${metric}: ${plan.actions.map((a) => a.verification.metric).join(", ")}`);
    return action;
};
