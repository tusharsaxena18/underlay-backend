// src\agents\founderDna\graph\teamGraph.ts
//   validateInput -> fetchStartupSite --Send per founder--> evaluateFounder -> persistTrace -> assembleOutput -> END
// Founders run in parallel and in isolation: one founder's failure leaves the others' findings intact.
import { END, Send, START, StateGraph } from "@langchain/langgraph";
import { traceEvent } from "../../businessModel/tools/trace";
import {
    FounderDnaInputSchema,
    FounderDnaOutputSchema,
    type FounderDnaOutput,
    type SourceLogEntry,
    type SourceName,
    type StartupSite,
} from "../../../types/founderDna";
import { htmlToText, metaDescription } from "../connectors/pageFetcher";
import { agentConfidence } from "../tools/confidence";
import type { FounderDnaDeps } from "./deps";
import { createFounderGraph, failedFinding } from "./founderGraph";
import { TeamState, type FounderArg, type TeamGraphState as State, type TeamUpdate as Update } from "./state";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const SOURCE_LABELS: Record<SourceName, string> = {
    web_search: "web search",
    news_search: "news search",
    x_search: "X search",
    linkedin_apify: "LinkedIn/Apify",
    startup_site: "startup website",
    article_fetch: "news articles",
};

const ADVERSE_SUMMARY: Record<FounderDnaOutput["findings"]["founders"][number]["adverse_news"]["status"], string> = {
    not_run: "adverse news was not checked",
    clear: "no adverse news was found in the sources searched",
    confirmed_hits: "adverse news hits that name this person need human review",
    unconfirmed_only: "adverse news results were found but none could be confirmed as this person",
};

/** Run-level limitations for sources that were down or switched off, one line per source and status. */
function sourceLimitations(log: SourceLogEntry[]): string[] {
    const lines = new Map<string, string>();
    for (const entry of log) {
        const label = SOURCE_LABELS[entry.source];
        if (entry.status === "failed" || entry.status === "circuit_open") lines.set(`${entry.source}:down`, `${label} failed for some calls; affected checks are unverifiable, not clean.`);
        if (entry.status === "budget_exhausted") lines.set("budget", "The per-run call budget ran out; later checks were skipped.");
        if (entry.status === "skipped_no_key") lines.set(`${entry.source}:off`, `${label} is not configured (${entry.detail}).`);
    }
    return [...lines.values()];
}

export function failedOutput(runId: string, reason: string, now: Date): FounderDnaOutput {
    return FounderDnaOutputSchema.parse({
        agent_name: "founder_dna",
        status: "failed",
        findings: { summary: `Founder evaluation could not run: ${reason}`, founders: [], flags: [], limitations: [reason] },
        confidence: 0,
        source_type: "inferred",
        sources_used: [],
        raw_trace_id: runId,
        generated_at: now.toISOString(),
    });
}

