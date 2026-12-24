// src\agents\marketIntelligence\graph\marketGraph.ts
//   validateInput -> classifyCategory -> collectFigures ‖ discoverCompetitors ‖ collectCategoryTrends
//   discoverCompetitors -> collectCompanySignals;  all collection -> reconcile
//   reconcile --(high variance | thin data, round 0 only)--> targetedRequery -> reconcile
//   reconcile -> buildMarketSize -> mapPositioning ‖ detectTiming -> assembleOutput -> persistTrace -> END
// The only adaptive step is the single re-query (spec §4); everything else is a fixed pipeline.
import { END, START, StateGraph } from "@langchain/langgraph";
import { traceEvent } from "../../businessModel/tools/trace";
import { normalizeText } from "../../founderDna/tools/matching";
import {
    MarketIntelInputSchema,
    MarketIntelligenceOutputSchema,
    type MarketIntelligenceOutput,
    type MiSourceLogEntry,
    type MiSourceName,
} from "../../../types/marketIntelligence";
import { AXES } from "../tools/categories";
import { agentConfidence, landscapeConfidence, marketSizeConfidence, timingConfidence } from "../tools/confidence";
import { formatUsd } from "../tools/wording";
import { createAnalysisNodes } from "./analysisNodes";
import { createCollectNodes } from "./collectNodes";
import type { MarketIntelDeps } from "./deps";
import { MarketState, type MarketGraphState as State, type MarketUpdate as Update } from "./state";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** How many of the slowest external calls the trace summary lists. */
const SLOWEST_CALLS = 10;

/** Records each node's wall time as a trace event, so a slow run shows which step held it up. */
function timed(name: string, node: (state: State) => Promise<Update>, now: () => Date) {
    return async (state: State): Promise<Update> => {
        const started = now().getTime();
        const update = await node(state);
        const duration_ms = now().getTime() - started;
        const event = traceEvent("node_timing", `${name} took ${(duration_ms / 1000).toFixed(1)}s`, { node: name, duration_ms });
        // Nodes append to the trace; an overwrite would replace it, so the timing is left out rather than lost.
        if (update.trace !== undefined && !Array.isArray(update.trace)) return update;
        return { ...update, trace: [...(update.trace ?? []), event] };
    };
}

/** One place to read where the time went: node times, every LLM call, and the slowest external calls. */
function timingSummary(state: State, deps: MarketIntelDeps): Record<string, unknown> {
    const nodes = state.trace.filter((e) => e.stage === "node_timing").map((e) => e.data);
    const slowest = [...state.sourceLog]
        .filter((e) => e.duration_ms !== undefined)
        .sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))
        .slice(0, SLOWEST_CALLS);
    const llmTotal = deps.llmCalls.reduce((sum, c) => sum + c.duration_ms, 0);
    return { nodes, llm_calls: deps.llmCalls, llm_total_ms: llmTotal, slowest_source_calls: slowest };
}

const SOURCE_LABELS: Record<MiSourceName, string> = {
    web_search: "SearXNG web search",
    news_search: "SearXNG news search",
    page_fetch: "Company and report pages",
    tranco: "Tranco",
    wikipedia: "Wikipedia pageviews",
};

/** One limitation per source that was down, switched off or out of budget, so a gap is never read as "no data". */
function sourceLimitations(log: MiSourceLogEntry[]): string[] {
    const lines = new Map<string, string>();
    for (const entry of log) {
        const label = SOURCE_LABELS[entry.source];
        if (entry.status === "failed" || entry.status === "circuit_open") lines.set(`${entry.source}:down`, `${label} failed for some calls; dependent results are incomplete, not negative.`);
        if (entry.status === "budget_exhausted") lines.set("budget", "The per-run call budget ran out; later calls were skipped.");
        if (entry.status === "skipped_no_key") lines.set(`${entry.source}:off`, `${label} is not configured (${entry.detail}).`);
    }
    return [...lines.values()];
}

export function failedOutput(runId: string, reason: string, now: Date): MarketIntelligenceOutput {
    return MarketIntelligenceOutputSchema.parse({
        agent_name: "market_intelligence",
        status: "failed",
        findings: {
            summary: `Market analysis could not run: ${reason}`,
            tam_sam_som: {
                tam: null, sam: null, som: null, som_check: null, currency: "USD", methodology: "bottom_up", external_range: null,
                variance_flag: "insufficient_data", sanity_check: "no_range", assumptions: [], figures: [], confidence: 0,
            },
            competitive_landscape: { category_type: "other", positioning_axes: [AXES.other[0].name, AXES.other[1].name], competitors: [], confidence: 0 },
            market_timing: { classification: "insufficient_data", signals: [], confidence: 0 },
            flags: [],
            limitations: [reason],
        },
        confidence: 0,
        source_type: "inferred",
        sources_used: [],
        raw_trace_id: runId,
        generated_at: now.toISOString(),
    });
}

