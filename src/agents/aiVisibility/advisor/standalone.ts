// Builds an advisor plan for a stored audit run without the orchestrator:
//   npm run advise:ai-visibility -- <run_id> [context.json]
// context.json holds optional founder context (capacity_hours_per_week, surfaces_owned, exclusions, previous_plan_id).
// Runs are read from MongoDB when MONGO_URI is set, otherwise from the audit's JSON files; plans are stored alongside.
import dotenv from "dotenv";
dotenv.config();

import fs from "fs/promises";
import { closeDb } from "../../../config/dbConn";
import { runVisibilityAdvisor } from "./advisorAgent";
import { createDefaultAdvisorStores } from "./stores";

async function main(): Promise<void> {
    const [runId, contextFile] = process.argv.slice(2);
    if (!runId) {
        console.error("Usage: npm run advise:ai-visibility -- <run_id> [context.json]");
        process.exit(2);
    }
    const context = contextFile ? (JSON.parse(await fs.readFile(contextFile, "utf-8")) as Record<string, unknown>) : {};
    const plan = await runVisibilityAdvisor({ ...context, run_id: runId }, await createDefaultAdvisorStores());
    console.log(`${plan.startup_name || runId}: ${plan.status} | ${plan.diagnoses.length} diagnoses | ${plan.actions.length} actions | plan ${plan.plan_id}`);
    console.log(plan.headline);
    for (const [index, action] of plan.actions.entries()) {
        const when = plan.schedule.this_week.includes(action.action_id) ? "this week" : action.status === "todo" ? "later" : action.status;
        console.log(`${index + 1}. [${when}] ${action.title} (${action.effort}, ${action.expected_impact} impact)`);
    }
    if (plan.limitations.length > 0) console.log(`Limitations: ${plan.limitations.join(" | ")}`);
    await closeDb();
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch((error: unknown) => {
        console.error("Advisor run failed:", error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
