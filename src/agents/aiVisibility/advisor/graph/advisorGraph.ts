// The AI Visibility Advisor as a deterministic LangGraph. The only LLM step is draft_content, and it cannot change
// which actions are in the plan or their order:
//
//   validate_input -> load_run -> diagnose -> plan_actions -> draft_content -> build_plan -> persist_plan
//        \-- invalid --------\-- missing or failed run -----------------------/
import { END, START, StateGraph } from "@langchain/langgraph";
import type { AdvisorDeps } from "./deps";
import { createAdvisorNodes } from "./nodes";
import { AdvisorState, type AdvisorGraphState } from "./state";

export function createAdvisorGraph(deps: AdvisorDeps) {
    const nodes = createAdvisorNodes(deps);
    const stopOnFatal = (next: "load_run" | "diagnose") => (state: AdvisorGraphState): "build_plan" | typeof next =>
        (state.fatalError ? "build_plan" : next);

    return new StateGraph(AdvisorState)
        .addNode("validate_input", nodes.validateInput)
        .addNode("load_run", nodes.loadRun)
        .addNode("diagnose", nodes.diagnoseNode)
        .addNode("plan_actions", nodes.planActionsNode)
        .addNode("draft_content", nodes.draftContent)
        .addNode("build_plan", nodes.buildPlan)
        .addNode("persist_plan", nodes.persistPlan)
        .addEdge(START, "validate_input")
        .addConditionalEdges("validate_input", stopOnFatal("load_run"), ["load_run", "build_plan"])
        .addConditionalEdges("load_run", stopOnFatal("diagnose"), ["diagnose", "build_plan"])
        .addEdge("diagnose", "plan_actions")
        .addEdge("plan_actions", "draft_content")
        .addEdge("draft_content", "build_plan")
        .addEdge("build_plan", "persist_plan")
        .addEdge("persist_plan", END)
        .compile({ name: "ai_visibility_advisor" });
}
