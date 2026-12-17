// src\agents\aiVisibility\graph\deps.ts
// Everything the graph needs from the outside world, injected so the whole audit can run offline in tests and so
// providers, storage and optional integrations can be swapped without touching the pipeline.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { DEFAULT_GROQ_AUDIT_MODEL, DEFAULT_GROQ_HELPER_MODEL, hasGroqKey } from "../../../services/groq";
import { createHelperModel, groqHelperModelName, helperModelWanted } from "../../../services/llm";
import { FileVisibilityStore, type VisibilityStore } from "../../../services/persistence/visibilityStore";
import { resolveConfig, type DeepPartial, type VisibilityConfig } from "../config";
import { createGeminiProviderClient } from "../providers/gemini";
import { createGroqProviderClient } from "../providers/groq";
import { realSleep, type ResponseCache, type Sleep } from "../providers/runtime";
import type { ProviderClient } from "../providers/types";
import type { BenchmarkInput, BenchmarkOutput } from "../tools/benchmarkCompetitors";
import { createPageFetcher, type PageFetcher } from "../tools/consistencyAudit";
import { createParaphraser, type ParaphraseFn } from "../tools/paraphrase";
import { createEscalator, type EscalateFn } from "../tools/parsing/escalation";
import { serpSearchFromEnv, type SerpSearch, type SourceTraceInput, type SourceTraceOutput } from "../tools/sourceTrace";

export interface Logger {
    info: (message: string, detail?: Record<string, unknown>) => void;
    warn: (message: string, detail?: Record<string, unknown>) => void;
    error: (message: string, detail?: Record<string, unknown>) => void;
}

/** Replaceable analysis steps: lets tests force a failure or a crash at an exact point in the graph. */
export interface StepOverrides {
    benchmarkCompetitors?: (input: BenchmarkInput) => BenchmarkOutput;
    buildSourceTrace?: (input: SourceTraceInput) => Promise<SourceTraceOutput>;
}

export interface AuditDeps {
    providers: ProviderClient[];
    config: VisibilityConfig;
    store: VisibilityStore;
    serp: SerpSearch | null;
    pageFetcher: PageFetcher;
    /** null means no model is available to re-read ambiguous answers; they are marked undetermined instead. */
    escalate: EscalateFn | null;
    paraphrase: ParaphraseFn | null;
    crossRunCache: ResponseCache | undefined;
    /** Persistent checkpointer: lets a crashed run resume without repeating finished model calls. */
    checkpointer: BaseCheckpointSaver | undefined;
    logger: Logger;
    now: () => Date;
    sleep: Sleep;
    random: () => number;
    overrides: StepOverrides;
}

export interface AuditOptions extends Partial<Omit<AuditDeps, "config">> {
    config?: DeepPartial<VisibilityConfig>;
    /** Use a fixed id (for resuming or tests); otherwise one is generated. */
    runId?: string;
    /** Model used for the LLM re-read and paraphrase steps when those are not injected. */
    model?: BaseChatModel;
}

export const hasGeminiKeys = (): boolean => Object.keys(process.env).some((key) => /^GEMINI_KEY_\d+$/.test(key) && process.env[key]);

export const consoleLogger: Logger = {
    info: () => undefined,
    warn: (message, detail) => console.warn(`[ai-visibility] ${message}`, detail ?? ""),
    error: (message, detail) => console.error(`[ai-visibility] ${message}`, detail ?? ""),
};

/**
 * Plain Gemini always; grounded Gemini (Google Search) only when AI_VISIBILITY_GROUNDED=true, since it spends a separate,
 * smaller free-tier quota. It uses the same model unless AI_VISIBILITY_GROUNDED_MODEL is set, so the two differ only in grounding.
 */
function defaultGeminiProviders(): ProviderClient[] {
    const providers = [createGeminiProviderClient()];
    if (process.env.AI_VISIBILITY_GROUNDED === "true") {
        const model = process.env.AI_VISIBILITY_GROUNDED_MODEL || process.env.AI_VISIBILITY_MODEL || undefined;
        providers.push(createGeminiProviderClient(model, { grounded: true }));
    }
    return providers;
}

const auditsOpenModel = (): boolean => process.env.AI_VISIBILITY_OPEN_MODEL === "true" && hasGroqKey();

/** Gemini when its keys are set; Qwen (via Groq) as well when AI_VISIBILITY_OPEN_MODEL=true and a Groq key is set. */
function defaultProviders(): ProviderClient[] {
    const providers = hasGeminiKeys() ? defaultGeminiProviders() : [];
    if (auditsOpenModel()) providers.push(createGroqProviderClient());
    return providers;
}

/**
 * Helper calls and measured calls are rate-limited separately (the helper throttle and the audit's dispatcher), each sized to
 * one model's free quota. On the same model they would together exceed it, so that setup is refused before any call is made.
 */
function assertSeparateGroqModels(): void {
    const helper = groqHelperModelName();
    if (helper === null || !auditsOpenModel()) return;
    const audited = process.env.GROQ_AUDIT_MODEL || DEFAULT_GROQ_AUDIT_MODEL;
    const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
    if (same(helper, audited)) {
        throw new Error(`GROQ_HELPER_MODEL and GROQ_AUDIT_MODEL are the same model ("${audited}"): they would share one free quota and fail each other's calls. Use a different helper model (default ${DEFAULT_GROQ_HELPER_MODEL}).`);
    }
}

export function createAuditDeps(options: AuditOptions = {}): AuditDeps {
    const config = resolveConfig(options.config);
    // Only when both the helper and the audited model come from the environment; an injected one cannot collide.
    if (options.providers === undefined && options.model === undefined) assertSeparateGroqModels();
    // Re-reads and paraphrases are helper work: LLM_HELPER_PROVIDER can move them off the Gemini quota the audit measures with.
    const model = options.model ?? (helperModelWanted(hasGeminiKeys()) ? createHelperModel(process.env.AI_VISIBILITY_MODEL) : undefined);

    return {
        providers: options.providers ?? defaultProviders(),
        config,
        store: options.store ?? new FileVisibilityStore(),
        serp: options.serp === undefined ? serpSearchFromEnv(config) : options.serp,
        pageFetcher: options.pageFetcher ?? createPageFetcher(config),
        escalate: options.escalate === undefined ? (model ? createEscalator(model) : null) : options.escalate,
        paraphrase: options.paraphrase === undefined
            ? (model && process.env.AI_VISIBILITY_PARAPHRASE !== "false" ? createParaphraser(model) : null)
            : options.paraphrase,
        crossRunCache: options.crossRunCache,
        checkpointer: options.checkpointer,
        logger: options.logger ?? consoleLogger,
        now: options.now ?? (() => new Date()),
        sleep: options.sleep ?? realSleep,
        random: options.random ?? Math.random,
        overrides: options.overrides ?? {},
    };
}
