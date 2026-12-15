import { randomUUID } from "crypto";
import path from "path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../services/gemini";
import {
    BusinessModelInputSchema,
    BusinessModelOutputSchema,
    CORE_METRICS,
    type AgentFlag,
    type BusinessModelInput,
    type BusinessModelLlmSteps,
    type BusinessModelOutput,
    type MappedFields,
    type MoatResult,
    type NormalizedDoc,
    type NumberMetricOutput,
    type ResolvedInputs,
    type ResolvedMetric,
    type ResolvedMetrics,
    type TraceEvent,
} from "../../types/businessModel";
import { BenchmarkProvider } from "./tools/benchmarks";
import { rollupConfidence, rollupSourceType, scoreConfidence } from "./tools/confidence";
import { createFieldMapper, toMappedFields } from "./tools/fieldMapper";
import { applyRealismChecks, buildRuleFlags, formatFlag, sortFlags } from "./tools/flags";
import { createVisionExtractor, ingestDocument, IngestionError, renderNormalizedDoc } from "./tools/ingestion";
import { createMoatClassifier, EMPTY_MOAT, toMoatResult } from "./tools/moatClassifier";
import { createNarrator, fallbackSummary, toNarrative } from "./tools/narrative";
import { FileTraceStore, traceEvent, type TraceStore } from "./tools/trace";
import { resolveUnitEconomics } from "./tools/unitEconomics";

const AGENT_NAME = "business_model";
// The moat classifier needs less context than the field mapper, so it gets a smaller document budget.
const MOAT_DOC_CHARS = 60_000;

export interface BusinessModelAgentOptions {
    /** Model for the text steps (mapper, moat, narrative); defaults to BUSINESS_MODEL_TEXT_MODEL or the shared Gemini default. */
    model?: BaseChatModel;
    /** Model tried first for the slide-reading pass; defaults to BUSINESS_MODEL_VISION_MODEL or the text model. */
    visionModel?: BaseChatModel;
    /** Override individual LLM steps (used by tests to run the graph offline). */
    llmSteps?: Partial<BusinessModelLlmSteps>;
    benchmarks?: BenchmarkProvider;
    traceStore?: TraceStore;
    /** Cache directory for ingestion results; null disables it. Defaults to .cache/ingestion unless INGESTION_CACHE=false. */
    ingestionCacheDir?: string | null;
}

// ==================== Graph state ====================

const lastValue = <T>(initial: () => T) =>
    Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });

