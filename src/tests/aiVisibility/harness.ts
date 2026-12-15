// src\tests\aiVisibility\harness.ts
// A scripted world for running the whole audit graph offline: fake AI providers whose answers depend on the query,
// a fake page fetcher, and a deps builder.
import { InMemoryVisibilityStore } from "../../services/persistence/visibilityStore";
import type { AuditOptions } from "../../agents/aiVisibility/aiVisibilityAgent";
import type { DeepPartial, VisibilityConfig } from "../../agents/aiVisibility/config";
import type { Logger } from "../../agents/aiVisibility/graph/deps";
import type { EscalationOutput } from "../../agents/aiVisibility/tools/parsing/escalation";
import { ProviderCallError, type ProviderClient } from "../../agents/aiVisibility/providers/types";

export const COMPETITORS = ["QuickBooks", "FreshBooks", "Wave"];

export const FULL_INPUT = {
    startup_name: "Ledgerly",
    icp: "freelancers and solo consultants",
    problem_statement: "tracking invoices and expenses without an accountant",
    category: "bookkeeping software",
    competitors: COMPETITORS,
    ground_truth: {
        product_description: "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers",
        pricing_model: "Subscription, $19 per month",
        founding_year: 2022,
        key_differentiators: ["automatic expense categorization", "automated invoice reminders", "built for solo freelancers"],
        current_stage: "Series A",
    },
};

const hash = (text: string): number => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

export interface Scenario {
    /** Whether a discovery answer includes the startup. Defaults to about half of the queries. */
    mention?: (queryText: string) => boolean;
    price?: string;
    year?: number;
    stage?: string;
    startup?: string;
}

/** A plausible answer for a query, built from the scenario's facts. */
export function answerFor(text: string, scenario: Scenario = {}): string {
    const name = scenario.startup ?? "Ledgerly";
    const price = scenario.price ?? "$19 per month";
    const year = scenario.year ?? 2022;
    const stage = scenario.stage ?? "Series A";
    const rival = COMPETITORS.find((c) => text.includes(c));

    if (text.includes(name) && rival) {
        return `**${name}** is an AI bookkeeping assistant that categorizes expenses for freelancers, while **${rival}** is a broader accounting suite.\n\n${name} is priced at ${price} on a subscription. It was founded in ${year} and has raised a ${stage} round.\n\nKey features:\n- Automatic expense categorization\n- Automated invoice reminders\n- Built for solo freelancers\n\n${rival} suits larger teams.`;
    }
    if (text.includes(name)) {
        return `${name} is an AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers. It was founded in ${year} and has raised a ${stage} round.\n\nPricing is a subscription at ${price}.\n\nKey features:\n- Automatic expense categorization\n- Automated invoice reminders\n- Built for solo freelancers`;
    }
    const include = scenario.mention ? scenario.mention(text) : hash(text) % 2 === 0;
    return `Here are strong bookkeeping software options for freelancers:\n\n1. **QuickBooks**: the industry standard, widely used.\n2. **FreshBooks**: simple invoicing, a great choice for solo work.\n3. **Wave**: free accounting, however it has limited features.\n${include ? `4. **${name}**: an AI bookkeeping tool that categorizes expenses for freelancers.\n` : ""}`;
}

export interface FakeProvider extends ProviderClient {
    calls: string[];
}

export function fakeProvider(id = "gemini", options: { scenario?: Scenario; respond?: (text: string, call: number) => string; fail?: Error | ((call: number) => Error | null) } = {}): FakeProvider {
    const calls: string[] = [];
    return {
        id,
        calls,
        async call(text) {
            calls.push(text);
            const failure = typeof options.fail === "function" ? options.fail(calls.length) : options.fail;
            if (failure) throw failure;
            const body = options.respond ? options.respond(text, calls.length) : answerFor(text, options.scenario);
            return { text: body, citations: ["https://www.g2.com/categories/bookkeeping"], model: `${id}-test`, model_version: `${id}-test-1`, latency_ms: 3, input_tokens: 50, output_tokens: 200 };
        },
    };
}

export const alwaysDown = (): Error => new ProviderCallError("service unavailable", "provider_unavailable", false);

export const silentLogger = (): Logger & { warnings: string[] } => {
    const warnings: string[] = [];
    return { warnings, info: () => undefined, warn: (message) => { warnings.push(message); }, error: () => undefined };
};

export const noEscalation: EscalationOutput = { about_subject: "no", framing: "not_applicable", claims: { founding_year: null, current_stage: null, pricing: null, product_description: null, key_differentiators: null } };

const FAST_PROVIDER = { requests_per_minute: 1_000_000, backoff_base_ms: 1, max_retries: 1, concurrency: 4 };

/** Options that run the full audit offline and instantly. */
export function auditOptions(overrides: AuditOptions & { providerIds?: string[]; config?: DeepPartial<VisibilityConfig> } = {}): AuditOptions & { store: InMemoryVisibilityStore } {
    const store = (overrides.store as InMemoryVisibilityStore | undefined) ?? new InMemoryVisibilityStore();
    const ids = overrides.providerIds ?? ["gemini"];
    const providers = overrides.providers ?? ids.map((id) => fakeProvider(id));
    const providerConfigs = Object.fromEntries(providers.map((p) => [p.id, FAST_PROVIDER]));
    const { providerIds: _ids, config, ...rest } = overrides;
    return {
        paraphrase: null,
        serp: null,
        escalate: async () => noEscalation,
        pageFetcher: async () => { throw new Error("no network in tests"); },
        logger: silentLogger(),
        sleep: async () => undefined,
        random: () => 0,
        ...rest,
        providers,
        store,
        config: { ...config, providers: { ...providerConfigs, ...(config?.providers ?? {}) } },
    };
}
