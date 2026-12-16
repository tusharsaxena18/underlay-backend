// Drafts advisor content with REAL Gemini. The audit itself runs offline (scripted answers), so the only model calls are
// the drafts: at most `drafts.max_llm_drafts`, each with one possible regeneration. Run it deliberately with
// `npm run test:ai-visibility-advisor-live`. Output goes to a temp directory, not the repo.
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import test from "node:test";
import { runVisibilityAdvisor } from "../../../../agents/aiVisibility/advisor/advisorAgent";
import { resolveAdvisorConfig } from "../../../../agents/aiVisibility/advisor/config";
import { profileFacts } from "../../../../agents/aiVisibility/advisor/tools/drafts";
import { runVisibilityAudit } from "../../../../agents/aiVisibility/aiVisibilityAgent";
import { hasGeminiKeys } from "../../../../agents/aiVisibility/graph/deps";
import { FileAdvisorStore } from "../../../../services/persistence/advisorStore";
import { AdvisorPlanSchema } from "../../../../types/aiVisibilityAdvisor";
import type { AIVisibilityInput } from "../../../../types/schema";
import { auditOptions, fakeProvider, FULL_INPUT } from "../../harness";

test("live Gemini drafts for an advisor plan pass the fact check", { timeout: 10 * 60_000, skip: !hasGeminiKeys() && "no GEMINI_KEY_n set" }, async () => {
    const audit = auditOptions({ providers: [fakeProvider("gemini", { scenario: { mention: (t) => t.length % 3 === 0, price: "$49 per month" } })] });
    const output = await runVisibilityAudit(FULL_INPUT, audit);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-visibility-advisor-live-"));

    const plan = AdvisorPlanSchema.parse(await runVisibilityAdvisor({ run_id: output.run_id }, { visibilityStore: audit.store, advisorStore: new FileAdvisorStore(dir) }));
    const drafted = plan.actions.filter((a) => a.draft?.generated_by === "llm");
    console.log(JSON.stringify({ status: plan.status, limitations: plan.limitations, drafts: drafted.map((a) => ({ action: a.action_id, kind: a.draft?.kind, content: a.draft?.content })) }, null, 2));

    assert.notEqual(plan.status, "failed");
    assert.ok(drafted.length > 0, `no draft survived: ${plan.limitations.join(" | ")}`);
    assert.ok(drafted.length <= resolveAdvisorConfig().drafts.max_llm_drafts);

    const profileFields = new Set(profileFacts(FULL_INPUT as AIVisibilityInput).map((f) => f.field));
    for (const action of drafted) {
        assert.equal(action.draft?.validation.passed, true);
        assert.equal(action.draft?.needs_review, true);
        for (const used of action.draft?.facts_used ?? []) assert.ok(profileFields.has(used.field), `${action.action_id} cites ${used.field}`);
        // Independent spot check: the wrong price planted in the scripted AI answers never leaks into a draft.
        assert.doesNotMatch(action.draft?.content ?? "", /\$49/);
    }
    console.log(`plan stored under ${dir}`);
});
