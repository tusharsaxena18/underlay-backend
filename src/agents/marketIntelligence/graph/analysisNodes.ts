// src\agents\marketIntelligence\graph\analysisNodes.ts
// Analysis nodes: reconciliation (with its one bounded retry), the bottom-up market size, the positioning grid and
// the timing classification. All deterministic except the scope labels, which an LLM reads with a stated reason.
import { traceEvent } from "../../businessModel/tools/trace";
import { normalizeText } from "../../founderDna/tools/matching";
import type { FundingDeal, ScopeItem, ScopeRead } from "../../../types/marketIntelligence";
import { AXES } from "../tools/categories";
import { dedupeDeals, latestRound } from "../tools/funding";
import { buildMarketSize as buildSize, choosePopulation } from "../tools/marketSize";
import { placeOnAxes } from "../tools/positioning";
import { reconcile as runReconcile } from "../tools/reconcile";
import { classifyTiming, competitorTrend, fundingSignal, searchInterestSignal, trafficSignal } from "../tools/timing";
import {
    DEFAULT_AXES_FLAG,
    categoryDriftFlag,
    highVarianceFlag,
    sanityFlag,
    somAboveBenchmarkFlag,
    somExceedsSamFlag,
    staleTableFlag,
    thinDataFlag,
} from "../tools/wording";
import type { MarketIntelDeps } from "./deps";
import type { CompetitorEntry, MarketGraphState as State, MarketUpdate as Update } from "./state";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const compact = (name: string): string => normalizeText(name).replace(/\s+/g, "");

