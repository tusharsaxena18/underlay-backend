import fs from "fs";
import path from "path";
import {
    BenchmarkFileSchema,
    MONETARY_METRICS,
    type BenchmarkEntry,
    type BenchmarkHit,
    type CoreMetric,
} from "../../../types/businessModel";

const DAY_MS = 24 * 60 * 60 * 1000;

/** "Series A" -> "series_a", "AI SaaS" -> "ai_saas", so orchestrator labels match dataset keys. */
export const normalizeKey = (s: string): string => s.trim().toLowerCase().replace(/[\s\-/]+/g, "_");

export interface BenchmarkProviderOptions {
    filePath?: string;
    /** Entries older than this are still used but marked stale (default 365 days). */
    maxAgeDays?: number;
    now?: () => Date;
}

/**
 * Sector + stage keyed benchmark lookup. There is deliberately no cross-sector or generic
 * fallback: CAC/LTV norms differ too much between sectors for a generic number to be honest.
 * Entries whose source starts with "REPLACE" are placeholders and are never used.
 */
export class BenchmarkProvider {
    private entries: BenchmarkEntry[] | null = null;
    private aliases: Record<string, string> = {};
    private loadWarning: string | null = null;
    private readonly filePath: string;
    private readonly maxAgeDays: number;
    private readonly now: () => Date;

    constructor(options: BenchmarkProviderOptions = {}) {
        this.filePath = options.filePath
            ?? process.env.BENCHMARK_FILE
            ?? path.join(process.cwd(), "data", "benchmarks.json");
        this.maxAgeDays = options.maxAgeDays ?? 365;
        this.now = options.now ?? (() => new Date());
    }

    /** Set when the dataset was missing or invalid, so the agent can report why nothing was benchmarked. */
    get warning(): string | null {
        this.load();
        return this.loadWarning;
    }

    private load(): BenchmarkEntry[] {
        if (this.entries) return this.entries;

        if (!fs.existsSync(this.filePath)) {
            this.loadWarning = `Benchmark dataset not found at ${this.filePath}; benchmark fallback is disabled.`;
            this.entries = [];
            return this.entries;
        }

        let raw: unknown;
        try {
            raw = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
        } catch (err) {
            this.loadWarning = `Benchmark dataset at ${this.filePath} could not be read (${err instanceof Error ? err.message : String(err)}); benchmark fallback is disabled.`;
            this.entries = [];
            return this.entries;
        }

        const parsed = BenchmarkFileSchema.safeParse(raw);
        if (!parsed.success) {
            this.loadWarning = `Benchmark dataset at ${this.filePath} is invalid (${parsed.error.issues[0]?.message ?? "schema mismatch"}); benchmark fallback is disabled.`;
            this.entries = [];
            return this.entries;
        }

        this.entries = parsed.data.entries.filter((e) => !/^REPLACE/i.test(e.source));
        this.aliases = Object.fromEntries(
            Object.entries(parsed.data.sector_aliases ?? {}).map(([from, to]) => [normalizeKey(from), normalizeKey(to)]),
        );
        return this.entries;
    }

    /**
     * `currency` is the deck's currency. CAC and LTV only match entries in that same currency, so an
     * unknown or different currency yields no monetary benchmark rather than a misleading one.
     */
    lookup(sector: string, stage: string, metric: CoreMetric, currency: string): BenchmarkHit | null {
        const entries = this.load();
        const requestedSector = normalizeKey(sector);
        const sectorKey = this.aliases[requestedSector] ?? requestedSector;
        const stageKey = normalizeKey(stage);
        const currencyKey = currency.trim().toUpperCase();
        const candidates = entries.filter((e) =>
            e.metric === metric
            && normalizeKey(e.sector) === sectorKey
            && (!MONETARY_METRICS.includes(metric) || e.currency?.trim().toUpperCase() === currencyKey));
        const entry = candidates.find((e) => normalizeKey(e.stage) === stageKey)
            ?? candidates.find((e) => e.stage.trim() === "*");
        if (!entry) return null;

        const ageDays = (this.now().getTime() - new Date(entry.as_of).getTime()) / DAY_MS;
        const range = entry.low !== undefined && entry.high !== undefined
            ? { low: entry.low, high: entry.high }
            : null;

        return {
            value: entry.value,
            range,
            label: `${requestedSector === sectorKey ? "" : `${requestedSector} -> `}${entry.sector}/${entry.stage}: ${entry.source} (as of ${entry.as_of})`,
            stale: ageDays > this.maxAgeDays,
        };
    }
}
