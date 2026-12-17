// What the advisor graph needs from outside, injected so tests run offline and storage can be swapped.
import { createHelperModel, helperModelWanted } from "../../../../services/llm";
import { FileAdvisorStore, type AdvisorStore } from "../../../../services/persistence/advisorStore";
import type { DraftFn } from "../../../../types/aiVisibilityAdvisor";
import { FileVisibilityStore, type VisibilityStore } from "../../../../services/persistence/visibilityStore";
import type { DeepPartial } from "../../config";
import { consoleLogger, hasGeminiKeys, type Logger } from "../../graph/deps";
import { resolveAdvisorConfig, type AdvisorConfig } from "../config";
import { createDrafter } from "../tools/drafts";

export interface AdvisorDeps {
    /** Where the audit runs are read from: the same store the audit writes to. */
    visibilityStore: VisibilityStore;
    advisorStore: AdvisorStore;
    config: AdvisorConfig;
    logger: Logger;
    now: () => Date;
    /** null when no model is available: plans then carry only deterministic drafts. */
    draft: DraftFn | null;
}

export interface AdvisorOptions extends Partial<Omit<AdvisorDeps, "config">> {
    config?: DeepPartial<AdvisorConfig>;
    /** Use a fixed plan id (tests, idempotent retries); otherwise one is generated. */
    planId?: string;
}

export function createAdvisorDeps(options: AdvisorOptions = {}): AdvisorDeps {
    const config = resolveAdvisorConfig(options.config);
    const defaultDraft = (): DraftFn | null => (helperModelWanted(hasGeminiKeys())
        // A separate model setting, so drafting quota can be tuned apart from the audit's (Gemini only; Groq uses GROQ_HELPER_MODEL).
        ? createDrafter(createHelperModel(process.env.AI_VISIBILITY_ADVISOR_MODEL), { timeoutMs: config.drafts.timeout_ms, attempts: config.drafts.attempts })
        : null);
    return {
        visibilityStore: options.visibilityStore ?? new FileVisibilityStore(),
        advisorStore: options.advisorStore ?? new FileAdvisorStore(),
        config,
        logger: options.logger ?? consoleLogger,
        now: options.now ?? (() => new Date()),
        draft: options.draft === undefined ? defaultDraft() : options.draft,
    };
}
