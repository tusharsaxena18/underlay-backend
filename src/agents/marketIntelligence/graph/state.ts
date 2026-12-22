// src\agents\marketIntelligence\graph\state.ts
import { Annotation } from "@langchain/langgraph";
import type { TraceEvent } from "../../../types/businessModel";
import type {
    CategoryType,
    CompanySignals,
    CompetitorRecord,
    DiscardedFigure,
    FundingDeal,
    MarketFigure,
    MarketIntelInput,
    MarketIntelligenceOutput,
    MarketSize,
    MiSourceLogEntry,
    MonthlyViews,
    PopulationCount,
    ReconciliationResult,
    ScopeRead,
    SiteCues,
    TimingClass,
    TimingSignal,
} from "../../../types/marketIntelligence";

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });
const concat = <T>() => Annotation<T[]>({ reducer: (a: T[], b: T[]) => a.concat(b), default: () => [] });

export interface CompetitorEntry {
    name: string;
    domain: string | null;
    is_subject: boolean;
    position: [number, number] | null;
    funding_stage: string | null;
    traffic_trend: MarketIntelligenceOutput["findings"]["competitive_landscape"]["competitors"][number]["traffic_trend"];
    evidence: string[];
}

export const MarketState = Annotation.Root({
    rawInput: last<unknown>(() => null),
    runId: last<string>(() => ""),
    fatalError: last<string | null>(() => null),
    input: last<MarketIntelInput | null>(() => null),
    categoryType: last<CategoryType>(() => "other"),
    wikipediaTopic: last<string>(() => ""),
    /** Figures from every round; reconciliation always runs on all of them. */
    figures: concat<MarketFigure>(),
    discarded: concat<DiscardedFigure>(),
    populations: last<PopulationCount[]>(() => []),
    /** Scope labels for figures and population counts, keyed by their ids. */
    scopes: concat<ScopeRead>(),
    competitors: last<CompetitorRecord[]>(() => []),
    companySignals: last<CompanySignals[]>(() => []),
    sites: last<SiteCues[]>(() => []),
    views: last<MonthlyViews | null>(() => null),
    categoryDeals: last<FundingDeal[]>(() => []),
    reconciliation: last<ReconciliationResult | null>(() => null),
    retryRound: last<number>(() => 0),
    marketSize: last<MarketSize | null>(() => null),
    landscape: last<CompetitorEntry[]>(() => []),
    signals: last<TimingSignal[]>(() => []),
    timing: last<TimingClass>(() => "insufficient_data"),
    flags: concat<string>(),
    limitations: concat<string>(),
    assumptions: concat<string>(),
    sourceLog: concat<MiSourceLogEntry>(),
    trace: concat<TraceEvent>(),
    output: last<MarketIntelligenceOutput | null>(() => null),
});

export type MarketGraphState = typeof MarketState.State;
export type MarketUpdate = typeof MarketState.Update;
