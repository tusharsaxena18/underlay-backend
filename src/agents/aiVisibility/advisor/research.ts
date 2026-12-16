// Loads everything the research export needs from the stores. Read-only: it never changes a plan, run or report.
import { deriveStartupId } from "../../../services/persistence/visibilityStore";
import type { ResearchExport } from "../../../types/aiVisibilityAdvisor";
import type { TrackingDeps } from "./planTracking";
import { buildResearchExport, type ResearchPlanData } from "./tools/researchExport";

export interface ResearchExportOptions {
    /** Only this startup's plans. */
    startupId?: string;
    /** Default true: pseudonymous startups and no published URLs. */
    anonymize?: boolean;
}

export async function exportResearchData(options: ResearchExportOptions, deps: TrackingDeps): Promise<ResearchExport> {
    const plans = (await deps.advisorStore.listPlans()).filter((p) => p.status !== "failed");
    const runTimestamps: Record<string, string> = {};
    const rememberTimestamp = async (runId: string): Promise<void> => {
        if (runId in runTimestamps) return;
        const run = await deps.visibilityStore.getRun(runId);
        if (run) runTimestamps[runId] = run.run_timestamp;
    };

    const data: ResearchPlanData[] = [];
    for (const plan of plans) {
        // A baseline run that is no longer stored still leaves the plan's startup name to group by.
        const baseline = await deps.visibilityStore.getRun(plan.run_id);
        if (baseline) runTimestamps[plan.run_id] = baseline.run_timestamp;
        const startupId = baseline?.startup_id ?? deriveStartupId(plan.startup_name);
        if (options.startupId !== undefined && startupId !== options.startupId) continue;

        const [events, reports] = await Promise.all([deps.advisorStore.getActionEvents(plan.plan_id), deps.advisorStore.listProgressReports(plan.plan_id)]);
        for (const report of reports) await rememberTimestamp(report.followup_run_id);
        data.push({ plan, startupId, events, reports, runTimestamps });
    }

    return buildResearchExport({
        plans: data,
        anonymize: options.anonymize ?? true,
        groundedModels: deps.config.grounded_models,
        generatedAt: deps.now().toISOString(),
    });
}
