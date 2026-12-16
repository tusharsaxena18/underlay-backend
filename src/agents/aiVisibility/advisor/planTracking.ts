// What happens after a plan is delivered: founders mark actions done (stored as events), and a follow-up audit is
// compared with the plan's baseline. Both take raw request bodies and validate them here, so every caller (HTTP, CLI,
// orchestrator) gets the same checks and the same typed errors.
import { randomBytes } from "crypto";
import type { z } from "zod";
import {
    ActionStatusUpdateSchema,
    ProgressRequestSchema,
    type ActionEvent,
    type AdvisorErrorCode,
    type AdvisorPlan,
    type ProgressReport,
} from "../../../types/aiVisibilityAdvisor";
import type { AdvisorDeps } from "./graph/deps";
import { compareProgress } from "./tools/progress";

export type TrackingDeps = Pick<AdvisorDeps, "advisorStore" | "visibilityStore" | "config" | "now">;

/** A request the caller can fix (bad input, unknown id, runs that cannot be compared), as opposed to a server fault. */
export class AdvisorRequestError extends Error {
    constructor(readonly code: AdvisorErrorCode, message: string, readonly issues: string[] = []) {
        super(message);
        this.name = "AdvisorRequestError";
    }
}

function parseOrThrow<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
    const result = schema.safeParse(body);
    if (result.success) return result.data;
    const issues = result.error.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message));
    throw new AdvisorRequestError("invalid_input", `Invalid ${what}.`, issues);
}

async function loadPlan(planId: string, deps: TrackingDeps): Promise<AdvisorPlan> {
    const plan = await deps.advisorStore.getPlan(planId);
    if (!plan) throw new AdvisorRequestError("not_found", `No advisor plan ${planId}.`);
    return plan;
}

/**
 * Sets an action's status on the stored plan and records the change as an event. The update is read-modify-write on
 * the whole plan, so two simultaneous updates to one plan can lose one status (the events keep both).
 */
export async function updateActionStatus(planId: string, actionId: string, body: unknown, deps: TrackingDeps): Promise<AdvisorPlan> {
    const update = parseOrThrow(ActionStatusUpdateSchema, body, "status update");
    const plan = await loadPlan(planId, deps);
    const action = plan.actions.find((a) => a.action_id === actionId);
    if (!action) throw new AdvisorRequestError("not_found", `Plan ${planId} has no action ${actionId}.`);

    const ts = deps.now().toISOString();
    const event: ActionEvent = {
        event_id: `ev_${ts.replace(/[-:.]/g, "")}_${randomBytes(4).toString("hex")}`,
        plan_id: planId,
        action_id: actionId,
        ts,
        from_status: action.status,
        to_status: update.status,
        ...(update.note ? { note: update.note } : {}),
        ...(update.published_url ? { published_url: update.published_url } : {}),
    };
    const updated: AdvisorPlan = { ...plan, actions: plan.actions.map((a) => (a.action_id === actionId ? { ...a, status: update.status } : a)) };
    // Event first: if the plan write then fails, the history still shows the intent and a retry is harmless.
    await deps.advisorStore.saveActionEvent(event);
    await deps.advisorStore.savePlan(updated);
    return updated;
}

/** Builds, stores and returns the progress report of a plan against a later audit of the same startup. */
export async function createProgressReport(planId: string, body: unknown, deps: TrackingDeps): Promise<ProgressReport> {
    const { followup_run_id: followupId } = parseOrThrow(ProgressRequestSchema, body, "progress request");
    const plan = await loadPlan(planId, deps);
    if (plan.status === "failed") throw new AdvisorRequestError("conflict", `Plan ${planId} failed, so it has no baseline to compare against.`);
    if (followupId === plan.run_id) throw new AdvisorRequestError("invalid_input", `Run ${followupId} is this plan's baseline; pass a later audit as the follow-up.`);

    const [baseline, followup] = await Promise.all([deps.visibilityStore.getRun(plan.run_id), deps.visibilityStore.getRun(followupId)]);
    if (!baseline) throw new AdvisorRequestError("not_found", `The plan's baseline run ${plan.run_id} is no longer stored.`);
    if (!followup) throw new AdvisorRequestError("not_found", `No audit run ${followupId}.`);
    if (followup.startup_id !== baseline.startup_id) throw new AdvisorRequestError("conflict", `Run ${followupId} audited a different startup (${followup.startup_name}).`);
    if (Date.parse(followup.run_timestamp) <= Date.parse(baseline.run_timestamp)) {
        throw new AdvisorRequestError("conflict", `Run ${followupId} did not run after the baseline run ${baseline.run_id}.`);
    }
    if (followup.status === "failed") throw new AdvisorRequestError("conflict", `Run ${followupId} failed, so it has nothing to compare.`);

    const store = deps.visibilityStore;
    const [parsedBefore, parsedAfter, rawBefore, rawAfter, events] = await Promise.all([
        store.getParsedResults(baseline.run_id),
        store.getParsedResults(followup.run_id),
        store.getRawResponses(baseline.run_id),
        store.getRawResponses(followup.run_id),
        deps.advisorStore.getActionEvents(planId),
    ]);
    const report = compareProgress({
        plan,
        baseline,
        followup,
        parsed: { baseline: parsedBefore, followup: parsedAfter },
        raw: { baseline: rawBefore, followup: rawAfter },
        events,
        config: deps.config,
        generatedAt: deps.now().toISOString(),
    });
    await deps.advisorStore.saveProgressReport(report);
    return report;
}
