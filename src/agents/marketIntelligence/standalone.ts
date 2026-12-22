// src\agents\marketIntelligence\standalone.ts
// Usage: npm run market:intel -- input.json
import fs from "fs/promises";
import { runMarketIntelligenceAgent } from "./marketIntelligenceAgent";

async function main(): Promise<void> {
    const file = process.argv[2];
    if (!file) {
        console.error("Usage: npm run market:intel -- <input.json>");
        process.exitCode = 1;
        return;
    }
    const input: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    const output = await runMarketIntelligenceAgent(input);
    console.log(JSON.stringify(output, null, 2));
    if (output.status === "failed") process.exitCode = 1;
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