const BusinessModelState = Annotation.Root({
    rawInput: lastValue<unknown>(() => null),
    traceId: lastValue<string>(() => ""),
    input: lastValue<BusinessModelInput | null>(() => null),
    doc: lastValue<NormalizedDoc | null>(() => null),
    mapped: lastValue<MappedFields | null>(() => null),
    moat: lastValue<MoatResult>(() => EMPTY_MOAT),
    moatFailed: lastValue<boolean>(() => false),
    inputs: lastValue<ResolvedInputs>(() => ({})),
    metrics: lastValue<ResolvedMetrics | null>(() => null),
    flags: lastValue<AgentFlag[]>(() => []),
    summary: lastValue<string>(() => ""),
    narrativeFailed: lastValue<boolean>(() => false),
    benchmarksUnavailable: lastValue<boolean>(() => false),
    fatalError: lastValue<string | null>(() => null),
    // Every node appends; parallel nodes write here in the same step, hence the concat reducer.
    trace: Annotation<TraceEvent[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
    output: lastValue<BusinessModelOutput | null>(() => null),
});

type State = typeof BusinessModelState.State;
type Update = typeof BusinessModelState.Update;

// ==================== Helpers ====================

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Routing guarantees these values exist; a missing one is a wiring bug, not bad input. */
function required<T>(value: T | null, name: string): T {
    if (value === null) throw new Error(`Business model graph invariant violated: ${name} is missing`);
    return value;
}

function metricOutput(m: ResolvedMetric): NumberMetricOutput {
    return {
        value: m.value,
        provenance: m.provenance,
        confidence: m.confidence,
        source: m.source,
        ...(m.range ? { range: m.range } : {}),
        ...(m.derivation.length ? { derivation_steps: m.derivation } : {}),
        ...(m.notes.length ? { notes: m.notes } : {}),
    };
}

const EMPTY_METRIC = { value: null, provenance: null, confidence: 0, source: "not found" } as const;

function failedOutput(traceId: string, reason: string): BusinessModelOutput {
    const flag: AgentFlag = {
        severity: "HIGH",
        category: "Agent Failure",
        issue: `The business model analysis could not be completed: ${reason}`,
        recommendation: "Check the trace, fix the underlying problem and re-run.",
    };
    return {
        agent_name: AGENT_NAME,
        status: "failed",
        findings: {
            summary: "Analysis failed; no metrics were produced.",
            metrics: {
                cac: { ...EMPTY_METRIC },
                ltv: { ...EMPTY_METRIC },
                payback_period_months: { ...EMPTY_METRIC },
                gross_margin_pct: { ...EMPTY_METRIC },
                pricing_strategy: { ...EMPTY_METRIC },
                moat_type: { ...EMPTY_METRIC },
            },
            flags: [formatFlag(flag)],
        },
        confidence: 0,
        source_type: "inferred",
        sources_used: [],
        raw_trace_id: traceId,
    };
}

/** Trace persistence must never take the analysis down with it, but the failure is reported. */
async function persistTrace(store: TraceStore, traceId: string, events: TraceEvent[]): Promise<void> {
    try {
        await store.save(traceId, events);
    } catch (err) {
        console.warn(`[BusinessModelAgent] Could not persist trace ${traceId}: ${errorMessage(err)}`);
    }
}

const envModelName = (variable: string): string | undefined => process.env[variable]?.trim() || undefined;

function resolveLlmSteps(options: BusinessModelAgentOptions): { steps: BusinessModelLlmSteps; visionCacheTag: string } {
    const overrides = options.llmSteps ?? {};
    const textModelName = envModelName("BUSINESS_MODEL_TEXT_MODEL") ?? DEFAULT_GEMINI_MODEL;
    let textModel = options.model;
    const getTextModel = (): BaseChatModel => (textModel ??= createGeminiModel(textModelName));

    // Slide reading can be given a stronger model; the text model takes over if it fails, times out or runs
    // out of free quota. It defaults to the text model: on a 40-slide deck gemini-3.8-flash extracted more
    // (10 tables vs 6) but took ~43 minutes against ~27 seconds for gemini-3.1-flash-lite.
    const visionModelName = envModelName("BUSINESS_MODEL_VISION_MODEL") ?? textModelName;
    const visionModels = (): [BaseChatModel, ...BaseChatModel[]] => {
        if (options.visionModel) return [options.visionModel, getTextModel()];
        return visionModelName === textModelName && !options.model
            ? [getTextModel()]
            : [createGeminiModel(visionModelName), getTextModel()];
    };

    // Cached extractions are only replayed for the same vision setup; injected models or steps have no
    // stable name, so they get their own tag.
    const visionCacheTag = overrides.extractVision
        ? "custom-vision-step"
        : options.visionModel || options.model
            ? "custom-vision-model"
            : `${visionModelName}>${textModelName}`;

    return {
        steps: {
            extractVision: overrides.extractVision ?? createVisionExtractor(visionModels()),
            mapFields: overrides.mapFields ?? createFieldMapper(getTextModel()),
            classifyMoat: overrides.classifyMoat ?? createMoatClassifier(getTextModel()),
            narrate: overrides.narrate ?? createNarrator(getTextModel()),
        },
        visionCacheTag,
    };
}

function defaultCacheDir(): string | null {
    return process.env.INGESTION_CACHE === "false" ? null : path.join(process.cwd(), ".cache", "ingestion");
}

// ==================== Graph ====================

/**
 * Business Model Agent: a fixed pipeline with one embedded reasoning chain.
 *
 *   validateInput -> ingest -> (mapFields || classifyMoat) -> joinExtraction
 *     -> resolveUnitEconomics -> scoreAndFlag -> narrate -> assembleOutput
 *
 * Invalid input, failed ingestion or failed field mapping route to assembleFailed. A failed moat or
 * narrative call only degrades the result to "partial". All numbers, provenance and confidence are
 * computed in code; the LLM locates values and writes the summary but never scores.
 */
export function createBusinessModelGraph(options: BusinessModelAgentOptions = {}) {
    const { steps, visionCacheTag } = resolveLlmSteps(options);
    const benchmarks = options.benchmarks ?? new BenchmarkProvider();
    const traceStore = options.traceStore ?? new FileTraceStore();
    const cacheDir = options.ingestionCacheDir === undefined ? defaultCacheDir() : options.ingestionCacheDir;

    const validateInput = async (state: State): Promise<Update> => {
        const parsed = BusinessModelInputSchema.safeParse(state.rawInput);
        if (!parsed.success) {
            const reason = `invalid input (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})`;
            return { fatalError: reason, trace: [traceEvent("validate", "Input rejected", { reason })] };
        }
        const { document: _document, ...context } = parsed.data;
        return { input: parsed.data, trace: [traceEvent("validate", "Run started", context)] };
    };

    const ingest = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        try {
            const { doc, events } = await ingestDocument(input.document, {
                extractVision: steps.extractVision,
                cacheDir,
                cacheTag: visionCacheTag,
            });
            return { doc, trace: events };
        } catch (err) {
            const reason = `document ingestion failed (${errorMessage(err)})`;
            const earlier = err instanceof IngestionError ? err.events : [];
            return { fatalError: reason, trace: [...earlier, traceEvent("ingestion", "Ingestion failed", { error: errorMessage(err) })] };
        }
    };

    const mapFields = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        try {
            const mapped = toMappedFields(await steps.mapFields(renderNormalizedDoc(required(state.doc, "doc")), input));
            const found = Object.keys(mapped.fields);
            return {
                mapped,
                trace: [traceEvent("field-mapper", "Candidates located", {
                    found,
                    currency: mapped.currency,
                    pricing_found: mapped.pricing.value !== null,
                    candidates: mapped.fields,
                })],
            };
        } catch (err) {
            // Without the mapper every metric would silently fall back to benchmarks, which is worse than failing.
            return {
                fatalError: `field mapping failed (${errorMessage(err)})`,
                trace: [traceEvent("field-mapper", "Field mapping failed", { error: errorMessage(err) })],
            };
        }
    };

    const classifyMoat = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        try {
            const moat = toMoatResult(await steps.classifyMoat(renderNormalizedDoc(required(state.doc, "doc"), MOAT_DOC_CHARS), input));
            return {
                moat,
                trace: [traceEvent("moat", "Classified", {
                    types: moat.types,
                    provenance: moat.provenance,
                    thin_wrapper_risk: moat.thinWrapperRisk,
                    evidence: moat.evidence,
                })],
            };
        } catch (err) {
            return { moatFailed: true, trace: [traceEvent("moat", "Classification failed", { error: errorMessage(err) })] };
        }
    };

    const joinExtraction = async (state: State): Promise<Update> => ({
        trace: [traceEvent("agent", "Extraction finished", {
            mapper_ok: state.mapped !== null,
            moat_ok: !state.moatFailed,
        })],
    });

    const resolveEconomics = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const { metrics, inputs, events } = resolveUnitEconomics(required(state.mapped, "mapped"), input, benchmarks);
        const warning = benchmarks.warning;
        return {
            metrics,
            inputs,
            benchmarksUnavailable: warning !== null,
            trace: warning ? [...events, traceEvent("benchmarks", warning)] : events,
        };
    };

    const scoreAndFlag = async (state: State): Promise<Update> => {
        const mapped = required(state.mapped, "mapped");
        const doc = required(state.doc, "doc");
        const { metrics, flags: realismFlags } = applyRealismChecks(required(state.metrics, "metrics"));
        const ruleFlags = buildRuleFlags({
            metrics,
            inputs: state.inputs,
            mapped,
            moat: state.moat,
            moatFailed: state.moatFailed,
            visionFailed: doc.visionAttempted && !doc.visionSucceeded,
            benchmarksUnavailable: state.benchmarksUnavailable,
        });
        const flags = [...realismFlags, ...ruleFlags];
        return {
            metrics,
            flags,
            trace: [traceEvent("flags", `${flags.length} rule flag(s) raised`, { categories: flags.map((f) => f.category) })],
        };
    };

    const narrate = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const mapped = required(state.mapped, "mapped");
        const metrics = required(state.metrics, "metrics");
        const ruleFlagCategories = state.flags.map((f) => f.category);
        const fallback = () => fallbackSummary(metrics, state.moat.types, state.flags);

        try {
            const { summary, extraFlags } = toNarrative(
                await steps.narrate({ input, currency: mapped.currency, metrics, pricing: mapped.pricing.value, moat: state.moat, ruleFlagCategories }),
                ruleFlagCategories,
            );
            return {
                summary: summary || fallback(),
                flags: [...state.flags, ...extraFlags],
                trace: [traceEvent("narrative", "Summary written", { extra_flags: extraFlags.map((f) => f.category) })],
            };
        } catch (err) {
            return {
                summary: fallback(),
                narrativeFailed: true,
                trace: [traceEvent("narrative", "Narrative failed; deterministic summary used", { error: errorMessage(err) })],
            };
        }
    };

    const assembleOutput = async (state: State): Promise<Update> => {
        const doc = required(state.doc, "doc");
        const mapped = required(state.mapped, "mapped");
        const metrics = required(state.metrics, "metrics");
        const moat = state.moat;
        const flags = sortFlags(state.flags);

        const pricingConfidence = mapped.pricing.value ? scoreConfidence("extracted", "text") : 0;
        const pricing = mapped.pricing.value
            ? {
                value: mapped.pricing.value,
                provenance: "extracted" as const,
                confidence: pricingConfidence,
                source: mapped.pricing.page !== null ? `Slide ${mapped.pricing.page}` : "deck (slide not identified)",
            }
            : { ...EMPTY_METRIC };

        const anyMissing = CORE_METRICS.some((k) => metrics[k].value === null) || !mapped.pricing.value;
        const confidence = rollupConfidence({
            cac: metrics.cac.confidence,
            ltv: metrics.ltv.confidence,
            payback_period_months: metrics.payback_period_months.confidence,
            gross_margin_pct: metrics.gross_margin_pct.confidence,
            pricing_strategy: pricingConfidence,
            moat_type: moat.confidence,
        });

        let sourceType = rollupSourceType([...CORE_METRICS.map((k) => metrics[k].provenance), pricing.provenance, moat.provenance]);
        // "verified" is only honest when nothing is missing and no high-severity problem was found.
        if (sourceType === "verified" && (anyMissing || flags.some((f) => f.severity === "HIGH"))) sourceType = "inferred";

        const visionFailed = doc.visionAttempted && !doc.visionSucceeded;
        const status = anyMissing || state.moatFailed || state.narrativeFailed || visionFailed ? "partial" : "success";

        const output = BusinessModelOutputSchema.parse({
            agent_name: AGENT_NAME,
            status,
            findings: {
                summary: state.summary,
                metrics: {
                    cac: metricOutput(metrics.cac),
                    ltv: metricOutput(metrics.ltv),
                    payback_period_months: metricOutput(metrics.payback_period_months),
                    gross_margin_pct: metricOutput(metrics.gross_margin_pct),
                    pricing_strategy: pricing,
                    moat_type: {
                        value: moat.types.length ? moat.types : null,
                        provenance: moat.provenance,
                        confidence: moat.confidence,
                        source: moat.source,
                    },
                },
                flags: flags.map(formatFlag),
            },
            confidence,
            source_type: sourceType,
            sources_used: [
                ...doc.sourcesUsed,
                "gemini-field-mapper",
                "unit-economics-chain",
                ...(CORE_METRICS.some((k) => metrics[k].provenance === "benchmarked") ? ["benchmark-dataset"] : []),
                ...(state.moatFailed ? [] : ["gemini-moat-classifier"]),
                ...(state.narrativeFailed ? [] : ["gemini-narrative"]),
            ],
            raw_trace_id: state.traceId,
        });

        const finalEvent = traceEvent("agent", "Run finished", { status, confidence, source_type: sourceType });
        await persistTrace(traceStore, state.traceId, [...state.trace, finalEvent]);
        return { output, trace: [finalEvent] };
    };

    const assembleFailed = async (state: State): Promise<Update> => {
        const reason = state.fatalError ?? "unknown error";
        const finalEvent = traceEvent("agent", "Run failed", { reason });
        await persistTrace(traceStore, state.traceId, [...state.trace, finalEvent]);
        return { output: failedOutput(state.traceId, reason), trace: [finalEvent] };
    };

    const continueOrFail = <N extends string>(next: N) => (state: State): N | "assembleFailed" =>
        state.fatalError ? "assembleFailed" : next;

    return new StateGraph(BusinessModelState)
        .addNode("validateInput", validateInput)
        .addNode("ingest", ingest)
        .addNode("mapFields", mapFields)
        .addNode("classifyMoat", classifyMoat)
        .addNode("joinExtraction", joinExtraction)
        .addNode("resolveUnitEconomics", resolveEconomics)
        .addNode("scoreAndFlag", scoreAndFlag)
        .addNode("narrate", narrate)
        .addNode("assembleOutput", assembleOutput)
        .addNode("assembleFailed", assembleFailed)
        .addEdge(START, "validateInput")
        .addConditionalEdges("validateInput", continueOrFail("ingest"), ["ingest", "assembleFailed"])
        // Field mapping and moat classification only need the normalized doc, so they run in parallel.
        .addConditionalEdges(
            "ingest",
            (state: State) => (state.fatalError ? "assembleFailed" : ["mapFields", "classifyMoat"]),
            ["mapFields", "classifyMoat", "assembleFailed"],
        )
        .addEdge(["mapFields", "classifyMoat"], "joinExtraction")
        .addConditionalEdges("joinExtraction", continueOrFail("resolveUnitEconomics"), ["resolveUnitEconomics", "assembleFailed"])
        .addEdge("resolveUnitEconomics", "scoreAndFlag")
        .addEdge("scoreAndFlag", "narrate")
        .addEdge("narrate", "assembleOutput")
        .addEdge("assembleOutput", END)
        .addEdge("assembleFailed", END)
        .compile({ name: "business_model_agent" });
}

/** Entry point for the orchestrator. Always resolves to a schema-valid output, even on failure. */
export async function runBusinessModelAgent(
    rawInput: unknown,
    options: BusinessModelAgentOptions = {},
): Promise<BusinessModelOutput> {
    const traceId = randomUUID();
    try {
        const graph = createBusinessModelGraph(options);
        const state = await graph.invoke({ rawInput, traceId });
        return required(state.output, "output");
    } catch (err) {
        // Only reached on an unexpected bug; node-level failures are already handled inside the graph.
        console.error("[BusinessModelAgent] Unexpected failure:", err);
        await persistTrace(options.traceStore ?? new FileTraceStore(), traceId, [
            traceEvent("agent", "Unexpected failure", { error: errorMessage(err) }),
        ]);
        return failedOutput(traceId, errorMessage(err));
    }
}
