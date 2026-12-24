// src\agents\founderDna\connectors\sourceGuard.ts
// The guard itself is shared (src/services/search/sourceGuard.ts); this maps Founder DNA's config onto it.
import type { Sleep } from "../../aiVisibility/providers/runtime";
import { SourceGuard as SharedSourceGuard } from "../../../services/search/sourceGuard";
import type { SourceName } from "../../../types/founderDna";
import type { FounderDnaConfig } from "../config";

export type { GuardedResult } from "../../../services/search/sourceGuard";

export class SourceGuard extends SharedSourceGuard<SourceName> {
    constructor(config: FounderDnaConfig, secrets: string[] = [], now: () => number = Date.now, sleep?: Sleep) {
        super({ ...config.resilience, requests_per_minute: config.search.requests_per_minute, max_calls: config.budget.max_calls }, secrets, now, sleep);
    }
}
