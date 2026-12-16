import { randomUUID } from "crypto";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../services/gemini";
import {
    TractionInputSchema,
    TractionOutputSchema,
    type TractionFlag,
    type TractionInput,
    type TractionOutput,
    type TrafficEstimate,
    type AppRanking,
    type LinkedInResult,
    type InternetArchive,
    type SearXngResult,
    type AgentError,
} from "../../types/traction";
import { extractRevenue } from "./tools/revenue";
import { checkTraffic } from "./tools/traffic";
import { checkAppRanking } from "./tools/appRanking";
import { validateLinkedInInput } from "./tools/linkedin";
import { checkInternetArchive } from "./tools/internetArchive";
import { checkSearXng } from "./tools/searxng";

const AGENT_NAME = "traction";

// ==================== Graph state ====================

const lastValue = <T>(initial: () => T) =>
    Annotation<T>({ reducer: (_previous: T, next: T) => next, default: initial });

const TractionState = Annotation.Root({
    rawInput: lastValue<unknown>(() => null),
    traceId: lastValue<string>(() => ""),
    input: lastValue<TractionInput | null>(() => null),
    revenue: lastValue<{ value: number | null; currency: string | null; period: string | null; source: string | null; error?: string }>(() => ({
        value: null,
        currency: null,
        period: null,
        source: null,
    })),
    traffic: lastValue<TrafficEstimate | null>(() => null),
    appRanking: lastValue<AppRanking | null>(() => null),
    linkedinInsights: lastValue<LinkedInResult | null>(() => null),
    internetArchive: lastValue<InternetArchive | null>(() => null),
    searxng: lastValue<SearXngResult | null>(() => null),
    flags: lastValue<TractionFlag[]>(() => []),
    errors: lastValue<AgentError[]>(() => []),
    fatalError: lastValue<string | null>(() => null),
    output: lastValue<TractionOutput | null>(() => null),
});

type State = typeof TractionState.State;
type Update = typeof TractionState.Update;

// ==================== Helpers ====================

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Routing guarantees these values exist; a missing one is a wiring bug, not bad input. */
function required<T>(value: T | null, name: string): T {
    if (value === null) throw new Error(`Traction agent invariant violated: ${name} is missing`);
    return value;
}

// ==================== Graph nodes ====================

const validateInput = async (state: State): Promise<Update> => {
    const parsed = TractionInputSchema.safeParse(state.rawInput);
    if (!parsed.success) {
        const reason = `invalid input (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})`;
        return { fatalError: reason };
    }
    return { input: parsed.data };
};

const runRevenue = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");

    if (!input.docs || input.docs.length === 0) {
        return {
            revenue: { value: null, currency: null, period: null, source: null },
        };
    }

    try {
        const model = createGeminiModel(DEFAULT_GEMINI_MODEL);
        const result = await extractRevenue({ docs: input.docs }, model);

        if (result === null) {
            return {
                revenue: { value: null, currency: null, period: null, source: null, error: "No revenue figure found" },
                errors: [{ tool: "revenue", reason: "No revenue figure found in documents" }],
            };
        }

        return {
            revenue: {
                value: result.value,
                currency: result.currency,
                period: result.period,
                source: result.source,
            },
        };
    } catch (err) {
        const reason = errorMessage(err);
        return {
            revenue: { value: null, currency: null, period: null, source: null, error: reason },
            errors: [{ tool: "revenue", reason }],
        };
    }
};

const runTraffic = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");

    try {
        const result = await checkTraffic({
            domain: input.domain,
            claimedMonthlyTraffic: input.claimed?.monthlyWebTraffic ?? null,
        });

        // Traffic is an object even on failed/skipped status; only a thrown error makes it null.
        return { traffic: result };
    } catch (err) {
        const reason = errorMessage(err);
        return {
            traffic: null,
            errors: [{ tool: "traffic", reason }],
        };
    }
};

const runAppRanking = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");

    try {
        const result = await checkAppRanking({
            keyword: input.keyword,
            playPackage: input.playPackage,
            country: input.country,
        });

        return { appRanking: result };
    } catch (err) {
        const reason = errorMessage(err);
        return {
            appRanking: null,
            errors: [{ tool: "appRanking", reason }],
        };
    }
};

const runLinkedIn = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");

    if (!input.claimed?.linkedin) {
        return {
            linkedinInsights: null,
            errors: [{ tool: "linkedinInsights", reason: "no linkedin data" }],
        };
    }

    const validation = validateLinkedInInput({
        followers: input.claimed.linkedin.followers,
        employees: input.claimed.linkedin.employees,
    });

    if (!validation.valid) {
        return {
            linkedinInsights: null,
            errors: [{ tool: "linkedinInsights", reason: validation.error }],
        };
    }

    return { linkedinInsights: validation.data };
};