/** The facts the summary may use; the template fallback uses the same facts, so both say the same thing. */
function summaryFacts(state: State): string[] {
    const size = state.marketSize!;
    const recon = state.reconciliation!;
    const facts: string[] = [];
    if (size.tam !== null) {
        facts.push(`Bottom-up TAM ${formatUsd(size.tam)}, SAM ${formatUsd(size.sam!)}.`);
    } else {
        facts.push("No bottom-up market size could be built.");
    }
    const check = size.som_check;
    if (!check) {
        facts.push("No SOM: the founder did not state one, and this agent does not estimate it.");
    } else if (size.som !== null && check.share_of_sam !== null) {
        const verdict = {
            exceeds_sam: "larger than the SAM",
            above_benchmark: "above the sourced capture rate for its stage",
            within_benchmark: "within the sourced capture rate for its stage",
            no_benchmark: "with no sourced capture rate to compare against",
            not_comparable: "not comparable",
        }[check.verdict];
        facts.push(`The founder's SOM of ${formatUsd(size.som)} within ${check.horizon_years} years is ${(check.share_of_sam * 100).toFixed(1)}% of SAM, ${verdict}.`);
    } else {
        facts.push("The founder's SOM could not be compared with the SAM.");
    }
    if (recon.external_range) {
        facts.push(`External figures range ${formatUsd(recon.external_range[0])} to ${formatUsd(recon.external_range[1])} with ${recon.variance_flag} variance across ${recon.comparable_publishers} publisher(s).`);
    } else {
        facts.push("No comparable external market-size figures were found.");
    }
    if (recon.category_drift) facts.push("Reports define the market differently from the startup's category.");
    const placed = state.landscape.filter((c) => !c.is_subject).length;
    facts.push(`${placed} competitors identified.`);
    facts.push(`Market timing: ${state.timing.replace("_", " ")}.`);
    return facts;
}

