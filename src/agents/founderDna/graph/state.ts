// src\agents\founderDna\graph\state.ts
import { Annotation } from "@langchain/langgraph";
import type { TraceEvent } from "../../../types/businessModel";
import type {
    AdverseNews,
    ArchetypeResult,
    Claim,
    ClaimCheck,
    FounderDnaInput,
    FounderDnaOutput,
    FounderFinding,
    FounderInput,
    FounderRecord,
    IdentityResolution,
    ProfileData,
    SearchResult,
    SourceLogEntry,
    StartupSite,
    TimelineGap,
} from "../../../types/founderDna";
import type { AdverseCandidate } from "../tools/adverseNews";

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });
const concat = <T>() => Annotation<T[]>({ reducer: (a: T[], b: T[]) => a.concat(b), default: () => [] });

/** What the team graph hands each founder branch. */
export interface FounderArg {
    index: number;
    founder: FounderInput;
    startupName: string;
    startupDescription: string | null;
    site: StartupSite | null;
}

export const FounderState = Annotation.Root({
    index: last<number>(() => 0),
    founder: last<FounderInput | null>(() => null),
    startupName: last<string>(() => ""),
    startupDescription: last<string | null>(() => null),
    site: last<StartupSite | null>(() => null),
    claims: last<Claim[]>(() => []),
    identity: last<IdentityResolution | null>(() => null),
    /** Search results behind the matched identity; the only snippets the record may be built from. */
    identityEvidence: last<SearchResult[]>(() => []),
    profile: last<ProfileData | null>(() => null),
    exitEvidence: last<Record<string, SearchResult[]>>(() => ({})),
    record: last<FounderRecord | null>(() => null),
    checks: last<ClaimCheck[]>(() => []),
    gaps: last<TimelineGap[]>(() => []),
    adverseCandidates: last<AdverseCandidate[]>(() => []),
    adverse: last<AdverseNews | null>(() => null),
    archetype: last<ArchetypeResult | null>(() => null),
    finding: last<FounderFinding | null>(() => null),
    flags: concat<string>(),
    limitations: concat<string>(),
    sourceLog: concat<SourceLogEntry>(),
    trace: concat<TraceEvent>(),
});

export type FounderGraphState = typeof FounderState.State;
export type FounderUpdate = typeof FounderState.Update;

export interface FounderOutcome {
    index: number;
    finding: FounderFinding;
    /** True when the record came from a fetched profile, which is what source_type "verified" requires. */
    profileBacked: boolean;
}

export const TeamState = Annotation.Root({
    rawInput: last<unknown>(() => null),
    runId: last<string>(() => ""),
    input: last<FounderDnaInput | null>(() => null),
    site: last<StartupSite | null>(() => null),
    startupDescription: last<string | null>(() => null),
    fatalError: last<string | null>(() => null),
    founders: concat<FounderOutcome>(),
    sourceLog: concat<SourceLogEntry>(),
    trace: concat<TraceEvent>(),
    limitations: concat<string>(),
    output: last<FounderDnaOutput | null>(() => null),
});

export type TeamGraphState = typeof TeamState.State;
export type TeamUpdate = typeof TeamState.Update;
