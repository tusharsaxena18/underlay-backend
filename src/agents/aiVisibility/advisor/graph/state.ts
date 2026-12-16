import { Annotation } from "@langchain/langgraph";
import type { CallLogEntry, ParsedResponse, RunError, VisibilityQuery } from "../../../../types/aiVisibility";
import type { AdvisorAction, AdvisorInput, AdvisorPlan, Diagnosis } from "../../../../types/aiVisibilityAdvisor";
import type { StoredRun } from "../../../../services/persistence/visibilityStore";

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });
const concat = <T>() => Annotation<T[]>({ reducer: (a, b) => a.concat(b), default: () => [] });

/** Typed state for the advisor graph: a fixed pipeline, not an agent. No node asks an LLM which node runs next. */
export const AdvisorState = Annotation.Root({
    rawInput: last<unknown>(() => null),
    planId: last<string>(() => ""),
    generatedAt: last<string>(() => ""),
    input: last<AdvisorInput | null>(() => null),
    run: last<StoredRun | null>(() => null),
    parsed: last<ParsedResponse[]>(() => []),
    queries: last<VisibilityQuery[]>(() => []),
    previousPlan: last<AdvisorPlan | null>(() => null),
    diagnoses: last<Diagnosis[]>(() => []),
    actions: last<AdvisorAction[]>(() => []),
    schedule: last<AdvisorPlan["schedule"]>(() => ({ this_week: [], later: [] })),
    /** Problems that make the plan partial (a store read failed), as opposed to plain limitations. */
    errors: concat<RunError>(),
    limitations: concat<string>(),
    callLog: concat<CallLogEntry>(),
    fatalError: last<string | null>(() => null),
    plan: last<AdvisorPlan | null>(() => null),
});

export type AdvisorGraphState = typeof AdvisorState.State;
export type AdvisorGraphUpdate = typeof AdvisorState.Update;
