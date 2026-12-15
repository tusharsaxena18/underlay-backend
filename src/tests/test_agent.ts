// Live run of the Business Model Agent against a local deck with real Gemini keys.
// Usage: npm run test:business-model [path/to/deck.pdf]   (defaults to ./pitch_deck.pdf, which is gitignored)
import dotenv from "dotenv";
dotenv.config();

import path from "path";
import { runBusinessModelAgent } from "../agents/businessModel/businessModelAgent";

async function runAgentTest() {
    console.log("=========================================");
    console.log(" Business Model Agent: live pipeline run");
    console.log("=========================================\n");

    const output = await runBusinessModelAgent({
        startup_name: "UnderLay",
        document: process.argv[2] ?? path.join(process.cwd(), "pitch_deck.pdf"),
        category: "AI / startup diligence",
        stage: "pre-seed",
        // Must match a sector key in the benchmark dataset for the benchmark fallback to apply.
        sector: "ai_saas",
    });

    console.log(JSON.stringify(output, null, 2));
    console.log(`\nStatus: ${output.status} | confidence: ${output.confidence} | source_type: ${output.source_type}`);
    console.log(`Trace: .traces/${output.raw_trace_id}.json`);
}

// A Gemini request abandoned after a timeout keeps running until Google answers (it cannot be cancelled
// through the shared model), so exit explicitly once stdout has flushed instead of waiting for it.
runAgentTest()
    .then(() => process.stdout.write("", () => process.exit(0)))
    .catch((err) => {
        console.error("Agent test crashed:", err);
        process.exit(1);
    });
