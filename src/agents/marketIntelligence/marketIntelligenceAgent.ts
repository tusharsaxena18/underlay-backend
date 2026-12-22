// src\agents\marketIntelligence\marketIntelligenceAgent.ts
// Market Intelligence agent: an outside view of the startup's market (size, competitors, timing) that referees its
// own sources. Plan and architecture: docs/market.md.
import { randomUUID } from "crypto";
import type { MarketIntelligenceOutput } from "../../types/marketIntelligence";
import { createMarketIntelDeps, type MarketIntelDeps, type MarketIntelOptions } from "./graph/deps";
import { createMarketGraph, failedOutput } from "./graph/marketGraph";

export type { MarketIntelOptions };

export function makeMarketRunId(now: Date = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    return `mi_${stamp}_${randomUUID().slice(0, 6)}`;
}

export const createMarketIntelGraph = (deps: MarketIntelDeps) => createMarketGraph(deps);

/** Entry point for the orchestrator. Always resolves to a schema-valid output, status "failed" included. */
export async function runMarketIntelligenceAgent(rawInput: unknown, options: MarketIntelOptions = {}): Promise<MarketIntelligenceOutput> {
    const now = options.now ?? (() => new Date());
    const runId = makeMarketRunId(now());
    try {
        const deps = createMarketIntelDeps(options);
        const result = await createMarketGraph(deps).invoke({ rawInput, runId });
        if (!result.output) throw new Error("graph finished without an output");
        return result.output;
    } catch (err) {
        console.error("[MarketIntelligenceAgent] Unexpected failure:", err);
        return failedOutput(runId, err instanceof Error ? err.message : String(err), now());
    }
}
