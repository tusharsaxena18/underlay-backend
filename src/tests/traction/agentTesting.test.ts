// src/tests/traction/run-real-test.ts
// Run the Traction Agent with real-life company data from a JSON file.
// Usage: npx ts-node --require dotenv/config src/tests/traction/run-real-test.ts [path/to/input.json]

import * as fs from "fs";
import * as path from "path";
import { runTractionAgent } from "../../agents/traction/tractionAgent";
import { TractionOutputSchema } from "../../types/traction";

async function main() {
    // Get input file path from command line argument or use default
    const inputFilePath = process.argv[2] || path.resolve(__dirname, "test-inputs/real-company.json");

    if (!fs.existsSync(inputFilePath)) {
        console.error(`Error: Input file not found: ${inputFilePath}`);
        console.error("Usage: npx ts-node --require dotenv/config src/tests/traction/run-real-test.ts [path/to/input.json]");
        process.exit(1);
    }

    console.log(`Reading input from: ${inputFilePath}`);

    const rawInput = JSON.parse(fs.readFileSync(inputFilePath, "utf-8"));

    // Validate required fields
    const requiredFields = ["company", "domain", "keyword", "country"];
    for (const field of requiredFields) {
        if (!rawInput[field]) {
            console.error(`Error: Missing required field: ${field}`);
            process.exit(1);
        }
    }

    console.log(`Running Traction Agent for: ${rawInput.company} (${rawInput.domain})`);
    console.log(`Keyword: ${rawInput.keyword}, Country: ${rawInput.country}`);

    try {
        const output = await runTractionAgent(rawInput);

        // Validate output against schema
        const validated = TractionOutputSchema.parse(output);

        // Pretty print the output
        console.log("\n=== TRACTION AGENT OUTPUT ===\n");
        console.log(JSON.stringify(validated, null, 2));

        console.log("\n=== SUMMARY ===");
        console.log(`Revenue: ${validated.revenue ? `${validated.revenue.value} ${validated.revenue.currency} (${validated.revenue.period})` : "Not available"}`);
        console.log(`Traffic: ${validated.traffic?.verdict ?? "unverifiable"} (estimate: ${validated.traffic?.estimate?.monthlyVisits ?? "N/A"} monthly visits)`);
        console.log(`App Rank: ${validated.appRanking?.rank ?? "Not found"} for "${validated.appRanking?.keyword ?? "N/A"}"`);
        console.log(`LinkedIn: ${validated.linkedinInsights?.followers ?? "N/A"} followers, ${validated.linkedinInsights?.employees ?? "N/A"} employees`);
        console.log(`Domain Age: ${validated.internetArchive?.ageYears ?? "Unknown"} years`);
        console.log(`Search Rank: ${validated.searxng?.position ?? "Not found"} for "${validated.searxng?.query ?? "N/A"}"`);
        console.log(`Flags: ${validated.flags.length > 0 ? validated.flags.join(", ") : "None"}`);
        console.log(`Errors: ${validated.errors.length > 0 ? validated.errors.map(e => `${e.tool}: ${e.reason}`).join("; ") : "None"}`);

    } catch (error) {
        console.error("\nError running Traction Agent:");
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

main();