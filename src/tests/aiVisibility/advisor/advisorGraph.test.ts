// The whole advisor graph, offline: from a stored audit to a stored, schema-valid plan.
import assert from "node:assert/strict";
import test from "node:test";
import { runVisibilityAdvisor, type AdvisorOptions } from "../../../agents/aiVisibility/advisor/advisorAgent";
import { runVisibilityAudit } from "../../../agents/aiVisibility/aiVisibilityAgent";
import { InMemoryAdvisorStore } from "../../../services/persistence/advisorStore";
import { InMemoryVisibilityStore, type StoredRun } from "../../../services/persistence/visibilityStore";
import { AdvisorPlanSchema, type AdvisorPlan, type DraftFn } from "../../../types/aiVisibilityAdvisor";
import { auditOptions, fakeProvider, FULL_INPUT } from "../harness";
import { auditOutput, storedRun } from "./fixtures";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function setup(run: StoredRun | null = storedRun(auditOutput({ discovery_mention_rate: 0.1, accuracy_score: 0.4 }))) {
    const visibilityStore = new InMemoryVisibilityStore();
    if (run) await visibilityStore.saveRun(run);
    const advisorStore = new InMemoryAdvisorStore();
    // draft: null keeps these tests offline whatever keys the environment holds; drafting has its own tests below.
    const options: AdvisorOptions = { visibilityStore, advisorStore, logger: quiet, now: () => new Date("2026-12-16T00:00:00.000Z"), draft: null };
    return { visibilityStore, advisorStore, options };
}

const valid = (plan: AdvisorPlan): AdvisorPlan => AdvisorPlanSchema.parse(plan);

test("end to end: a real offline audit with a wrong price and no discovery mentions yields an actionable, stored plan", async () => {
    const audit = auditOptions({ providers: [fakeProvider("gemini", { scenario: { mention: () => false, price: "$49 per month" } })] });
    const output = await runVisibilityAudit(FULL_INPUT, audit);
    assert.notEqual(output.status, "failed");

    const advisorStore = new InMemoryAdvisorStore();
    const plan = valid(await runVisibilityAdvisor({ run_id: output.run_id }, { visibilityStore: audit.store, advisorStore, logger: quiet, draft: null }));

    assert.equal(plan.status, "success", plan.limitations.join(" | "));
    assert.equal(plan.agent_name, "ai_visibility_advisor");
    assert.equal(plan.run_id, output.run_id);
    const types = plan.diagnoses.map((d) => d.type);
    assert.ok(types.includes("invisible_in_discovery") || types.includes("recognized_not_recommended"), types.join(", "));
    assert.ok(plan.diagnoses.some((d) => d.type === "wrong_facts" && d.affected_fields?.includes("pricing_model")), types.join(", "));
    assert.ok(plan.actions.length > 0);
    assert.ok(plan.actions.every((a) => a.diagnosis_ids.every((id) => plan.diagnoses.some((d) => d.diagnosis_id === id))), "every action cites a real diagnosis");
    assert.ok(plan.diagnoses.every((d) => d.evidence.length > 0), "every diagnosis carries evidence");
    assert.match(plan.headline, /Ledgerly/);
    assert.equal(plan.headline.match(/category and problem answers/g)?.length, 1, `the mention rate is stated once: ${plan.headline}`);

    assert.deepEqual(plan.baseline.models_measured, ["gemini"]);
    // The free open-weights models (gpt-oss, Qwen) joined KNOWN_MODELS, so a Gemini-only audit lists them as unmeasured too.
    assert.deepEqual(plan.not_measured.map((n) => n.model).sort(), ["chatgpt", "claude", "gpt_oss", "grok", "perplexity", "qwen"]);
    assert.ok(plan.next_check.after_days >= 60, "ungrounded measurement: wait for retraining");

    assert.deepEqual(await advisorStore.getPlan(plan.plan_id), plan, "the plan is stored as returned");
    const trace = await advisorStore.getTrace(plan.raw_trace_id);
    assert.ok(trace?.some((e) => e.detail.node === "diagnose"), "raw_trace_id resolves to the advisor's call log");
});

test("an unknown run id gives a failed plan with no actions", async () => {
    const { options } = await setup(null);
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_nope" }, options));
    assert.equal(plan.status, "failed");
    assert.deepEqual(plan.actions, []);
    assert.match(plan.limitations.join(" "), /run_nope/);
});

test("invalid input gives a failed plan, not an exception", async () => {
    const { options } = await setup();
    for (const input of [null, {}, { run_id: "" }, { run_id: "run_1", capacity_hours_per_week: -3 }]) {
        const plan = valid(await runVisibilityAdvisor(input, options));
        assert.equal(plan.status, "failed", JSON.stringify(input));
    }
});

test("a failed audit gives a failed plan whose single action is to re-run the audit", async () => {
    const { options } = await setup(storedRun(auditOutput({ status: "failed" })));
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "failed");
    assert.deepEqual(plan.actions.map((a) => a.action_id), ["a_rerun_audit"]);
    assert.deepEqual(plan.schedule.this_week, ["a_rerun_audit"]);
});

