// src\services\data\versionedTable.ts
// Loader for sourced reference tables (stage norms, CAGRs, FX rates). Same rules as Business Model's benchmark
// file: a missing or invalid file disables the table with a warning instead of failing the run, entries whose
// source starts with "REPLACE" are placeholders and are never used, and old entries are flagged by as_of.
import fs from "fs";
import type { z } from "zod";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface VersionedEntry {
    source: string;
    as_of: string;
}

export interface LoadedTable<T> {
    entries: T[];
    /** Why the table is empty or partly unusable; surfaced as a limitation by the caller. */
    warning: string | null;
}

export function loadVersionedTable<T extends VersionedEntry>(
    filePath: string,
    schema: z.ZodType<{ entries: T[] }>,
    label: string,
): LoadedTable<T> {
    if (!fs.existsSync(filePath)) return { entries: [], warning: `${label} not found at ${filePath}.` };
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    } catch (err) {
        return { entries: [], warning: `${label} at ${filePath} could not be read (${err instanceof Error ? err.message : String(err)}).` };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
        return { entries: [], warning: `${label} at ${filePath} is invalid (${parsed.error.issues[0]?.message ?? "schema mismatch"}).` };
    }
    const entries = parsed.data.entries.filter((e) => !/^REPLACE/i.test(e.source));
    const warning = entries.length === 0 ? `${label} at ${filePath} has only placeholder entries.` : null;
    return { entries, warning };
}

export const isStale = (asOf: string, now: Date, maxAgeDays: number): boolean =>
    (now.getTime() - new Date(asOf).getTime()) / DAY_MS > maxAgeDays;

/** "Series A" -> "series_a", "Dev Tools" -> "dev_tools", so labels match table keys. */
export const normalizeKey = (s: string): string => s.trim().toLowerCase().replace(/[\s\-/]+/g, "_");