const runInternetArchive = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");

    if (!input.claimed?.foundedYear) {
        return { internetArchive: null };
    }

    try {
        const result = await checkInternetArchive({ domain: input.domain });
        return { internetArchive: result };
    } catch (err) {
        const reason = errorMessage(err);
        return {
            internetArchive: null,
            errors: [{ tool: "internetArchive", reason }],
        };
    }
};

const runSearXng = async (state: State): Promise<Update> => {
    const input = required(state.input, "input");
    const searxngUrl = process.env.SEARXNG_URL;

    if (!searxngUrl) {
        return { searxng: null };
    }

    try {
        const result = await checkSearXng({
            keyword: input.keyword,
            domain: input.domain,
        }, searxngUrl);

        return { searxng: result };
    } catch (err) {
        const reason = errorMessage(err);
        return {
            searxng: null,
            errors: [{ tool: "searxng", reason }],
        };
    }
};

// ==================== Flag computation ====================

function computeFlags(state: State): TractionFlag[] {
    const flags: TractionFlag[] = [];

    // Traffic flags
    if (state.traffic?.verdict === "mismatch") {
        flags.push("traffic_mismatch");
    }
    if (state.traffic?.verdict === "implausible") {
        flags.push("traffic_implausible");
    }

    // Age mismatch flag: claimed age over 3 years but first Wayback snapshot under 1 year old
    const foundedYear = state.input?.claimed?.foundedYear;
    const ageYears = state.internetArchive?.ageYears ?? null;

    if (foundedYear !== undefined && ageYears !== null) {
        const claimedAge = new Date().getFullYear() - foundedYear;
        if (claimedAge > 3 && ageYears < 1) {
            flags.push("age_mismatch");
        }
    }

    return flags;
}

// ==================== Graph ====================

/**
 * Traction Agent: runs 6 independent tools concurrently.
 *
 * Each tool extracts traction data from independent sources:
 * - Revenue: extracts from pitch deck PDFs
 * - Traffic: Similarweb traffic estimates
 * - App Ranking: Play Store keyword search
 * - LinkedIn Insights: validates claimed profile
 * - Internet Archive: domain age check
 * - SearXNG: search rank (requires Docker setup)
 *
 * Failed tools return null and add to errors.
 */
export function createTractionGraph(options: {
    model?: BaseChatModel;
} = {}) {
    const { model } = options;

    const toolNodes = ["runRevenue", "runTraffic", "runAppRanking", "runLinkedIn", "runInternetArchive", "runSearXng"] as const;
    // Mutable copy: addEdge and the router return type require a non-readonly array.
    const toolNodesList = [...toolNodes];

    const fanOutTools = (state: State) =>
        state.fatalError ? "assembleOutput" : toolNodesList;

    return new StateGraph(TractionState)
        .addNode("validateInput", validateInput)
        .addNode("runRevenue", runRevenue)
        .addNode("runTraffic", runTraffic)
        .addNode("runAppRanking", runAppRanking)
        .addNode("runLinkedIn", runLinkedIn)
        .addNode("runInternetArchive", runInternetArchive)
        .addNode("runSearXng", runSearXng)
        .addNode("computeFlags", async (state: State): Promise<Update> => ({
            flags: computeFlags(state),
        }))
        .addNode("assembleOutput", async (state: State): Promise<Update> => {
            const output = TractionOutputSchema.parse({
                revenue: state.revenue.value !== null ? {
                    value: state.revenue.value,
                    currency: state.revenue.currency!,
                    period: state.revenue.period!,
                    source: state.revenue.source!,
                    trust: "claimed",
                } : null,
                traffic: state.traffic,
                appRanking: state.appRanking,
                linkedinInsights: state.linkedinInsights,
                internetArchive: state.internetArchive,
                searxng: state.searxng,
                flags: state.flags,
                errors: state.errors,
            });

            return { output };
        })
        .addEdge(START, "validateInput")
        .addConditionalEdges("validateInput", fanOutTools, [...toolNodesList, "assembleOutput"])
        .addEdge(toolNodesList, "computeFlags")
        .addEdge("computeFlags", "assembleOutput")
        .addEdge("assembleOutput", END)
        .compile({ name: "traction_agent" });
}

// ==================== Entry point ====================

/** Entry point for the orchestrator. Always resolves to a schema-valid output, even on failure. */
export async function runTractionAgent(
    rawInput: unknown,
    options: { model?: BaseChatModel } = {},
): Promise<TractionOutput> {
    const traceId = randomUUID();
    try {
        const graph = createTractionGraph(options);
        const result = await graph.invoke({ rawInput, traceId });
        return required(result.output, "output");
    } catch (err) {
        console.error("[TractionAgent] Unexpected failure:", err);
        return TractionOutputSchema.parse({
            revenue: null,
            traffic: null,
            appRanking: null,
            linkedinInsights: null,
            internetArchive: null,
            searxng: null,
            flags: [],
            errors: [{ tool: "agent", reason: errorMessage(err) }],
        });
    }
}