test("a healthy audit gives a successful plan with no actions and says so", async () => {
    const { options } = await setup(storedRun(auditOutput()));
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "success");
    assert.deepEqual(plan.actions, []);
    assert.match(plan.headline, /no issues/i);
});

test("a store that cannot read parsed results still yields a plan, marked partial", async () => {
    const { visibilityStore, options } = await setup();
    visibilityStore.getParsedResults = async () => { throw new Error("disk on fire"); };
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "partial");
    assert.ok(plan.actions.length > 0);
    assert.match(plan.limitations.join(" "), /disk on fire/);
});

test("a store that cannot load the run gives a failed plan, never a throw", async () => {
    const { visibilityStore, options } = await setup();
    visibilityStore.getRun = async () => { throw new Error("connection refused"); };
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "failed");
    assert.match(plan.limitations.join(" "), /connection refused/);
});

test("a plan that cannot be saved is returned as partial with the reason", async () => {
    const { advisorStore, options } = await setup();
    advisorStore.savePlan = async () => { throw new Error("read-only"); };
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "partial");
    assert.match(plan.limitations.join(" "), /read-only/);
});

test("a previous plan for the same startup carries statuses over; one for another startup is ignored", async () => {
    const { advisorStore, options } = await setup();
    const first = await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, planId: "plan_1" });
    const target = first.actions[0];
    assert.ok(target);
    await advisorStore.savePlan({ ...first, actions: first.actions.map((a) => (a.action_id === target.action_id ? { ...a, status: "not_applicable" as const } : a)) });

    const second = await runVisibilityAdvisor({ run_id: "run_1", previous_plan_id: "plan_1" }, { ...options, planId: "plan_2" });
    assert.equal(second.actions.find((a) => a.action_id === target.action_id)?.status, "not_applicable");

    await advisorStore.savePlan({ ...first, plan_id: "plan_other", startup_name: "Someone Else" });
    const third = await runVisibilityAdvisor({ run_id: "run_1", previous_plan_id: "plan_other" }, { ...options, planId: "plan_3" });
    assert.ok(third.actions.every((a) => a.status === "todo"));
    assert.match(third.limitations.join(" "), /different startup/i);
});

test("a fixed plan id and clock make the plan reproducible", async () => {
    const { options } = await setup();
    const a = await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, planId: "plan_x" });
    const b = await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, planId: "plan_x" });
    assert.deepEqual(a, b);
    assert.equal(a.generated_at, "2026-12-16T00:00:00.000Z");
});

// ---------------------------------------------------------------- Phase 2: LLM drafts

const factOnlyDrafter = (calls: string[] = []): DraftFn => async (request) => {
    calls.push(request.action_id);
    const facts = request.facts.map((f) => `${f.field.replace(/_/g, " ")}: ${f.value}.`).join(" ");
    const heading = request.competitor ? `${request.startup_name} vs ${request.competitor}` : "Overview";
    return { sections: [{ heading, body: facts, bullets: [] }, ...request.questions.map((q) => ({ heading: q, body: `${request.startup_name} can help.`, bullets: [] }))], facts_used: request.facts.slice(0, 1) };
};

test("with a drafting model, eligible actions carry validated LLM drafts in the stored plan", async () => {
    const { advisorStore, options } = await setup(storedRun(auditOutput({
        accuracy_score: 0.4,
        findings: { accuracy_diff: [{ model: "gemini", field: "pricing_model", verdict: "incorrect", claimed: "free", truth: "Subscription, $19 per month", query_id: "dir_01", response_id: "r1", method: "structured" }] },
    })));
    const calls: string[] = [];
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, draft: factOnlyDrafter(calls) }));
    assert.equal(plan.status, "success", plan.limitations.join(" | "));
    const llm = plan.actions.filter((a) => a.draft?.generated_by === "llm");
    assert.ok(llm.length > 0 && calls.length === llm.length, `calls ${calls.join(", ")}`);
    assert.deepEqual((await advisorStore.getPlan(plan.plan_id))?.actions, plan.actions);
});

test("drafts can be turned off per request, and then no model call is made", async () => {
    const { options } = await setup();
    const calls: string[] = [];
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1", drafts: false }, { ...options, draft: factOnlyDrafter(calls) }));
    assert.equal(plan.status, "success");
    assert.deepEqual(calls, []);
    assert.ok(plan.actions.every((a) => a.draft?.generated_by !== "llm"));
});

test("a drafting model that fails leaves a partial plan with every action intact", async () => {
    const { options } = await setup();
    const withoutDrafts = await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, planId: "p_a" });
    const failing: DraftFn = async () => { throw new Error("quota exhausted"); };
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, { ...options, planId: "p_b", draft: failing }));
    assert.equal(plan.status, "partial");
    assert.deepEqual(plan.actions.map((a) => a.action_id), withoutDrafts.actions.map((a) => a.action_id));
    assert.match(plan.limitations.join(" "), /quota exhausted/);
});

test("without a drafting model the plan still succeeds and says drafts were skipped", async () => {
    const { options } = await setup();
    const plan = valid(await runVisibilityAdvisor({ run_id: "run_1" }, options));
    assert.equal(plan.status, "success");
    assert.match(plan.limitations.join(" "), /no AI model/i);
});
