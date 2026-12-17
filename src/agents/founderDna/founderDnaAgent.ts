// src\agents\founderDna\founderDnaAgent.ts
// Founder DNA agent: checks what a startup says about its founders against public records, behind an identity
// gate. Plan and architecture: docs/founderDNA.md.
import { randomUUID } from "crypto";
import type { FounderDnaOutput } from "../../types/founderDna";
import { createFounderDnaDeps, type FounderDnaDeps, type FounderDnaOptions } from "./graph/deps";
import { createTeamGraph, failedOutput } from "./graph/teamGraph";

export type { FounderDnaOptions };

export function makeFounderRunId(now: Date = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    return `fd_${stamp}_${randomUUID().slice(0, 6)}`;
}

export const createFounderDnaGraph = (deps: FounderDnaDeps) => createTeamGraph(deps);

/** Entry point for the orchestrator. Always resolves to a schema-valid output, status "failed" included. */
export async function runFounderDnaAgent(rawInput: unknown, options: FounderDnaOptions = {}): Promise<FounderDnaOutput> {
    const now = options.now ?? (() => new Date());
    const runId = makeFounderRunId(now());
    try {
        const deps = createFounderDnaDeps(options);
        const result = await createTeamGraph(deps).invoke({ rawInput, runId });
        if (!result.output) throw new Error("graph finished without an output");
        return result.output;
    } catch (err) {
        console.error("[FounderDnaAgent] Unexpected failure:", err);
        return failedOutput(runId, err instanceof Error ? err.message : String(err), now());
    }
}
