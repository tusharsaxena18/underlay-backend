// src\agents\aiVisibility\graph\inputNodes.ts
// validate_input, load_config, generate_queries, consistency_audit.
import { deriveStartupId } from "../../../services/persistence/visibilityStore";
import { generateBattery, inputsHash, slug } from "../tools/generateQueries";
import { applyParaphrases } from "../tools/paraphrase";
import { fetchSurfaces, findConsistencyIssues, surfaceUrls } from "../tools/consistencyAudit";
import { validateStartupInput } from "../tools/validateStartupInput";
import { errorMessage, nodeLog, required } from "./context";
import type { AuditDeps } from "./deps";
import type { State, Update } from "./state";

export function createInputNodes(deps: AuditDeps) {
    const validateInput = async (state: State): Promise<Update> => {
        const raw = state.rawInput;
        const startupName = typeof raw === "object" && raw !== null && "startup_name" in raw ? String((raw as { startup_name?: unknown }).startup_name ?? "") : "";
        const result = validateStartupInput(raw);

        if (!result.valid) {
            const reason = `invalid input (${result.errors.join("; ")})`;
            return { startupName, fatalError: reason, callLog: [nodeLog(state.runId, "validate_input", { valid: false, errors: result.errors })] };
        }
        for (const warning of result.warnings.filter((w) => w.includes("deprecated"))) deps.logger.warn(warning, { run_id: state.runId });

        return {
            startupName: result.input?.startup_name ?? startupName,
            input: required(result.input, "validated input"),
            groundTruth: required(result.groundTruth, "ground truth"),
            groundTruthCompleteness: result.groundTruthCompleteness,
            limitations: result.warnings,
            callLog: [nodeLog(state.runId, "validate_input", { valid: true, missing_ground_truth: result.missingFields })],
        };
    };

    const loadConfig = async (state: State): Promise<Update> => ({
        config: deps.config,
        callLog: [nodeLog(state.runId, "load_config", {
            seed: deps.config.seed,
            battery: deps.config.battery,
            weights: deps.config.weights,
            budget: deps.config.budget,
            providers: deps.providers.map((p) => p.id),
        })],
    });

    const generateQueriesNode = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        if (deps.providers.length === 0) {
            return { fatalError: "no AI providers are configured (set GEMINI_KEY_1, or pass providers)", callLog: [nodeLog(state.runId, "generate_queries", { providers: 0 })] };
        }

        const startupId = deriveStartupId(input.startup_name);
        const hash = inputsHash(input);
        // A seed override changes the battery, so it is part of the key under which a stored query set is reused.
        const key = deps.config.seed ? `${hash}_${slug(deps.config.seed)}` : hash;
        const errors: Update["errors"] = [];

        try {
            const stored = await deps.store.getQuerySet(startupId, key);
            if (stored && stored.length > 0) {
                return { queries: stored, callLog: [nodeLog(state.runId, "generate_queries", { reused_query_set: true, queries: stored.length })] };
            }
        } catch (error) {
            errors.push({ node: "generate_queries", message: `could not read the stored query set: ${errorMessage(error)}` });
        }

        const battery = generateBattery(input, deps.config);
        let queries = battery.queries;
        let paraphraseDetail: Record<string, unknown> = { enabled: false };
        if (deps.paraphrase) {
            const outcome = await applyParaphrases(queries, input.startup_name, deps.paraphrase);
            queries = outcome.queries;
            paraphraseDetail = { enabled: true, paraphrased: outcome.paraphrased, rejected: outcome.rejected, failed_chunks: outcome.failed_chunks };
        }

        try {
            await deps.store.saveQuerySet(startupId, key, queries);
        } catch (error) {
            errors.push({ node: "generate_queries", message: `could not store the query set: ${errorMessage(error)}` });
        }
        return {
            queries,
            limitations: battery.limitations,
            errors,
            callLog: [nodeLog(state.runId, "generate_queries", { seed: battery.seed, queries: queries.length, paraphrase: paraphraseDetail })],
        };
    };

    const consistencyAudit = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const groundTruth = required(state.groundTruth, "ground truth");
        if (surfaceUrls(input).length === 0) {
            return {
                limitations: ["No public surfaces were provided, so the cross-surface consistency audit was skipped."],
                callLog: [nodeLog(state.runId, "consistency_audit", { skipped: true })],
            };
        }
        const { snapshots, errors } = await fetchSurfaces(input, deps.pageFetcher);
        const issues = findConsistencyIssues(snapshots, groundTruth, deps.config);
        return {
            surfaces: snapshots,
            consistencyIssues: issues,
            errors,
            callLog: [{
                ts: new Date().toISOString(),
                kind: "surface_fetch" as const,
                run_id: state.runId,
                detail: { surfaces: snapshots.map((s) => ({ surface: s.surface, url: s.url, reachable: s.reachable, error: s.error ?? null })), issues: issues.length },
            }],
        };
    };

    return { validateInput, loadConfig, generateQueriesNode, consistencyAudit };
}
