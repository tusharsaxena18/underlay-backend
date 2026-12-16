// Node implementations for the advisor graph. Store reads are the only I/O before persist_plan; a failed read that the
// plan can do without is recorded as an error (plan becomes partial), never thrown.
import type { StoredRun } from "../../../../services/persistence/visibilityStore";
import type { ParsedResponse, RunError, VisibilityQuery } from "../../../../types/aiVisibility";
import { AdvisorInputSchema, type AdvisorPlan } from "../../../../types/aiVisibilityAdvisor";
import { errorMessage, nodeLog } from "../../graph/context";
import { diagnose } from "../tools/diagnose";
import { planActions } from "../tools/planActions";
import { draftActions } from "../tools/drafts";
import { assemblePlan, failedPlan } from "../tools/buildPlan";
import type { AdvisorDeps } from "./deps";
import type { AdvisorGraphState as State, AdvisorGraphUpdate as Update } from "./state";

export function createAdvisorNodes(deps: AdvisorDeps) {
    const log = (state: State, node: string, detail: Record<string, unknown> = {}) => [nodeLog(state.planId, node, detail)];

    const validateInput = async (state: State): Promise<Update> => {
        const parsed = AdvisorInputSchema.safeParse(state.rawInput);
        if (!parsed.success) {
            const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
            return { fatalError: `invalid advisor input (${issues})`, callLog: log(state, "validate_input", { valid: false }) };
        }
        return { input: parsed.data, callLog: log(state, "validate_input", { valid: true }) };
    };

    const loadRun = async (state: State): Promise<Update> => {
        const input = state.input;
        if (!input) return { fatalError: "advisor input missing" };

        let run: StoredRun | null;
        try {
            run = await deps.visibilityStore.getRun(input.run_id);
        } catch (error) {
            return { fatalError: `could not load audit run "${input.run_id}" (${errorMessage(error)})`, callLog: log(state, "load_run", { found: false }) };
        }
        if (!run) return { fatalError: `audit run "${input.run_id}" was not found`, callLog: log(state, "load_run", { found: false }) };
        if (run.output.status === "failed") {
            return { run, fatalError: `the audit run "${input.run_id}" failed`, callLog: log(state, "load_run", { found: true, audit_status: "failed" }) };
        }

        const errors: RunError[] = [];
        const limitations: string[] = [];
        let parsed: ParsedResponse[] = [];
        let queries: VisibilityQuery[] = [];
        let previousPlan: AdvisorPlan | null = null;

        try {
            const stored = await deps.visibilityStore.getParsedResults(run.run_id);
            if (stored) parsed = stored;
            else limitations.push("No parsed answers were stored for this audit, so the framing check was skipped.");
        } catch (error) {
            errors.push({ node: "load_run", message: `parsed answers could not be loaded (${errorMessage(error)})` });
            limitations.push(`Parsed answers could not be loaded (${errorMessage(error)}), so the framing check was skipped.`);
        }

        // Query text only makes evidence readable; without it, evidence still names the query id.
        try {
            queries = (await deps.visibilityStore.getQuerySet(run.startup_id, run.inputs_hash)) ?? [];
        } catch (error) {
            limitations.push(`The audit's query texts could not be loaded (${errorMessage(error)}); evidence shows query ids only.`);
        }

        if (input.previous_plan_id) {
            try {
                const previous = await deps.advisorStore.getPlan(input.previous_plan_id);
                if (!previous) limitations.push(`Previous plan "${input.previous_plan_id}" was not found, so no statuses were carried over.`);
                else if (previous.startup_name !== run.startup_name) limitations.push(`Previous plan "${input.previous_plan_id}" belongs to a different startup and was ignored.`);
                else previousPlan = previous;
            } catch (error) {
                errors.push({ node: "load_run", message: `previous plan could not be loaded (${errorMessage(error)})` });
                limitations.push(`Previous plan "${input.previous_plan_id}" could not be loaded (${errorMessage(error)}), so no statuses were carried over.`);
            }
        }

        return {
            run, parsed, queries, previousPlan, errors, limitations,
            callLog: log(state, "load_run", { found: true, parsed: parsed.length, queries: queries.length }),
        };
    };

    const diagnoseNode = async (state: State): Promise<Update> => {
        const run = state.run;
        if (!run) return { fatalError: "audit run missing" };
        const diagnoses = diagnose({ output: run.output, parsed: state.parsed, queries: state.queries, config: deps.config });
        return { diagnoses, callLog: log(state, "diagnose", { diagnoses: diagnoses.map((d) => d.diagnosis_id) }) };
    };

    const planActionsNode = async (state: State): Promise<Update> => {
        const run = state.run;
        const input = state.input;
        if (!run || !input) return { fatalError: "audit run missing" };
        const result = planActions({
            diagnoses: state.diagnoses,
            output: run.output,
            inputSnapshot: run.input_snapshot,
            queries: state.queries,
            context: input,
            previousPlan: state.previousPlan,
            config: deps.config,
        });
        return {
            actions: result.actions,
            schedule: result.schedule,
            limitations: result.limitations,
            callLog: log(state, "plan_actions", { actions: result.actions.map((a) => a.action_id) }),
        };
    };

    /** LLM drafts for the planned actions. Never fatal: a failed draft leaves its action without one. */
    const draftContent = async (state: State): Promise<Update> => {
        const run = state.run;
        if (!run || state.actions.length === 0) return {};
        if (state.input?.drafts === false || !deps.config.drafts.enabled) {
            return { callLog: log(state, "draft_content", { skipped: "turned off" }) };
        }
        if (!deps.draft) {
            return {
                limitations: ["No AI model is configured (set GEMINI_KEY_1), so only deterministic drafts were added."],
                callLog: log(state, "draft_content", { skipped: "no model" }),
            };
        }
        const result = await draftActions({ actions: state.actions, inputSnapshot: run.input_snapshot, queries: state.queries, draft: deps.draft, config: deps.config });
        return {
            actions: result.actions,
            limitations: result.limitations,
            errors: result.errors,
            callLog: log(state, "draft_content", {
                calls: result.calls,
                drafted: result.actions.filter((a) => a.draft?.generated_by === "llm").map((a) => a.action_id),
            }),
        };
    };

    const buildPlan = async (state: State): Promise<Update> => {
        const run = state.run;
        if (state.fatalError || !run) {
            const plan = failedPlan({
                planId: state.planId,
                generatedAt: state.generatedAt,
                reason: state.fatalError ?? "audit run missing",
                runId: state.input?.run_id ?? "",
                output: run?.output ?? null,
                limitations: state.limitations,
            });
            return { plan, callLog: log(state, "build_plan", { status: plan.status }) };
        }
        const plan = assemblePlan({
            planId: state.planId,
            generatedAt: state.generatedAt,
            output: run.output,
            diagnoses: state.diagnoses,
            actions: state.actions,
            schedule: state.schedule,
            limitations: state.limitations,
            hadErrors: state.errors.length > 0,
            config: deps.config,
        });
        return { plan, callLog: log(state, "build_plan", { status: plan.status }) };
    };

    /** Saves the plan and its call log so `raw_trace_id` resolves. A failed save is reported in the plan, never hidden. */
    const persistPlan = async (state: State): Promise<Update> => {
        const plan = state.plan;
        if (!plan) return {};
        try {
            await deps.advisorStore.savePlan(plan);
            await deps.advisorStore.saveTrace(plan.plan_id, [...state.callLog, ...log(state, "persist_plan", { status: plan.status })]);
            return {};
        } catch (error) {
            const message = `The plan could not be saved (${errorMessage(error)}), so it cannot be used as a previous plan later.`;
            deps.logger.error("persisting the advisor plan failed", { plan_id: plan.plan_id, error: errorMessage(error) });
            return {
                plan: { ...plan, status: plan.status === "failed" ? "failed" : "partial", limitations: [...plan.limitations, message] },
                errors: [{ node: "persist_plan", message }],
            };
        }
    };

    return { validateInput, loadRun, diagnoseNode, planActionsNode, draftContent, buildPlan, persistPlan };
}
