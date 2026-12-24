// src\agents\marketIntelligence\tools\tables.ts
// The stage-norms, CAGR and FX tables. Placeholder (REPLACE…) entries are never used, and a missing table means
// the dependent number is null with a limitation, never a made-up default.
import { isStale, loadVersionedTable, normalizeKey } from "../../../services/data/versionedTable";
import {
    CagrFileSchema,
    FxFileSchema,
    StageNormsFileSchema,
    type CagrEntry,
    type CategoryType,
    type FxEntry,
    type MarketTables,
    type Stage,
    type StageNormEntry,
} from "../../../types/marketIntelligence";
import type { MarketIntelConfig } from "../config";

export function createMarketTables(
    data: { norms: StageNormEntry[]; cagr: CagrEntry[]; fx: FxEntry[] },
    now: Date,
    maxAgeDays: number,
    warnings: string[] = [],
): MarketTables {
    const hit = <T extends { as_of: string }>(entry: T | undefined) => (entry ? { entry, stale: isStale(entry.as_of, now, maxAgeDays) } : null);
    return {
        norm(stage: Stage, categoryType: CategoryType) {
            const matches = (e: StageNormEntry, s: string, c: string) => normalizeKey(e.stage) === s && normalizeKey(e.category_type) === c;
            // Most specific first; there is no fallback to another stage, because capture rates differ by stage.
            return hit(data.norms.find((e) => matches(e, stage, categoryType)) ?? data.norms.find((e) => matches(e, stage, "*")));
        },
        cagr(category: string) {
            const key = normalizeKey(category);
            return hit(data.cagr.find((e) => normalizeKey(e.category) === key || e.aliases.some((a) => normalizeKey(a) === key)));
        },
        toUsd(amount: number, currency: string) {
            const code = currency.trim().toUpperCase();
            if (code === "USD") return amount;
            const rate = data.fx.find((e) => e.currency.toUpperCase() === code);
            return rate ? amount * rate.usd_per_unit : null;
        },
        warnings,
    };
}

export function loadMarketTables(config: MarketIntelConfig, now: Date): MarketTables {
    const norms = loadVersionedTable(config.tables.norms_file, StageNormsFileSchema, "Stage-norms table");
    const cagr = loadVersionedTable(config.tables.cagr_file, CagrFileSchema, "CAGR table");
    const fx = loadVersionedTable(config.tables.fx_file, FxFileSchema, "FX table");
    const warnings = [norms.warning, cagr.warning, fx.warning].filter((w): w is string => w !== null);
    return createMarketTables({ norms: norms.entries, cagr: cagr.entries, fx: fx.entries }, now, config.tables.max_age_days, warnings);
}
