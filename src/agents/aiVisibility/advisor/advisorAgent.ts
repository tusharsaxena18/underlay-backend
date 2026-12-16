// Public entry point of the AI Visibility Advisor: builds a founder-facing action plan from a stored audit run.
// It reads the audit and never changes it, so the investor-facing audit output stays neutral.
import { randomBytes } from "crypto";
import type { AdvisorPlan } from "../../../types/aiVisibilityAdvisor";
import { errorMessage } from "../graph/context";
import { createAdvisorGraph } from "./graph/advisorGraph";
import { createAdvisorDeps, type AdvisorOptions } from "./graph/deps";
import { failedPlan } from "./tools/buildPlan";

export type { AdvisorOptions } from "./graph/deps";
export { createAdvisorGraph } from "./graph/advisorGraph";
export { AdvisorRequestError, createProgressReport, updateActionStatus, type TrackingDeps } from "./planTracking";

export function makePlanId(now: Date = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    return `plan_${stamp}_${randomBytes(3).toString("hex")}`;
}

const runIdOf = (rawInput: unknown): string =>
    typeof rawInput === "object" && rawInput !== null && "run_id" in rawInput ? String((rawInput as { run_id?: unknown }).run_id ?? "") : "";

/** Always resolves to a schema-valid plan, including when the graph itself throws. */
export async function runVisibilityAdvisor(rawInput: unknown, options: AdvisorOptions = {}): Promise<AdvisorPlan> {
    const deps = createAdvisorDeps(options);
    const planId = options.planId ?? makePlanId(deps.now());
    const generatedAt = deps.now().toISOString();

    try {
        const state = await createAdvisorGraph(deps).invoke({ rawInput, planId, generatedAt });
        if (!state.plan) throw new Error("the advisor graph finished without producing a plan");
        return state.plan;
    } catch (error) {
        deps.logger.error("advisor crashed", { plan_id: planId, error: errorMessage(error) });
        return failedPlan({ planId, generatedAt, reason: `the advisor stopped unexpectedly (${errorMessage(error)})`, runId: runIdOf(rawInput), output: null, limitations: [] });
    }
}