export function createAnalysisNodes(deps: MarketIntelDeps) {
    const { config } = deps;

    const reconcile = async (state: State): Promise<Update> => {
        const input = state.input!;
        const labelled = new Set(state.scopes.map((s) => s.id));
        // Only items not labelled in an earlier round are sent, so a retry costs one small call.
        const items = [
            ...state.figures.filter((f) => !labelled.has(f.id)).map((f): ScopeItem => ({ id: f.id, kind: "market_size", definition: f.definition, geography: f.geography })),
            ...state.populations.filter((p) => !labelled.has(p.id)).map((p): ScopeItem => ({ id: p.id, kind: "customer_count", definition: p.description, geography: p.geography })),
        ];
        let newScopes: ScopeRead[] = [];
        const limitations: string[] = [];
        if (items.length > 0) {
            try {
                const ids = new Set(items.map((i) => i.id));
                newScopes = (await deps.llm.labelScope(input, items)).filter((s) => ids.has(s.id));
            } catch (err) {
                limitations.push(`Market definitions could not be compared with the startup's market (${errorMessage(err)}); those figures are excluded.`);
            }
        }
        const scopes = [...state.scopes, ...newScopes];
        const result = runReconcile(state.figures, scopes, input, deps.tables, deps.now().getUTCFullYear(), state.retryRound, config);
        return {
            scopes: newScopes,
            reconciliation: result,
            limitations,
            trace: [traceEvent(`reconcile.r${state.retryRound}`, "Figures reconciled", {
                // The labels decide which figures and customer counts are used, so they are kept for review.
                scope_labels: newScopes,
                figures: result.figures,
                external_range: result.external_range,
                bounds: result.bounds,
                variance_flag: result.variance_flag,
                spread_ratio: result.spread_ratio,
                needs_retry: result.needs_retry,
                retry_reason: result.retry_reason,
            })],
        };
    };

    const routeAfterReconcile = (state: State): "targetedRequery" | "buildMarketSize" =>
        state.reconciliation?.needs_retry ? "targetedRequery" : "buildMarketSize";

    const buildMarketSize = async (state: State): Promise<Update> => {
        const input = state.input!;
        const reconciliation = state.reconciliation!;
        const flags: string[] = [];
        const population = choosePopulation(state.populations, state.scopes);
        const { size, assumptions, limitations, staleNorm } = buildSize(input, state.categoryType, population, reconciliation, deps.tables);

        if (reconciliation.variance_flag === "high" && reconciliation.external_range && reconciliation.spread_ratio) {
            flags.push(highVarianceFlag(reconciliation.external_range[0], reconciliation.external_range[1], reconciliation.spread_ratio));
        }
        if (reconciliation.variance_flag === "insufficient_data") flags.push(thinDataFlag(reconciliation.comparable_publishers));
        if (reconciliation.category_drift) flags.push(categoryDriftFlag(input.category));
        if ((size.sanity_check === "above" || size.sanity_check === "below") && size.sanity_ratio !== null && size.sanity_ratio > config.reconciliation.moderate_ratio) {
            flags.push(sanityFlag(size.sanity_check, size.sanity_ratio));
        }
        const somCheck = size.som_check;
        if (somCheck?.verdict === "exceeds_sam" && size.som !== null && size.sam !== null) {
            flags.push(somExceedsSamFlag(size.som, size.sam, somCheck.horizon_years));
        }
        if (somCheck?.verdict === "above_benchmark" && somCheck.benchmark && somCheck.share_of_sam !== null) {
            flags.push(somAboveBenchmarkFlag(somCheck.share_of_sam, somCheck.benchmark.capture_rate, somCheck.horizon_years, somCheck.benchmark.source));
        }
        if (staleNorm && somCheck?.benchmark) flags.push(staleTableFlag("stage-norms", somCheck.benchmark.source));

        return {
            marketSize: size,
            assumptions,
            limitations,
            flags,
            trace: [traceEvent("market_size", "Bottom-up market size built", { ...size, assumptions })],
        };
    };

    const mapPositioning = async (state: State): Promise<Update> => {
        const axes = AXES[state.categoryType];
        const signalByName = new Map(state.companySignals.map((s) => [compact(s.competitor), s]));
        const competitorByName = new Map(state.competitors.map((c) => [compact(c.name), c]));
        const landscape: CompetitorEntry[] = state.sites.map((site) => {
            const record = competitorByName.get(compact(site.name));
            const signals = signalByName.get(compact(site.name));
            return {
                name: site.name,
                domain: record?.domain ?? null,
                is_subject: site.is_subject,
                position: placeOnAxes(site, axes),
                funding_stage: signals ? latestRound(signals.funding) : null,
                traffic_trend: competitorTrend(signals?.traffic ?? null, config),
                evidence: [...site.cues.map((c) => `${c.cue}: "${c.quote}"`), ...(record?.evidence ?? [])].slice(0, 6),
            };
        });
        // Competitors without a domain had no site to read; they are listed, unplaced.
        for (const record of state.competitors) {
            if (!landscape.some((l) => compact(l.name) === compact(record.name))) {
                landscape.push({ name: record.name, domain: record.domain, is_subject: false, position: null, funding_stage: null, traffic_trend: "unknown", evidence: record.evidence });
            }
        }
        return {
            landscape,
            flags: state.categoryType === "other" ? [DEFAULT_AXES_FLAG] : [],
            trace: [traceEvent("positioning", "Competitors placed", { axes: axes.map((a) => a.name), landscape })],
        };
    };

    const detectTiming = async (state: State): Promise<Update> => {
        const now = deps.now();
        // Category-wide funding includes the competitors' own rounds (spec §7), counted once.
        const deals: FundingDeal[] = dedupeDeals([...state.categoryDeals, ...state.companySignals.flatMap((s) => s.funding)]);
        const signals = [
            searchInterestSignal(state.views, config),
            fundingSignal(deals, now, config),
            trafficSignal(state.companySignals.map((s) => s.traffic).filter((t): t is NonNullable<typeof t> => t !== null), config),
        ];
        const timing = classifyTiming(signals);
        return {
            signals,
            timing,
            trace: [traceEvent("timing", "Market timing classified", { classification: timing, signals, deals: deals.length })],
        };
    };

    return { reconcile, routeAfterReconcile, buildMarketSize, mapPositioning, detectTiming };
}
