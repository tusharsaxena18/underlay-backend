// HTTP interface of the AI Visibility Advisor (docs/Ai visibility advisor.md §7). Thin: it validates nothing itself,
// calls the advisor's entry points and maps their typed errors to status codes.
// No authentication yet: these routes must sit behind auth and per-startup access control before holding real founder data.
import { Router, type NextFunction, type Request, type Response } from "express";
import {
    AdvisorRequestError,
    createProgressReport,
    runVisibilityAdvisor,
    updateActionStatus,
    type AdvisorOptions,
} from "../agents/aiVisibility/advisor/advisorAgent";
import { createAdvisorDeps } from "../agents/aiVisibility/advisor/graph/deps";
import { consoleLogger } from "../agents/aiVisibility/graph/deps";
import { createDefaultAdvisorStores } from "../agents/aiVisibility/advisor/stores";
import { AdvisorInputSchema, type AdvisorErrorCode } from "../types/aiVisibilityAdvisor";

const STATUS: Record<AdvisorErrorCode, number> = { invalid_input: 400, not_found: 404, conflict: 409 };

type Handler = (req: Request, res: Response) => Promise<void>;

/**
 * @param getOptions resolves stores and settings on first use (the database connects after routes are mounted);
 *   tests pass in-memory stores.
 */
export function createAiVisibilityRouter(getOptions: () => Promise<AdvisorOptions> = createDefaultAdvisorStores): Router {
    let options: Promise<AdvisorOptions> | null = null;
    const resolve = (): Promise<AdvisorOptions> => {
        options ??= getOptions().catch((error: unknown) => {
            options = null; // let the next request retry, e.g. after the database comes back
            throw error;
        });
        return options;
    };
    // Tracking never drafts, so it skips creating an LLM client.
    const tracking = async () => createAdvisorDeps({ ...(await resolve()), draft: null });

    const router = Router();
    const route = (handler: Handler) => (req: Request, res: Response, next: NextFunction): void => {
        handler(req, res).catch(next);
    };
    const param = (req: Request, name: string): string => String(req.params[name] ?? "");

    router.post("/audits/:runId/advisor-plan", route(async (req, res) => {
        const runId = param(req, "runId");
        // The path names the run; a run_id in the body is ignored rather than allowed to disagree.
        const parsed = AdvisorInputSchema.safeParse({ ...(req.body ?? {}), run_id: runId });
        if (!parsed.success) throw new AdvisorRequestError("invalid_input", "Invalid advisor request.", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
        // Checked here so an unknown id is a 404 and does not leave a stored failed plan behind.
        if (!(await (await tracking()).visibilityStore.getRun(runId))) {
            throw new AdvisorRequestError("not_found", `No audit run ${runId}.`);
        }
        const plan = await runVisibilityAdvisor(parsed.data, await resolve());
        res.status(plan.status === "failed" ? 422 : 201).json(plan);
    }));

    router.get("/advisor-plans/:planId", route(async (req, res) => {
        const planId = param(req, "planId");
        const plan = await (await tracking()).advisorStore.getPlan(planId);
        if (!plan) throw new AdvisorRequestError("not_found", `No advisor plan ${planId}.`);
        res.json(plan);
    }));

    router.patch("/advisor-plans/:planId/actions/:actionId", route(async (req, res) => {
        res.json(await updateActionStatus(param(req, "planId"), param(req, "actionId"), req.body, await tracking()));
    }));

    router.post("/advisor-plans/:planId/progress", route(async (req, res) => {
        res.status(201).json(await createProgressReport(param(req, "planId"), req.body, await tracking()));
    }));

    router.get("/advisor-plans/:planId/progress/:followupRunId", route(async (req, res) => {
        const [planId, runId] = [param(req, "planId"), param(req, "followupRunId")];
        const report = await (await tracking()).advisorStore.getProgressReport(planId, runId);
        if (!report) throw new AdvisorRequestError("not_found", `No progress report for plan ${planId} against run ${runId}.`);
        res.json(report);
    }));

    // Expected errors carry their own message; anything else is logged and hidden, since it may hold internals.
    router.use((error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
        if (error instanceof AdvisorRequestError) {
            res.status(STATUS[error.code]).json({ error: { code: error.code, message: error.message, ...(error.issues.length > 0 ? { issues: error.issues } : {}) } });
            return;
        }
        const detail = { error: error instanceof Error ? error.message : String(error) };
        resolve().then(
            (opts) => (opts.logger ?? consoleLogger).error("ai visibility route failed", detail),
            () => consoleLogger.error("ai visibility route failed", detail),
        );
        res.status(500).json({ error: { code: "internal_error", message: "Something went wrong. Please try again later." } });
    });

    return router;
}
