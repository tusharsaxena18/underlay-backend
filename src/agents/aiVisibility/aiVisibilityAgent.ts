// src\agents\aiVisibility\aiVisibilityAgent.ts
// Public entry points of the AI Visibility agent. The audit is a deterministic LangGraph (see graph/auditGraph.ts);
// this module only builds its dependencies, runs it, and guarantees a schema-valid output even if the graph throws.
// It imports nothing from the orchestrator, so the orchestrator, a cron job or a scheduler can all call it.
import { randomBytes } from "crypto";
import type { AIVisibilityOutput } from "../../types/schema";
import { createAuditGraph } from "./graph/auditGraph";
import { createAuditDeps, type AuditOptions } from "./graph/deps";
import { failedReport } from "./tools/assembleReport";

export type { AuditOptions } from "./graph/deps";
export { createAuditGraph } from "./graph/auditGraph";
export { createAuditDeps } from "./graph/deps";

export function makeRunId(now: Date = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    return `run_${stamp}_${randomBytes(3).toString("hex")}`;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function startupNameOf(rawInput: unknown): string {
    return typeof rawInput === "object" && rawInput !== null && "startup_name" in rawInput
        ? String((rawInput as { startup_name?: unknown }).startup_name ?? "")
        : "";
}

/**
 * Runs one full audit. Every run is the same full audit: there are no tiers. Always resolves to a schema-valid output.
 * With a checkpointer configured, a run that crashes mid-graph can be continued with `resumeVisibilityAudit(runId)`.
 */
export async function runVisibilityAudit(rawInput: unknown, options: AuditOptions = {}): Promise<AIVisibilityOutput> {
    const deps = createAuditDeps(options);
    const runId = options.runId ?? makeRunId(deps.now());
    const startedAt = deps.now().toISOString();

    try {
        const state = await createAuditGraph(deps).invoke({ rawInput, runId, startedAt }, { configurable: { thread_id: runId } });
        if (!state.output) throw new Error("the audit graph finished without producing an output");
        return state.output;
    } catch (error) {
        deps.logger.error("audit crashed", { run_id: runId, error: errorMessage(error) });
        const resumable = deps.checkpointer ? [`The run stopped before finishing and can be continued with resumeVisibilityAudit("${runId}").`] : [];
        return failedReport({ runId, runTimestamp: startedAt, startupName: startupNameOf(rawInput), reason: `the audit stopped unexpectedly (${errorMessage(error)})`, config: deps.config, limitations: resumable });
    }
}

/** Continues a crashed run from its last checkpoint; model calls that already finished are not repeated. */
export async function resumeVisibilityAudit(runId: string, options: AuditOptions = {}): Promise<AIVisibilityOutput> {
    const deps = createAuditDeps({ ...options, runId });
    if (!deps.checkpointer) throw new Error("resumeVisibilityAudit needs a checkpointer");

    try {
        const state = await createAuditGraph(deps).invoke(null, { configurable: { thread_id: runId } });
        if (!state.output) throw new Error("the resumed audit finished without producing an output");
        return state.output;
    } catch (error) {
        deps.logger.error("resumed audit crashed", { run_id: runId, error: errorMessage(error) });
        return failedReport({
            runId, runTimestamp: deps.now().toISOString(), startupName: "", config: deps.config,
            reason: `the resumed audit stopped unexpectedly (${errorMessage(error)})`,
            limitations: [`The run can be continued again with resumeVisibilityAudit("${runId}").`],
        });
    }
}

/** Name kept from the previous implementation so existing callers keep working. */
export const runAIVisibilityAgent = runVisibilityAudit;
