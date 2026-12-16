// The advisor's HTTP interface, exercised over a real socket with in-memory stores (Node's fetch, no extra dependency).
import assert from "node:assert/strict";
import fs from "fs/promises";
import type { AddressInfo } from "node:net";
import os from "os";
import path from "path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import express from "express";
import type { AdvisorOptions } from "../../../agents/aiVisibility/advisor/advisorAgent";
import { InMemoryAdvisorStore } from "../../../services/persistence/advisorStore";
import { InMemoryVisibilityStore } from "../../../services/persistence/visibilityStore";
import { createAiVisibilityRouter } from "../../../routes/aiVisibilityRoutes";
import { AdvisorPlanSchema, ProgressReportSchema, type AdvisorPlan } from "../../../types/aiVisibilityAdvisor";
import { auditOutput, storedRun } from "./fixtures";
import { actionFor, baselineOutput, followupOutput, followupRun, parsedFor, quiet, rawFor } from "./progressFixtures";

type Call = (method: string, url: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;

async function serve(app: express.Express): Promise<{ call: Call; close: () => Promise<void> }> {
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call: Call = async (method, url, body) => {
        const response = await fetch(`${base}${url}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
    return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function setup(extra: Partial<AdvisorOptions> = {}) {
    const visibilityStore = new InMemoryVisibilityStore();
    await visibilityStore.saveRun(storedRun(baselineOutput()));
    await visibilityStore.saveParsedResults("run_1", parsedFor([]));
    await visibilityStore.saveRawResponses("run_1", rawFor("run_1", "v1"));
    await visibilityStore.saveRun(followupRun(followupOutput("run_2", "2026-12-20T00:00:00.000Z"), { run_timestamp: "2026-12-20T00:00:00.000Z" }));
    await visibilityStore.saveParsedResults("run_2", parsedFor(["cat_01"]));
    await visibilityStore.saveRawResponses("run_2", rawFor("run_2", "v1"));
    const advisorStore = new InMemoryAdvisorStore();
    const options: AdvisorOptions = { visibilityStore, advisorStore, logger: quiet, draft: null, now: () => new Date("2026-12-21T00:00:00.000Z"), ...extra };

    const app = express();
    app.use(express.json());
    app.use("/api/ai-visibility", createAiVisibilityRouter(async () => options));
    return { ...(await serve(app)), visibilityStore, advisorStore };
}

const errorCode = (json: Record<string, unknown>): unknown => (json.error as { code?: unknown } | undefined)?.code;

test("create a plan for an audit, then read it back", async () => {
    const { call, close, advisorStore } = await setup();
    try {
        const created = await call("POST", "/api/ai-visibility/audits/run_1/advisor-plan", { capacity_hours_per_week: 3, drafts: false });
        assert.equal(created.status, 201);
        const plan = AdvisorPlanSchema.parse(created.json);
        assert.equal(plan.run_id, "run_1", "the run id comes from the path");
        assert.deepEqual(await advisorStore.getPlan(plan.plan_id), plan);

        const read = await call("GET", `/api/ai-visibility/advisor-plans/${plan.plan_id}`);
        assert.equal(read.status, 200);
        assert.deepEqual(read.json, plan);

        const noBody = await call("POST", "/api/ai-visibility/audits/run_1/advisor-plan");
        assert.equal(noBody.status, 201, "founder context is optional");
    } finally {
        await close();
    }
});

test("plan creation rejects bad context and unknown runs without storing anything", async () => {
    const { call, close, advisorStore } = await setup();
    try {
        const bad = await call("POST", "/api/ai-visibility/audits/run_1/advisor-plan", { capacity_hours_per_week: -1, exclusions: ["nope"] });
        assert.equal(bad.status, 400);
        assert.equal(errorCode(bad.json), "invalid_input");
        assert.ok(Array.isArray((bad.json.error as { issues?: unknown }).issues));

        const missing = await call("POST", "/api/ai-visibility/audits/run_nope/advisor-plan", {});
        assert.equal(missing.status, 404);
        assert.match(JSON.stringify(missing.json), /run_nope/);
        assert.equal(advisorStore.plans.size, 0);

        const unknownPlan = await call("GET", "/api/ai-visibility/advisor-plans/plan_nope");
        assert.equal(unknownPlan.status, 404);
        assert.equal(errorCode(unknownPlan.json), "not_found");
    } finally {
        await close();
    }
});

test("a failed audit yields a stored failed plan with status 422", async () => {
    const { call, close, visibilityStore } = await setup();
    try {
        await visibilityStore.saveRun({ ...storedRun({ ...auditOutput({ status: "failed" }), run_id: "run_bad" }), run_id: "run_bad" });
        const response = await call("POST", "/api/ai-visibility/audits/run_bad/advisor-plan", {});
        assert.equal(response.status, 422);
        assert.equal(AdvisorPlanSchema.parse(response.json).status, "failed");
    } finally {
        await close();
    }
});

test("update an action's status, then build and read a progress report", async () => {
    const { call, close } = await setup();
    try {
        const plan = (await call("POST", "/api/ai-visibility/audits/run_1/advisor-plan", {})).json as unknown as AdvisorPlan;
        const id = actionFor(plan, "accuracy_diff.pricing_model").action_id;
        const actionUrl = `/api/ai-visibility/advisor-plans/${plan.plan_id}/actions/${id}`;

        const patched = await call("PATCH", actionUrl, { status: "done", note: "updated G2" });
        assert.equal(patched.status, 200);
        assert.equal(AdvisorPlanSchema.parse(patched.json).actions.find((a) => a.action_id === id)?.status, "done");
        const reread = (await call("GET", `/api/ai-visibility/advisor-plans/${plan.plan_id}`)).json as unknown as AdvisorPlan;
        assert.equal(reread.actions.find((a) => a.action_id === id)?.status, "done", "GET returns current statuses");

        assert.equal((await call("PATCH", actionUrl, { status: "finished" })).status, 400);
        assert.equal((await call("PATCH", `/api/ai-visibility/advisor-plans/${plan.plan_id}/actions/a_nope`, { status: "done" })).status, 404);

        const progressUrl = `/api/ai-visibility/advisor-plans/${plan.plan_id}/progress`;
        const created = await call("POST", progressUrl, { followup_run_id: "run_2" });
        assert.equal(created.status, 201);
        const report = ProgressReportSchema.parse(created.json);
        assert.equal(report.actions.find((a) => a.action_id === id)?.outcome, "improved");

        const read = await call("GET", `${progressUrl}/run_2`);
        assert.equal(read.status, 200);
        assert.deepEqual(read.json, report);
        assert.equal((await call("GET", `${progressUrl}/run_9`)).status, 404);

        assert.equal((await call("POST", progressUrl, {})).status, 400);
        assert.equal((await call("POST", progressUrl, { followup_run_id: "run_nope" })).status, 404);
        const conflict = await call("POST", progressUrl, { followup_run_id: "run_1" });
        assert.equal(conflict.status, 400, "the baseline run cannot be its own follow-up");
    } finally {
        await close();
    }
});

test("a follow-up from before the baseline is a conflict (409)", async () => {
    const { call, close, visibilityStore } = await setup();
    try {
        await visibilityStore.saveRun(followupRun(followupOutput("run_old", "2026-11-01T00:00:00.000Z"), { run_timestamp: "2026-11-01T00:00:00.000Z" }));
        const plan = (await call("POST", "/api/ai-visibility/audits/run_1/advisor-plan", {})).json as unknown as AdvisorPlan;
        const response = await call("POST", `/api/ai-visibility/advisor-plans/${plan.plan_id}/progress`, { followup_run_id: "run_old" });
        assert.equal(response.status, 409);
        assert.equal(errorCode(response.json), "conflict");
    } finally {
        await close();
    }
});

test("an unexpected failure returns a generic 500 without internal details", async () => {
    const advisorStore = new InMemoryAdvisorStore();
    advisorStore.getPlan = async () => { throw new Error("connection string mongodb://user:secret@host"); };
    const errors: string[] = [];
    const { call, close } = await setup({ advisorStore, logger: { ...quiet, error: (message: string) => { errors.push(message); } } });
    try {
        const response = await call("GET", "/api/ai-visibility/advisor-plans/plan_x");
        assert.equal(response.status, 500);
        assert.equal(errorCode(response.json), "internal_error");
        assert.doesNotMatch(JSON.stringify(response.json), /secret/);
        assert.equal(errors.length, 1, "the failure is logged");
    } finally {
        await close();
    }
});

test("the main router mounts the advisor routes under /api/ai-visibility", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-routes-"));
    const saved = { advisor: process.env.AI_VISIBILITY_ADVISOR_DIR, audit: process.env.AI_VISIBILITY_DIR, mongo: process.env.MONGO_URI };
    process.env.AI_VISIBILITY_ADVISOR_DIR = path.join(dir, "advisor");
    process.env.AI_VISIBILITY_DIR = path.join(dir, "audit");
    delete process.env.MONGO_URI;
    const { default: mainRouter } = await import("../../../routes/mainRoutes");
    const app = express();
    app.use(express.json());
    app.use("/api", mainRouter);
    const { call, close } = await serve(app);
    try {
        const response = await call("GET", "/api/ai-visibility/advisor-plans/plan_nope");
        assert.equal(response.status, 404);
        assert.equal(errorCode(response.json), "not_found");
    } finally {
        await close();
        for (const [key, value] of [["AI_VISIBILITY_ADVISOR_DIR", saved.advisor], ["AI_VISIBILITY_DIR", saved.audit], ["MONGO_URI", saved.mongo]] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("importing the routes or the research CLI does not load .env (tests would otherwise reach a real database)", () => {
    // A fresh process, so this file's own imports cannot hide the side effect behind the module cache.
    const script = [
        'require("./src/routes/mainRoutes");',
        'require("./src/agents/aiVisibility/advisor/exportResearch");',
        'process.stdout.write(JSON.stringify({ mongo: Boolean(process.env.MONGO_URI), gemini: Object.keys(process.env).some((k) => k.startsWith("GEMINI_KEY_")) }));',
    ].join("\n");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "MONGO_URI" && !key.startsWith("GEMINI_KEY_")));
    const out = execFileSync(process.execPath, ["--require", "ts-node/register", "-e", script], { cwd: process.cwd(), env, encoding: "utf-8" });
    assert.deepEqual(JSON.parse(out.slice(out.lastIndexOf("{"))), { mongo: false, gemini: false });
});
