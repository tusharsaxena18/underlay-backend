// src\agents\aiVisibility\graph\state.ts
import { Annotation } from "@langchain/langgraph";
import type {
    AccuracyDiffEntry,
    CallLogEntry,
    CompetitorStats,
    ConsistencyIssue,
    KnowledgeCutoffFlag,
    ModelRecommendation,
    NormalizedGroundTruth,
    ParsedResponse,
    RawResponse,
    RunError,
    ScoreResult,
    SourceTraceEntry,
    SurfaceSnapshot,
    VisibilityQuery,
} from "../../../types/aiVisibility";
import type { AIVisibilityInput, AIVisibilityOutput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import type { ProviderStats } from "../tools/executeAIQueries";

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });
/** Parallel branches each write their own results; the reducer merges them instead of letting one overwrite another. */
const concat = <T>() => Annotation<T[]>({ reducer: (a, b) => a.concat(b), default: () => [] });

export interface BudgetSnapshot {
    cost_usd: number;
    cap_hit: boolean;
    skipped: number;
}

/**
 * Typed state for the audit graph. It is a deterministic graph, not an agent: no node asks an LLM which node runs next.
 * Everything here is plain JSON so a checkpointer can persist it between steps.
 */
export const AuditState = Annotation.Root({
    rawInput: last<unknown>(() => null),
    runId: last<string>(() => ""),
    startedAt: last<string>(() => ""),
    startupName: last<string>(() => ""),
    input: last<AIVisibilityInput | null>(() => null),
    config: last<VisibilityConfig | null>(() => null),
    groundTruth: last<NormalizedGroundTruth | null>(() => null),
    groundTruthCompleteness: last<number>(() => 0),
    queries: last<VisibilityQuery[]>(() => []),
    rawResponses: concat<RawResponse>(),
    providerStats: concat<ProviderStats>(),
    parsed: last<ParsedResponse[]>(() => []),
    escalations: Annotation<number>({ reducer: (a, b) => a + b, default: () => 0 }),
    budget: last<BudgetSnapshot>(() => ({ cost_usd: 0, cap_hit: false, skipped: 0 })),
    accuracyEntries: last<AccuracyDiffEntry[]>(() => []),
    cutoffFlags: last<KnowledgeCutoffFlag[]>(() => []),
    surfaces: last<SurfaceSnapshot[]>(() => []),
    consistencyIssues: last<ConsistencyIssue[]>(() => []),
    sourceTrace: last<SourceTraceEntry[]>(() => []),
    serpUsed: last<boolean>(() => false),
    comparisonRivals: last<ParsedResponse[]>(() => []),
    scoreResult: last<ScoreResult | null>(() => null),
    competitorStats: last<CompetitorStats[] | null>(() => null),
    recommendations: last<ModelRecommendation[]>(() => []),
    errors: concat<RunError>(),
    limitations: concat<string>(),
    callLog: concat<CallLogEntry>(),
    fatalError: last<string | null>(() => null),
    output: last<AIVisibilityOutput | null>(() => null),
});

export type State = typeof AuditState.State;
export type Update = typeof AuditState.Update;

/** The payload of one fan-out branch: a single provider and the battery it must answer. */
export interface DispatchArg {
    provider: string;
    runId: string;
    queries: VisibilityQuery[];
}
