// src\agents\aiVisibility\graph\auditGraph.ts
// The AI Visibility audit as a deterministic LangGraph: a fixed pipeline with exactly one conditional re-read of an
// ambiguous answer. No node asks an LLM what runs next, and there is no loop.
//
//   validate_input -> load_config -> generate_queries --Send per provider--> dispatch_provider -> parse_responses
//     -> (escalate_parse) -> cross_reference -> knowledge_cutoff -> source_trace --\
//   load_config -> consistency_audit ---------------------------------------------- join -> score_core
//     -> competitive_benchmark -> rescore_fairness -> recommend -> build_output -> persist_longitudinal
import { END, Send, START, StateGraph } from "@langchain/langgraph";
import { createAnalysisNodes } from "./analysisNodes";
import { RunRegistry } from "./context";
import type { AuditDeps } from "./deps";
import { createDispatchNodes } from "./dispatchNodes";
import { createInputNodes } from "./inputNodes";
import { createOutputNodes } from "./outputNodes";
import { AuditState, type DispatchArg, type State } from "./state";

export function createAuditGraph(deps: AuditDeps) {
    const registry = new RunRegistry(deps);
    const input = createInputNodes(deps);
    const dispatch = createDispatchNodes(deps, registry);
    const analysis = createAnalysisNodes(deps);
    const output = createOutputNodes(deps);

    const afterValidate = (state: State): "load_config" | "build_output" => (state.fatalError ? "build_output" : "load_config");

    /** Fan-out: one branch per provider, so an outage in one provider is confined to its own branch. */
    const afterQueries = (state: State): Send[] | "build_output" => {
        if (state.fatalError || state.queries.length === 0) return "build_output";
        return deps.providers.map((provider): Send => {
            const arg: DispatchArg = { provider: provider.id, runId: state.runId, queries: state.queries };
            return new Send("dispatch_provider", arg);
        });
    };

    const builder = new StateGraph(AuditState)
        .addNode("validate_input", input.validateInput)
        .addNode("load_config", input.loadConfig)
        .addNode("generate_queries", input.generateQueriesNode)
        .addNode("consistency_audit", input.consistencyAudit)
        .addNode("dispatch_provider", dispatch.dispatchProviderNode)
        .addNode("parse_responses", dispatch.parseResponses)
        .addNode("escalate_parse", dispatch.escalateParse)
        .addNode("cross_reference", analysis.crossReference)
        .addNode("knowledge_cutoff", analysis.knowledgeCutoff)
        .addNode("source_trace", analysis.sourceTrace)
        .addNode("score_core", analysis.scoreCore)
        .addNode("competitive_benchmark", analysis.competitiveBenchmark)
        .addNode("rescore_fairness", analysis.rescoreFairness)
        .addNode("recommend", analysis.recommend)
        .addNode("build_output", output.buildOutput)
        .addNode("persist_longitudinal", output.persistLongitudinal)
        .addEdge(START, "validate_input")
        .addConditionalEdges("validate_input", afterValidate, ["load_config", "build_output"])
        .addEdge("load_config", "generate_queries")
        // The consistency audit is its own data pull and runs in parallel with the whole query pipeline.
        .addEdge("load_config", "consistency_audit")
        .addConditionalEdges("generate_queries", afterQueries, ["dispatch_provider", "build_output"])
        .addEdge("dispatch_provider", "parse_responses")
        .addConditionalEdges("parse_responses", dispatch.routeAfterParse, ["escalate_parse", "cross_reference", "build_output"])
        .addEdge("escalate_parse", "cross_reference")
        .addEdge("cross_reference", "knowledge_cutoff")
        .addEdge("knowledge_cutoff", "source_trace")
        .addEdge(["source_trace", "consistency_audit"], "score_core")
        .addEdge("score_core", "competitive_benchmark")
        .addEdge("competitive_benchmark", "rescore_fairness")
        .addEdge("rescore_fairness", "recommend")
        .addEdge("recommend", "build_output")
        .addEdge("build_output", "persist_longitudinal")
        .addEdge("persist_longitudinal", END);

    return builder.compile({ name: "ai_visibility_audit", ...(deps.checkpointer ? { checkpointer: deps.checkpointer } : {}) });
}