export function createTeamGraph(deps: FounderDnaDeps) {
    const founderGraph = createFounderGraph(deps);

    const validateInput = async (state: State): Promise<Update> => {
        const parsed = FounderDnaInputSchema.safeParse(state.rawInput);
        if (!parsed.success) {
            return { fatalError: `invalid input (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})` };
        }
        // Without search there is no way to resolve identity or find records, so the run cannot produce findings.
        if (!deps.search) return { fatalError: "no search connector is configured (set SEARXNG_URL)" };
        return { input: parsed.data, trace: [traceEvent("input", "Input validated", { founders: parsed.data.founders.length })] };
    };

    const fetchStartupSite = async (state: State): Promise<Update> => {
        const input = state.input!;
        const description = input.startup_description ?? null;
        if (!input.website_url) return { site: null, startupDescription: description };

        const base = input.website_url;
        const responses = await Promise.all(deps.config.site.paths.map(async (p) => {
            const url = new URL(p, base).toString();
            const fetched = await deps.guard.call("startup_site", url, () => deps.pageFetcher(url), (page) => page.status >= 400);
            return { url, fetched };
        }));
        const pages: StartupSite["pages"] = responses
            .filter((r) => r.fetched.data && r.fetched.data.status < 400)
            .map((r) => ({ url: r.url, html: r.fetched.data!.body, text: htmlToText(r.fetched.data!.body) }));
        const site: StartupSite = { pages, description: pages[0] ? metaDescription(pages[0].html) : null };
        return {
            site,
            startupDescription: description ?? site.description,
            // A missing /team page is normal; only a site with no page at all is a source failure.
            sourceLog: pages.length > 0
                ? [{ source: "startup_site", status: "ok", detail: `${pages.length} pages` }]
                : [responses[0]?.fetched.log ?? { source: "startup_site", status: "failed", detail: base }],
            trace: [traceEvent("site", "Startup site fetched", { pages: pages.map((p) => p.url) })],
        };
    };

    const afterSite = (state: State): Send[] =>
        state.input!.founders.map((founder, index) => {
            const arg: FounderArg = { index, founder, startupName: state.input!.startup_name, startupDescription: state.startupDescription, site: state.site };
            return new Send("evaluateFounder", arg);
        });

    const evaluateFounder = async (arg: FounderArg): Promise<Update> => {
        try {
            const result = await founderGraph.invoke(arg);
            return {
                founders: [{ index: arg.index, finding: result.finding!, profileBacked: result.record?.experience.some((e) => e.provenance === "profile") ?? false }],
                sourceLog: result.sourceLog,
                trace: result.trace.map((e) => ({ ...e, stage: `founder[${arg.index}].${e.stage}` })),
            };
        } catch (err) {
            const reason = `Evaluation of this founder failed: ${errorMessage(err)}`;
            return { founders: [{ index: arg.index, finding: failedFinding(arg.founder, reason), profileBacked: false }] };
        }
    };

    const persistTrace = async (state: State): Promise<Update> => {
        try {
            await deps.traceStore.save(state.runId, [...state.trace, traceEvent("sources", "Per-source availability", { log: state.sourceLog })]);
            return {};
        } catch (err) {
            return { limitations: [`The run trace could not be saved (${errorMessage(err)}).`] };
        }
    };

    const assembleOutput = async (state: State): Promise<Update> => {
        if (state.fatalError || !state.input) return { output: failedOutput(state.runId, state.fatalError ?? "no input", deps.now()) };

        const founders = [...state.founders].sort((a, b) => a.index - b.index);
        const findings = founders.map((f) => f.finding);
        const prefixed = (name: string, lines: string[]) => lines.map((line) => `[${name}] ${line}`);
        const limitations = [...state.limitations, ...sourceLimitations(state.sourceLog), ...findings.flatMap((f) => prefixed(f.claimed_name, f.limitations))];
        const allResolved = findings.every((f) => f.identity_resolution.status === "resolved");
        const sourceDown = state.sourceLog.some((e) => e.status === "failed" || e.status === "circuit_open" || e.status === "budget_exhausted");

        const summary = await summarize(findings);
        if (summary.failure) limitations.push(`The summary was written from a template because the LLM call failed (${summary.failure}).`);

        const output = FounderDnaOutputSchema.parse({
            agent_name: "founder_dna",
            status: allResolved && !sourceDown ? "success" : "partial",
            findings: {
                summary: summary.text,
                founders: findings,
                flags: findings.flatMap((f) => prefixed(f.claimed_name, f.flags)),
                limitations,
            },
            confidence: agentConfidence(findings.map((f) => f.confidence)),
            source_type: allResolved && founders.every((f) => f.profileBacked) ? "verified" : "inferred",
            sources_used: [...new Set(state.sourceLog.filter((e) => e.status === "ok").map((e) => SOURCE_LABELS[e.source]))],
            raw_trace_id: state.runId,
            generated_at: deps.now().toISOString(),
        });
        return { output };
    };

    async function summarize(findings: FounderDnaOutput["findings"]["founders"]): Promise<{ text: string; failure: string | null }> {
        const facts = findings.map((f) => ({
            name: f.claimed_name,
            role: f.claimed_role,
            identity: f.identity_resolution.status,
            claims: f.claims_checked.map((c) => `${c.result}: ${c.claim}`),
            archetype: f.archetype.value,
            // Plain phrases, not status codes: "clear" alone reads as "a clear record" to the summarizer.
            adverse: ADVERSE_SUMMARY[f.adverse_news.status],
            gaps: f.timeline_gaps.length,
        }));
        try {
            return { text: await deps.llm.summarize(JSON.stringify(facts)), failure: null };
        } catch (err) {
            // The template carries the same facts; a failed summary call must not fail the run.
            const text = findings.map((f) => {
                const counts = (r: string) => f.claims_checked.filter((c) => c.result === r).length;
                return `${f.claimed_name}: identity ${f.identity_resolution.status}; ${counts("match")} claims matched, ${counts("mismatch")} contradicted, ${counts("unverifiable")} unverifiable; archetype ${f.archetype.value}.`;
            }).join(" ");
            return { text, failure: errorMessage(err) };
        }
    }

    return new StateGraph(TeamState)
        .addNode("validateInput", validateInput)
        .addNode("fetchStartupSite", fetchStartupSite)
        .addNode("evaluateFounder", evaluateFounder)
        .addNode("persistTrace", persistTrace)
        .addNode("assembleOutput", assembleOutput)
        .addEdge(START, "validateInput")
        .addConditionalEdges("validateInput", (s: State) => (s.fatalError ? "assembleOutput" : "fetchStartupSite"), ["fetchStartupSite", "assembleOutput"])
        .addConditionalEdges("fetchStartupSite", afterSite, ["evaluateFounder"])
        .addEdge("evaluateFounder", "persistTrace")
        .addEdge("persistTrace", "assembleOutput")
        .addEdge("assembleOutput", END)
        .compile({ name: "founder_dna" });
}
