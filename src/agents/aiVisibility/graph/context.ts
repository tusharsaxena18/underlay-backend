// src\agents\aiVisibility\graph\context.ts
// Helpers shared by the nodes: log entries, parse contexts, and the per-process registries that must live outside
// graph state (rate limiters, breakers and the per-run budget guard).
import type { CallLogEntry, NormalizedGroundTruth, VisibilityQuery } from "../../../types/aiVisibility";
import type { AIVisibilityInput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import { BudgetGuard, createProviderRuntime, type ProviderRuntime } from "../providers/runtime";
import type { DispatchOutcome } from "../tools/executeAIQueries";
import type { ParseContext } from "../tools/parsing/parseResponse";
import { tokenize } from "../tools/text";
import type { AuditDeps } from "./deps";
import type { State } from "./state";

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const nodeLog = (runId: string, node: string, detail: Record<string, unknown> = {}): CallLogEntry => ({
    ts: new Date().toISOString(),
    kind: "node",
    run_id: runId,
    detail: { node, ...detail },
});

/** A required value that routing guarantees exists; absence is a wiring bug, not bad input. */
export function required<T>(value: T | null | undefined, name: string): T {
    if (value === null || value === undefined) throw new Error(`AI visibility graph invariant violated: ${name} is missing`);
    return value;
}

/** Previous names (short ones) are aliases of the startup: an answer using the old name still refers to it. */
const MAX_ALIAS_WORDS = 3;

export function startupParseContext(input: AIVisibilityInput, groundTruth: NormalizedGroundTruth, config: VisibilityConfig): ParseContext {
    return {
        subject: input.startup_name,
        aliases: groundTruth.previous_names_or_taglines.filter((n) => n.split(/\s+/).length <= MAX_ALIAS_WORDS),
        knownEntities: input.competitors,
        categoryTerms: [...new Set(tokenize(`${input.category} ${input.problem_statement}`))],
        groundTruth,
        category: input.category,
        config,
        isStartup: true,
    };
}

export const queriedModels = (state: Pick<State, "providerStats">): string[] =>
    [...new Set(state.providerStats.filter((s) => s.attempted > 0).map((s) => s.provider))];

export const targetsByQuery = (queries: VisibilityQuery[]): Map<string, string> =>
    new Map(queries.filter((q) => q.target_competitor).map((q) => [q.query_id, q.target_competitor as string]));

/** Per-process registries. They are kept out of graph state because they are live objects shared across parallel branches. */
export class RunRegistry {
    private readonly runtimes = new Map<string, ProviderRuntime>();
    private readonly budgets = new Map<string, BudgetGuard>();
    private readonly runCaches = new Map<string, Map<string, Promise<DispatchOutcome>>>();

    constructor(private readonly deps: AuditDeps) {}

    runtime(provider: string): ProviderRuntime {
        let runtime = this.runtimes.get(provider);
        if (!runtime) {
            const providerConfig = this.deps.config.providers[provider] ?? this.deps.config.providers.gemini;
            if (!providerConfig) throw new Error(`No provider config for ${provider}`);
            runtime = createProviderRuntime(providerConfig, () => this.deps.now().getTime(), this.deps.sleep);
            this.runtimes.set(provider, runtime);
        }
        return runtime;
    }

    budget(runId: string): BudgetGuard {
        let guard = this.budgets.get(runId);
        if (!guard) {
            guard = new BudgetGuard(this.deps.config.budget.cost_cap_usd, this.deps.config.budget.max_calls);
            this.budgets.set(runId, guard);
        }
        return guard;
    }

    runCache(runId: string): Map<string, Promise<DispatchOutcome>> {
        let cache = this.runCaches.get(runId);
        if (!cache) {
            cache = new Map();
            this.runCaches.set(runId, cache);
        }
        return cache;
    }
}
