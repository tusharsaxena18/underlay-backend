// src\agents\aiVisibility\graph\analysisNodes.ts
// cross_reference, knowledge_cutoff, source_trace, score_core, competitive_benchmark, rescore_fairness, recommend.
// Expected failures (an API error, an unreachable page) are recorded and the run continues; unexpected exceptions
// propagate so the checkpointer can resume the run from the last finished step.
import { buildAccuracyDiff, type AccuracyContext } from "../tools/accuracy";
import { benchmarkCompetitors, rivalsForComparisons, type BenchmarkInput } from "../tools/benchmarkCompetitors";
import { computeScores } from "../tools/calculateVisibilityScore";
import { availableSurfaces, buildCutoffFlags, citedDomainsByModel, type SurfaceContext } from "../tools/knowledgeCutoff";
import { buildRecommendations } from "../tools/recommendations";
import { buildSourceTrace } from "../tools/sourceTrace";
import { tokenize } from "../tools/text";
import { errorMessage, nodeLog, queriedModels, required, targetsByQuery } from "./context";
import type { AuditDeps } from "./deps";
import type { State, Update } from "./state";

export function createAnalysisNodes(deps: AuditDeps) {
    const accuracyContext = (state: State): AccuracyContext => ({ groundTruth: required(state.groundTruth, "ground truth"), config: deps.config });

    const crossReference = async (state: State): Promise<Update> => {
        const entries = buildAccuracyDiff(state.parsed, accuracyContext(state));
        const counts = entries.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.verdict]: (acc[e.verdict] ?? 0) + 1 }), {});
        return { accuracyEntries: entries, callLog: [nodeLog(state.runId, "cross_reference", { verdicts: counts })] };
    };

    const knowledgeCutoff = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const surfaces: SurfaceContext = {
            available: availableSurfaces(input),
            snapshots: state.surfaces,
            citedDomainsByModel: citedDomainsByModel(state.parsed),
        };
        const flags = buildCutoffFlags({
            entries: state.accuracyEntries,
            parsed: state.parsed,
            raw: state.rawResponses,
            accuracyContext: accuracyContext(state),
            surfaces,
            startupName: input.startup_name,
            config: deps.config,
        });
        return { cutoffFlags: flags, callLog: [nodeLog(state.runId, "knowledge_cutoff", { flags: flags.length })] };
    };

    const sourceTrace = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const trace = await (deps.overrides.buildSourceTrace ?? buildSourceTrace)({
            responses: state.rawResponses,
            startupParsed: state.parsed,
            startupName: input.startup_name,
            competitors: input.competitors,
            ownSurfaces: availableSurfaces(input),
            serp: deps.serp,
            config: deps.config,
        });
        return {
            sourceTrace: trace.entries,
            serpUsed: deps.serp !== null && trace.errors.length === 0,
            errors: trace.errors,
            limitations: trace.limitations,
            callLog: [{ ts: new Date().toISOString(), kind: "serpapi" as const, run_id: state.runId, detail: { entries: trace.entries.length, errors: trace.errors.length, configured: deps.serp !== null } }],
        };
    };

    const benchmarkInput = (state: State): BenchmarkInput => {
        const input = required(state.input, "input");
        return {
            raw: state.rawResponses,
            startupResponses: state.parsed,
            startupName: input.startup_name,
            competitors: input.competitors.slice(0, deps.config.battery.max_competitors),
            groundTruth: required(state.groundTruth, "ground truth"),
            category: input.category,
            categoryTerms: [...new Set(tokenize(`${input.category} ${input.problem_statement}`))],
            config: deps.config,
        };
    };

    const score = (state: State, rivals: State["comparisonRivals"], competitorStats: State["competitorStats"]) =>
        computeScores({
            startupResponses: state.parsed,
            competitorComparisons: rivals,
            competitorStats,
            accuracyEntries: state.accuracyEntries,
            groundTruth: required(state.groundTruth, "ground truth"),
            queriedModels: queriedModels(state),
        }, deps.config);

    /** The core scores. Fairness here uses the comparison answers only; the benchmark refines it afterwards. */
    const scoreCore = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const base = benchmarkInput(state);
        const rivals = rivalsForComparisons(state.rawResponses, targetsByQuery(state.queries), { ...base, competitors: input.competitors });
        const result = score(state, rivals, null);
        return {
            comparisonRivals: rivals,
            scoreResult: result,
            callLog: [nodeLog(state.runId, "score_core", { composite: result.composite, dimensions: result.dimensions_included, weights: result.weights_used })],
        };
    };

    /** Runs last, so if it fails every earlier result is already in state and the run returns `partial` with the core scores. */
    const competitiveBenchmark = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        if (input.competitors.length === 0) {
            return { limitations: ["No competitors were provided, so competitive benchmarking was skipped."], callLog: [nodeLog(state.runId, "competitive_benchmark", { skipped: true })] };
        }
        try {
            const result = (deps.overrides.benchmarkCompetitors ?? benchmarkCompetitors)(benchmarkInput(state));
            return { competitorStats: result.stats, callLog: [nodeLog(state.runId, "competitive_benchmark", { competitors: result.stats.length })] };
        } catch (error) {
            return {
                errors: [{ node: "competitive_benchmark", message: errorMessage(error) }],
                limitations: ["Competitive benchmarking failed, so competitive fairness uses the comparison answers only."],
                callLog: [nodeLog(state.runId, "competitive_benchmark", { failed: true, error: errorMessage(error) })],
            };
        }
    };

    const rescoreFairness = async (state: State): Promise<Update> => {
        if (!state.competitorStats) return {};
        const result = score(state, state.comparisonRivals, state.competitorStats);
        return { scoreResult: result, callLog: [nodeLog(state.runId, "rescore_fairness", { fairness_basis: result.fairness_basis, composite: result.composite })] };
    };

    const recommend = async (state: State): Promise<Update> => {
        const scoreResult = required(state.scoreResult, "score");
        const recommendations = buildRecommendations({
            score: scoreResult,
            queriedModels: queriedModels(state),
            accuracyEntries: state.accuracyEntries,
            groundTruth: required(state.groundTruth, "ground truth"),
            cutoffFlags: state.cutoffFlags,
            sourceTrace: state.sourceTrace,
            consistencyIssues: state.consistencyIssues,
            competitorStats: state.competitorStats,
            config: deps.config,
        });
        return { recommendations, callLog: [nodeLog(state.runId, "recommend", { recommendations: recommendations.length })] };
    };

    return { crossReference, knowledgeCutoff, sourceTrace, scoreCore, competitiveBenchmark, rescoreFairness, recommend };
}