export function createMarketGraph(deps: MarketIntelDeps) {
    const collect = createCollectNodes(deps);
    const analysis = createAnalysisNodes(deps);

    const validateInput = async (state: State): Promise<Update> => {
        const parsed = MarketIntelInputSchema.safeParse(state.rawInput);
        if (!parsed.success) {
            return { fatalError: `invalid input (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})` };
        }
        // Every section starts from search results; without search there is nothing to analyse.
        if (!deps.search) return { fatalError: "no search connector is configured (set SEARXNG_URL)" };
        return {
            input: parsed.data,
            limitations: deps.tables.warnings,
            trace: [traceEvent("input", "Input validated", { company_id: parsed.data.company_id, category: parsed.data.category, table_warnings: deps.tables.warnings })],
        };
    };

    const classifyCategory = async (state: State): Promise<Update> => {
        const input = state.input!;
        try {
            const read = await deps.llm.classifyCategory(input);
            const text = normalizeText(`${input.category} ${input.icp} ${input.problem_statement}`);
            // A type the model cannot ground in the founder's own words is not used.
            const grounded = read.quote.trim() !== "" && text.includes(normalizeText(read.quote));
            return {
                categoryType: grounded ? read.category_type : "other",
                wikipediaTopic: read.wikipedia_topic.trim() || input.category,
                limitations: grounded ? [] : ["The category type could not be grounded in the input, so default positioning axes were used."],
                trace: [traceEvent("category", "Category type classified", { ...read, grounded })],
            };
        } catch (err) {
            return { categoryType: "other", wikipediaTopic: input.category, limitations: [`Category type could not be classified (${errorMessage(err)}).`] };
        }
    };

    const assembleOutput = async (state: State): Promise<Update> => {
        if (state.fatalError) return { output: failedOutput(state.runId, state.fatalError, deps.now()) };
        const input = state.input!;
        const size = state.marketSize!;
        const recon = state.reconciliation!;
        const axes = AXES[state.categoryType];

        const sizeConf = marketSizeConfidence(recon, size, deps.config);
        const competitors = state.landscape.filter((c) => !c.is_subject);
        const landscapeConf = landscapeConfidence(competitors.length, competitors.filter((c) => c.position !== null).length);
        const timingConf = timingConfidence(state.signals, state.timing, deps.config);

        const facts = summaryFacts(state);
        const limitations = [...state.limitations, ...sourceLimitations(state.sourceLog)];
        let summary: string;
        try {
            summary = await deps.llm.summarize(facts.join("\n"));
        } catch (err) {
            summary = facts.join(" ");
            limitations.push(`The summary is a template because the model call failed (${errorMessage(err)}).`);
        }

        // Every section built: a bottom-up size with an external range to check it against, a placed competitor, a timing call.
        const complete = size.tam !== null && recon.variance_flag !== "insufficient_data"
            && competitors.some((c) => c.position !== null) && state.timing !== "insufficient_data";
        const usedSources = new Set(state.sourceLog.filter((e) => e.status === "ok").map((e) => SOURCE_LABELS[e.source]));
        if (size.som_check?.benchmark) usedSources.add("Stage-norms table");
        if (size.som_check) usedSources.add("Founder input (claimed SOM)");

        const output: MarketIntelligenceOutput = {
            agent_name: "market_intelligence",
            status: complete ? "success" : "partial",
            findings: {
                summary,
                tam_sam_som: {
                    tam: size.tam,
                    sam: size.sam,
                    som: size.som,
                    som_check: size.som_check,
                    currency: size.currency,
                    methodology: "bottom_up",
                    external_range: recon.external_range,
                    variance_flag: recon.variance_flag,
                    sanity_check: size.sanity_check,
                    assumptions: state.assumptions,
                    figures: recon.figures.map((f) => ({
                        value: f.original_value,
                        normalized_value_usd: f.normalized_value,
                        scope: f.scope,
                        role: f.role,
                        publisher: f.publisher,
                        url: f.url,
                        quote: f.quote,
                    })),
                    confidence: sizeConf,
                },
                competitive_landscape: {
                    category_type: state.categoryType,
                    positioning_axes: [axes[0].name, axes[1].name],
                    competitors: state.landscape,
                    confidence: landscapeConf,
                },
                market_timing: {
                    classification: state.timing,
                    signals: state.signals.map((s) => ({ name: s.name, direction: s.direction, level: s.level, source: s.source, detail: s.detail })),
                    confidence: timingConf,
                },
                flags: [...new Set(state.flags)],
                limitations: [...new Set(limitations)],
            },
            confidence: agentConfidence([sizeConf, landscapeConf, timingConf]),
            // Verified only when every section was built from quoted sources. A claimed SOM is founder input
            // and is labelled as such in som_check; the agent's own numbers never include a SOM estimate.
            source_type: complete ? "verified" : "inferred",
            sources_used: [...usedSources],
            raw_trace_id: state.runId,
            generated_at: deps.now().toISOString(),
        };
        return { output: MarketIntelligenceOutputSchema.parse(output) };
    };

    const persistTrace = async (state: State): Promise<Update> => {
        const events = [
            ...state.trace,
            traceEvent("sources", "Per-source availability", { log: state.sourceLog }),
            traceEvent("timings", "Where the run spent its time", timingSummary(state, deps)),
            traceEvent("output", "Output assembled", { status: state.output?.status }),
        ];
        try {
            await deps.traceStore.save(state.runId, events);
            return {};
        } catch (err) {
            // A trace that cannot be written must not lose the findings; the output says so instead.
            const output = state.output!;
            return { output: { ...output, findings: { ...output.findings, limitations: [...output.findings.limitations, `The trace could not be saved (${errorMessage(err)}).`] } } };
        }
    };

    return new StateGraph(MarketState)
        .addNode("validateInput", timed("validateInput", validateInput, deps.now))
        .addNode("classifyCategory", timed("classifyCategory", classifyCategory, deps.now))
        .addNode("collectFigures", timed("collectFigures", collect.collectFigures, deps.now))
        .addNode("discoverCompetitors", timed("discoverCompetitors", collect.discover, deps.now))
        .addNode("collectCompanySignals", timed("collectCompanySignals", collect.collectCompanySignals, deps.now))
        .addNode("collectCategoryTrends", timed("collectCategoryTrends", collect.collectCategoryTrends, deps.now))
        .addNode("reconcile", timed("reconcile", analysis.reconcile, deps.now))
        .addNode("targetedRequery", timed("targetedRequery", collect.targetedRequery, deps.now))
        .addNode("buildMarketSize", timed("buildMarketSize", analysis.buildMarketSize, deps.now))
        .addNode("mapPositioning", timed("mapPositioning", analysis.mapPositioning, deps.now))
        .addNode("detectTiming", timed("detectTiming", analysis.detectTiming, deps.now))
        .addNode("assembleOutput", timed("assembleOutput", assembleOutput, deps.now))
        .addNode("persistTrace", persistTrace)
        .addEdge(START, "validateInput")
        .addConditionalEdges("validateInput", (s: State) => (s.fatalError ? "assembleOutput" : "classifyCategory"), ["assembleOutput", "classifyCategory"])
        .addEdge("classifyCategory", "collectFigures")
        .addEdge("classifyCategory", "discoverCompetitors")
        .addEdge("classifyCategory", "collectCategoryTrends")
        .addEdge("discoverCompetitors", "collectCompanySignals")
        // Barrier: reconciliation and everything after it waits for all collection branches.
        .addEdge(["collectFigures", "collectCompanySignals", "collectCategoryTrends"], "reconcile")
        .addConditionalEdges("reconcile", analysis.routeAfterReconcile, ["targetedRequery", "buildMarketSize"])
        .addEdge("targetedRequery", "reconcile")
        .addEdge("buildMarketSize", "mapPositioning")
        .addEdge("buildMarketSize", "detectTiming")
        .addEdge(["mapPositioning", "detectTiming"], "assembleOutput")
        .addEdge("assembleOutput", "persistTrace")
        .addEdge("persistTrace", END)
        .compile();
}
