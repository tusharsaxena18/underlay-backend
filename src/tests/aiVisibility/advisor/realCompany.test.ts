// Regression from a real run (Canva, 2026-12-16): a market leader that every answer mentions. Its plan should hold only
// the real problem (outdated pricing) and not the noise the first version produced: paraphrased descriptions flagged as
// wrong facts, a bot-protected website reported as unreadable, and a comparison page against a competitor it beats.
import assert from "node:assert/strict";
import test from "node:test";
import { runVisibilityAdvisor } from "../../../agents/aiVisibility/advisor/advisorAgent";
import { InMemoryAdvisorStore } from "../../../services/persistence/advisorStore";
import { InMemoryVisibilityStore } from "../../../services/persistence/visibilityStore";
import type { AIVisibilityOutput } from "../../../types/schema";
import { auditOutput, storedRun } from "./fixtures";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
type Diff = AIVisibilityOutput["findings"]["accuracy_diff"][number];
const diff = (field: Diff["field"], verdict: Diff["verdict"], claimed: string, method: Diff["method"], i: number): Diff =>
    ({ model: "gemini", field, verdict, claimed, truth: "ground truth", query_id: "dir_01", response_id: `r${i}`, method });

/** The shape of the Canva audit: everything mentioned, stale structured pricing, lexical mismatches, 403s, one lost answer. */
function marketLeader(): AIVisibilityOutput {
    return auditOutput({
        discovery_mention_rate: 1,
        mention_rate_by_query_type: { category: 1, problem: 1, comparison: 1 },
        accuracy_score: 0.28,
        findings: {
            accuracy_diff: [
                diff("pricing_model", "partially_correct", "freemium, $120/year, $15/month", "structured", 1),
                diff("pricing_model", "incorrect", "subscription", "structured", 2),
                ...[3, 4, 5, 6].map((i) => diff("product_description", "incorrect", "a graphic design platform with thousands of templates", "lexical", i)),
                diff("key_differentiators", "partially_correct", "huge stock library; Magic Studio", "lexical", 7),
                diff("product_description", "correct", "online design platform", "lexical", 8),
            ],
            flag_details: [
                { code: "inaccurate_claims", severity: "warning", message: "gemini states incorrect product_description, pricing_model." },
                { code: "run_error", severity: "warning", message: "consistency_audit: g2 could not be fetched (HTTP 403)" },
                { code: "run_error", severity: "warning", message: "consistency_audit: website could not be fetched (HTTP 403)" },
            ],
            competitive_gap: [
                { competitor: "Adobe Express", their_mention_rate: 0.8333, our_mention_rate: 1, queries_they_win: ["cat_01"] },
                { competitor: "Figma", their_mention_rate: 0.375, our_mention_rate: 1, queries_they_win: [] },
            ],
        },
    });
}

test("a market leader's plan holds the real problem and none of the noise", async () => {
    const visibilityStore = new InMemoryVisibilityStore();
    await visibilityStore.saveRun(storedRun(marketLeader()));
    const plan = await runVisibilityAdvisor({ run_id: "run_1" }, { visibilityStore, advisorStore: new InMemoryAdvisorStore(), logger: quiet, draft: null });

    assert.equal(plan.status, "success", plan.limitations.join(" | "));
    assert.deepEqual(plan.actions.map((a) => a.action_id).sort(), ["a_fix_facts_pricing_model", "a_structured_data"]);

    const types = plan.diagnoses.map((d) => `${d.type}:${d.severity}`);
    assert.ok(!types.some((t) => t.startsWith("surfaces_unreachable")), types.join(", "));
    assert.ok(!types.some((t) => t.startsWith("losing_to_competitor")), types.join(", "));
    const notes = plan.diagnoses.filter((d) => d.severity === "info").map((d) => d.affected_fields?.[0]).sort();
    assert.deepEqual(notes, ["key_differentiators", "product_description"], "paraphrase findings stay visible, as notes to verify");

    assert.match(plan.headline, /pricing/);
    assert.doesNotMatch(plan.headline, /product description|key differentiators/, `notes to verify are not top issues: ${plan.headline}`);
});

test("when only notes to verify remain, the headline says there are no issues and points at the notes", async () => {
    const visibilityStore = new InMemoryVisibilityStore();
    const output = marketLeader();
    output.findings.accuracy_diff = output.findings.accuracy_diff.filter((d) => d.method === "lexical");
    await visibilityStore.saveRun(storedRun(output));
    const plan = await runVisibilityAdvisor({ run_id: "run_1" }, { visibilityStore, advisorStore: new InMemoryAdvisorStore(), logger: quiet, draft: null });

    assert.deepEqual(plan.actions, []);
    assert.match(plan.headline, /No issues above the advisor's thresholds/);
    assert.match(plan.headline, /2 finding\(s\) to verify/);
});
