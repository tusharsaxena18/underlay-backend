// Exports advisor plans, action events and progress reports for analysis:
//   npm run export:ai-visibility-research -- [--startup <id>] [--format csv|json] [--out <file>] [--named]
// csv writes one row per action and follow-up; json adds the per-category summary and notes. Anonymous unless --named.
// A CLI only, deliberately: the HTTP routes have no auth yet, and this reads every founder's data.
import dotenv from "dotenv";
import fs from "fs/promises";
import { resolveAdvisorConfig } from "./config";
import { exportResearchData } from "./research";
import { createDefaultAdvisorStores } from "./stores";
import { toCsv } from "./tools/researchExport";

export interface ExportArgs {
    startupId?: string;
    format: "csv" | "json";
    out?: string;
    anonymize: boolean;
}

export function parseExportArgs(argv: string[]): ExportArgs {
    const args: ExportArgs = { format: "csv", anonymize: true };
    for (let i = 0; i < argv.length; i += 1) {
        const flag = argv[i];
        const value = (): string => {
            const next = argv[i + 1];
            if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value (for --startup, the startup id)`);
            i += 1;
            return next;
        };
        if (flag === "--startup") args.startupId = value();
        else if (flag === "--out") args.out = value();
        else if (flag === "--named") args.anonymize = false;
        else if (flag === "--format") {
            const format = value();
            if (format !== "csv" && format !== "json") throw new Error(`--format must be csv or json, not ${format}`);
            args.format = format;
        } else throw new Error(`Unknown argument ${flag}. Usage: [--startup <id>] [--format csv|json] [--out <file>] [--named]`);
    }
    return args;
}

async function main(): Promise<void> {
    // Loaded here, not at import, so tests that import parseExportArgs never read the real .env.
    dotenv.config();
    const args = parseExportArgs(process.argv.slice(2));
    const stores = await createDefaultAdvisorStores();
    const data = await exportResearchData(
        { ...(args.startupId ? { startupId: args.startupId } : {}), anonymize: args.anonymize },
        { ...stores, config: resolveAdvisorConfig(), now: () => new Date() },
    );
    const text = args.format === "csv" ? toCsv(data.rows) : `${JSON.stringify(data, null, 2)}\n`;
    if (args.out) {
        await fs.writeFile(args.out, text, "utf-8");
        console.error(`Wrote ${data.rows.length} row(s) from ${data.plans} plan(s) to ${args.out}${data.anonymized ? " (anonymous)" : " (named: contains startup ids and URLs)"}.`);
    } else process.stdout.write(text);
    if (process.env.MONGO_URI) await (await import("../../../config/dbConn")).closeDb();
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch((error: unknown) => {
        console.error("Research export failed:", error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
