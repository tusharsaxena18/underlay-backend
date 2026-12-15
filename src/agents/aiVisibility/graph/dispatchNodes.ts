// src\agents\aiVisibility\graph\dispatchNodes.ts
// dispatch_provider (one branch per provider), parse_responses, escalate_parse and the routing after parsing.
import type { CallLogEntry, ParsedResponse, RawResponse } from "../../../types/aiVisibility";
import { dispatchProvider } from "../tools/executeAIQueries";
import { applyEscalation } from "../tools/parsing/escalation";
import { markUndetermined, needsEscalation, parseResponse } from "../tools/parsing/parseResponse";
import { errorMessage, nodeLog, required, startupParseContext, type RunRegistry } from "./context";
import type { AuditDeps } from "./deps";
import type { DispatchArg, State, Update } from "./state";

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index] as T);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

export function createDispatchNodes(deps: AuditDeps, registry: RunRegistry) {
    /**
     * One fan-out branch. A provider outage stays inside its branch: this node catches everything, records it in
     * `errors`, and returns whatever partial results it has. It never raises into the graph.
     */
    const dispatchProviderNode = async (arg: DispatchArg): Promise<Update> => {
        const client = deps.providers.find((p) => p.id === arg.provider);
        if (!client) {
            return { errors: [{ node: "dispatch_provider", provider: arg.provider, message: "provider is not configured" }] };
        }
        const log: CallLogEntry[] = [];
        try {
            const result = await dispatchProvider(client, arg.queries, {
                runId: arg.runId,
                config: deps.config,
                runtime: registry.runtime(client.id),
                budget: registry.budget(arg.runId),
                runCache: registry.runCache(arg.runId),
                crossRunCache: deps.crossRunCache,
                now: deps.now,
                sleep: deps.sleep,
                random: deps.random,
                log: (entry) => log.push(entry),
            });
            return { rawResponses: result.responses, providerStats: [result.stats], errors: result.errors, callLog: log };
        } catch (error) {
            return {
                providerStats: [{ provider: client.id, attempted: 0, succeeded: 0, failed: 0, skipped: 0, cached: 0 }],
                errors: [{ node: "dispatch_provider", provider: client.id, message: errorMessage(error) }],
                callLog: log,
            };
        }
    };

    const parseResponses = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const groundTruth = required(state.groundTruth, "ground truth");
        const context = startupParseContext(input, groundTruth, deps.config);
        const threshold = deps.config.parse.escalation_threshold;

        let parsed = state.rawResponses.filter((r) => r.status === "success").map((raw) => parseResponse(raw, context));
        // Without a model to re-read ambiguous answers, they are excluded rather than guessed at.
        if (!deps.escalate) {
            parsed = parsed.map((p) => (needsEscalation(p, threshold) ? markUndetermined({ ...p, escalations: 1 }, "no model available to re-read this answer") : p));
        }

        const budget = registry.budget(state.runId).stats;
        const succeeded = state.providerStats.reduce((n, s) => n + s.succeeded, 0);
        return {
            parsed,
            budget: { cost_usd: budget.cost_usd, cap_hit: budget.cap_hit, skipped: budget.skipped },
            ...(succeeded === 0 ? { fatalError: "no model returned a usable answer" } : {}),
            callLog: [nodeLog(state.runId, "parse_responses", {
                parsed: parsed.length,
                needing_escalation: parsed.filter((p) => needsEscalation(p, threshold)).length,
                mean_parse_confidence: parsed.length ? Number((parsed.reduce((n, p) => n + p.parse_confidence, 0) / parsed.length).toFixed(3)) : 0,
            })],
        };
    };

    /** Each ambiguous response gets exactly one LLM re-read. This is a conditional edge, never a loop back to parsing. */
    const escalateParse = async (state: State): Promise<Update> => {
        const input = required(state.input, "input");
        const groundTruth = required(state.groundTruth, "ground truth");
        const escalate = required(deps.escalate, "escalation model");
        const context = startupParseContext(input, groundTruth, deps.config);
        const threshold = deps.config.parse.escalation_threshold;
        const rawById = new Map<string, RawResponse>(state.rawResponses.map((r) => [r.response_id, r]));
        const budget = registry.budget(state.runId);
        const pending = state.parsed.filter((p) => needsEscalation(p, threshold));
        const log: CallLogEntry[] = [];

        const resolved = await mapPool(pending, deps.config.parse.escalation_concurrency, async (parsed): Promise<ParsedResponse> => {
            const raw = rawById.get(parsed.response_id);
            const marked = { ...parsed, escalations: 1 };
            if (!raw) return markUndetermined(marked, "the raw response is missing");
            if (!budget.reserve(0)) return markUndetermined(marked, "escalation skipped: run cost cap reached");

            try {
                const output = await escalate({
                    subject: input.startup_name,
                    responseText: raw.response_text ?? "",
                    category: input.category,
                    productDescription: groundTruth.product_description,
                });
                const result = applyEscalation(parsed, raw, output, context, deps.config);
                log.push({ ts: new Date().toISOString(), kind: "escalation", run_id: state.runId, detail: { response_id: parsed.response_id, outcome: result.status, about_subject: output.about_subject } });
                return result;
            } catch (error) {
                log.push({ ts: new Date().toISOString(), kind: "escalation", run_id: state.runId, detail: { response_id: parsed.response_id, outcome: "failed", error: errorMessage(error) } });
                return markUndetermined(marked, `LLM re-read failed: ${errorMessage(error)}`);
            }
        });

        const byId = new Map(resolved.map((p) => [p.response_id, p]));
        const stats = budget.stats;
        return {
            parsed: state.parsed.map((p) => byId.get(p.response_id) ?? p),
            escalations: pending.length,
            budget: { cost_usd: stats.cost_usd, cap_hit: stats.cap_hit, skipped: stats.skipped },
            callLog: log,
        };
    };

    const routeAfterParse = (state: State): "build_output" | "escalate_parse" | "cross_reference" => {
        if (state.fatalError) return "build_output";
        const threshold = deps.config.parse.escalation_threshold;
        return state.parsed.some((p) => needsEscalation(p, threshold)) ? "escalate_parse" : "cross_reference";
    };

    return { dispatchProviderNode, parseResponses, escalateParse, routeAfterParse };
}
