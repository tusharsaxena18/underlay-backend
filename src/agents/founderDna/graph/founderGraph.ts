// src\agents\founderDna\graph\founderGraph.ts
// One founder, as a gated pipeline. Identity resolution is a hard gate: below it nothing is collected and no
// public-record check runs. There is exactly one adaptive step, the single re-confirmation pass for adverse hits.
//
//   extractClaims -> resolveIdentity --resolved--> collectProfile ‖ collectExitNews -> normalizeRecord
//                                    \--otherwise--> markUnresolved -----------------------------------\
//   normalizeRecord -> crossReferenceClaims ‖ analyzeTimeline ‖ classifyArchetype ‖ scanAdverseNews     |
//   scanAdverseNews --hit--> reconfirmAdverseHits -> adverseDone ; --no hit--> adverseDone              |
//   [crossReferenceClaims, analyzeTimeline, classifyArchetype, adverseDone] -> scoreFounder <------------/
import { END, START, StateGraph } from "@langchain/langgraph";
import { traceEvent } from "../../businessModel/tools/trace";
import type { AdverseHit, AdverseNews, FounderFinding, FounderInput, IdentityResolution, SearchResult, SourceLogEntry } from "../../../types/founderDna";
import { htmlToText } from "../connectors/pageFetcher";
import type { SearchCategory } from "../connectors/types";
import { adverseQueries, anchorsInText, identityAnchors, reconfirmQuery, selectHits } from "../tools/adverseNews";
import { classifyArchetype } from "../tools/archetype";
import { crossReference, exitQuery, finalizeClaims, priorCompanies, unverifiableForUnresolved } from "../tools/claims";
import { founderConfidence } from "../tools/confidence";
import {
    buildIdentityQueries,
    decideDirect,
    decideDisambiguation,
    groupCandidates,
    profileCandidate,
    scoreCandidate,
    type IdentityContext,
    type IdentityDecision,
} from "../tools/identity";
import { companiesMatch, containsPhrase, namesMatch } from "../tools/matching";
import { buildRecord, entriesFromSnippets } from "../tools/record";
import { findTimelineGaps } from "../tools/timeline";
import {
    adverseHitFlag,
    ambiguousIdentityFlag,
    mismatchFlag,
    providedUrlMismatchFlag,
    unresolvedIdentityFlag,
    unverifiableExitFlag,
} from "../tools/wording";
import type { FounderDnaDeps } from "./deps";
import { FounderState, type FounderGraphState as State, type FounderUpdate as Update } from "./state";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function required<T>(value: T | null, name: string): T {
    if (value === null) throw new Error(`Founder DNA invariant violated: ${name} is missing`);
    return value;
}

const NOT_RUN: AdverseNews = { status: "not_run", reason: null, confirmed_hits: [], unconfirmed_count: 0 };

/** The finding for a founder whose evaluation could not run at all; used by the team graph on a crash. */
export function failedFinding(founder: FounderInput, reason: string): FounderFinding {
    return {
        claimed_name: founder.claimed_name,
        claimed_role: founder.claimed_role,
        identity_resolution: { status: "unresolved", confidence: 0, method: "none", matched_profile_url: null, signals: [], rationale: reason },
        claims_checked: [],
        timeline_gaps: [],
        adverse_news: { ...NOT_RUN, reason },
        archetype: { value: "insufficient_evidence", evidence: [reason], confidence: 0 },
        confidence: 0,
        flags: [],
        limitations: [reason],
    };
}

export function createFounderGraph(deps: FounderDnaDeps) {
    const { config, guard } = deps;

    async function search(source: SourceLogEntry["source"], query: string, category: SearchCategory): Promise<{ results: SearchResult[]; log: SourceLogEntry }> {
        const searcher = deps.search;
        if (!searcher) return { results: [], log: { source, status: "skipped_no_key", detail: "SEARXNG_URL not set" } };
        const { data, log } = await guard.call(source, query, () => searcher.search(query, category), (r) => r.length === 0);
        return { results: data ?? [], log };
    }

    const identityContext = (state: State): IdentityContext => ({
        founder: required(state.founder, "founder"),
        startupName: state.startupName,
        priorCompanies: priorCompanies(state.claims, state.startupName),
        site: state.site,
    });

    const extractClaims = async (state: State): Promise<Update> => {
        const founder = required(state.founder, "founder");
        if (!founder.claimed_background) {
            return { claims: [], limitations: ["No background text was provided, so there were no claims to check."] };
        }
        try {
            const extracted = await deps.llm.extractClaims(founder.claimed_name, founder.claimed_background);
            const { claims, dropped } = finalizeClaims(extracted, founder.claimed_background);
            return {
                claims,
                trace: [traceEvent("claims", "Claims extracted", { count: claims.length, dropped_without_quote: dropped })],
            };
        } catch (err) {
            return { claims: [], limitations: [`Claim extraction failed (${errorMessage(err)}); no claims were checked.`] };
        }
    };

    const resolveIdentity = async (state: State): Promise<Update> => {
        const ctx = identityContext(state);
        const { founder } = ctx;
        const sourceLog: SourceLogEntry[] = [];
        const flags: string[] = [];
        let direct: IdentityDecision | null = null;
        let profile = null;

        if (founder.linkedin_url && deps.profile) {
            const connector = deps.profile;
            const url = founder.linkedin_url;
            const fetched = await guard.call("linkedin_apify", "provided profile", () => connector.fetchProfile(url), (p) => p === null);
            sourceLog.push(fetched.log);
            if (fetched.data) {
                direct = decideDirect(scoreCandidate(profileCandidate(fetched.data), ctx, config), config);
                if (direct.resolution.status === "resolved") profile = fetched.data;
                else flags.push(providedUrlMismatchFlag);
            }
        }

        let decision = direct;
        let evidence: SearchResult[] = [];
        let candidateTrace: Record<string, unknown>[] = [];
        if (direct?.resolution.status !== "resolved") {
            // Without a profile connector the provided URL is still useful as a search anchor.
            const queries = buildIdentityQueries(ctx, !deps.profile);
            const responses = await Promise.all(queries.map((q) => search(q.source, q.query, "general")));
            sourceLog.push(...responses.map((r) => r.log));
            const results = responses.flatMap((r) => r.results);
            const scored = groupCandidates(results, founder.claimed_name, config.identity.max_candidates).map((c) => scoreCandidate(c, ctx, config));
            decision = decideDisambiguation(scored, config);
            candidateTrace = scored.map((s) => ({ candidate: s.candidate.profile_url ?? "web mentions", score: s.score, matched: s.signals.filter((x) => x.matched).map((x) => x.signal) }));

            if (decision.matched) {
                const web = scored.find((s) => s.candidate.kind === "web");
                // Web pages only describe this person if they also name the startup; a bare name match could be anyone.
                const anchoredWeb = (web?.candidate.evidence ?? []).filter((r) => containsPhrase(`${r.title} ${r.snippet}`, state.startupName));
                evidence = [...decision.matched.candidate.evidence, ...(decision.matched.candidate.kind === "web" ? [] : anchoredWeb)];
            }
        }

        const identity = required(decision?.resolution ?? null, "identity decision");
        return {
            identity,
            profile,
            identityEvidence: evidence,
            flags,
            sourceLog,
            trace: [traceEvent("identity", identity.rationale, {
                status: identity.status,
                confidence: identity.confidence,
                method: identity.method,
                matched_profile_url: identity.matched_profile_url,
                candidates: candidateTrace,
            })],
        };
    };

    const routeAfterIdentity = (state: State): ("collectProfile" | "collectExitNews")[] | "markUnresolved" =>
        state.identity?.status === "resolved" ? ["collectProfile", "collectExitNews"] : "markUnresolved";

    const markUnresolved = async (state: State): Promise<Update> => {
        const identity = required(state.identity, "identity");
        const reason = identity.status === "ambiguous" ? ambiguousIdentityFlag : unresolvedIdentityFlag;
        return {
            checks: unverifiableForUnresolved(state.claims),
            adverse: { ...NOT_RUN, reason: "Identity not resolved; the adverse-news scan only runs on a confirmed identity." },
            archetype: { value: "insufficient_evidence", evidence: ["Identity not resolved."], confidence: 0 },
            flags: [reason],
        };
    };

    const collectProfile = async (state: State): Promise<Update> => {
        if (state.profile) return {};
        const url = required(state.identity, "identity").matched_profile_url;
        if (!url) return {};
        const connector = deps.profile;
        if (!connector) {
            return { sourceLog: [{ source: "linkedin_apify", status: "skipped_no_key", detail: "APIFY_TOKEN not set" }] };
        }
        const fetched = await guard.call("linkedin_apify", "matched profile", () => connector.fetchProfile(url), (p) => p === null);
        const founder = required(state.founder, "founder");
        // The scraped profile must still carry the founder's name; otherwise it is not used at all.
        if (fetched.data && !(fetched.data.full_name && namesMatch(founder.claimed_name, fetched.data.full_name))) {
            return { sourceLog: [fetched.log], limitations: ["The fetched LinkedIn profile did not carry the founder's name and was not used."] };
        }
        return { profile: fetched.data, sourceLog: [fetched.log] };
    };

    const collectExitNews = async (state: State): Promise<Update> => {
        const exitEvidence: Record<string, SearchResult[]> = {};
        const sourceLog: SourceLogEntry[] = [];
        for (const claim of state.claims) {
            const query = exitQuery(claim);
            if (!query) continue;
            const news = await search("news_search", query, "news");
            sourceLog.push(news.log);
            let results = news.results;
            // SearXNG's news engines are often blocked or rate-limited, and acquisitions are usually covered on the
            // general web too, so an empty news search is retried there once.
            if (results.length === 0) {
                const web = await search("web_search", query, "general");
                sourceLog.push(web.log);
                results = web.results;
            }
            exitEvidence[claim.id] = results;
        }
        return { exitEvidence, sourceLog };
    };

    const normalizeRecord = async (state: State): Promise<Update> => {
        const identity = required(state.identity, "identity");
        const founder = required(state.founder, "founder");
        const limitations: string[] = [];
        let snippetEntries: ReturnType<typeof entriesFromSnippets>["entries"] = [];

        // A profile is structured already, so snippets are read only when it is missing or omits a claimed company:
        // founders often leave earlier ventures off LinkedIn, and press snippets may still show them.
        const profile = state.profile;
        const uncovered = profile !== null && state.claims.some((c) =>
            c.company !== null && c.type !== "exit" && !profile.experience.some((e) => companiesMatch(e.company, c.company!)));
        if ((!profile || uncovered) && state.identityEvidence.length > 0) {
            try {
                const read = await deps.llm.structureSnippets(founder.claimed_name, state.identityEvidence);
                const { entries, dropped } = entriesFromSnippets(read, state.identityEvidence);
                snippetEntries = entries;
                if (dropped > 0) limitations.push(`${dropped} work-history entries were dropped because their quote was not in the source.`);
            } catch (err) {
                limitations.push(`Search results could not be read into a work history (${errorMessage(err)}).`);
            }
        }
        if (!state.profile) limitations.push("No LinkedIn profile was fetched; the work history comes from search snippets, which are less complete.");

        const record = buildRecord(state.profile, snippetEntries, identity.matched_profile_url);
        return {
            record,
            limitations,
            trace: [traceEvent("record", "Founder record built", {
                profile_url: record.profile_url,
                experience: record.experience.map((e) => ({ company: e.company, title: e.title, start: e.start, end: e.end, current: e.current, provenance: e.provenance, source: e.source_url })),
                education: record.education.map((e) => e.institution),
            })],
        };
    };

    const crossReferenceClaims = async (state: State): Promise<Update> => {
        const record = required(state.record, "record");
        const checks = state.claims.map((claim) => crossReference(claim, record, state.exitEvidence[claim.id] ?? [], config, deps.now()));
        const flags: string[] = [];
        for (const check of checks) {
            const claim = state.claims.find((c) => c.id === check.claim_id)!;
            if (check.result === "mismatch") flags.push(mismatchFlag(check.claim, check.note));
            else if (claim.type === "exit" && claim.company && claim.acquirer && check.source === null) {
                // Only when no report was found at all; a reported acquisition with an unconfirmed year is not "not found".
                flags.push(unverifiableExitFlag(claim.company, claim.acquirer));
            }
        }
        return {
            checks,
            flags,
            trace: [traceEvent("claims", "Claims cross-referenced", { results: checks.map((c) => ({ id: c.claim_id, result: c.result, source: c.source })) })],
        };
    };

    const analyzeTimeline = async (state: State): Promise<Update> => ({
        gaps: findTimelineGaps(required(state.record, "record"), config.timeline.min_gap_months, deps.now()),
    });

    const classifyArchetypeNode = async (state: State): Promise<Update> => {
        const record = required(state.record, "record");
        const identity = required(state.identity, "identity");
        const limitations: string[] = [];
        const priorCompanyNames = [...new Set(record.experience.filter((e) => !companiesMatch(e.company, state.startupName)).map((e) => e.company))];

        let related: string[] | null = null;
        if (state.startupDescription && priorCompanyNames.length > 0) {
            try {
                related = (await deps.llm.industryOverlap(state.startupDescription, priorCompanyNames)).map((r) => r.company);
            } catch (err) {
                limitations.push(`Industry overlap could not be judged (${errorMessage(err)}).`);
            }
        } else if (priorCompanyNames.length === 0) {
            related = [];
        }

        const archetype = classifyArchetype({
            record,
            identity,
            claimedRole: required(state.founder, "founder").claimed_role,
            startupName: state.startupName,
            relatedCompanies: related,
            domainYears: config.archetype.domain_years,
            now: deps.now(),
        });
        return { archetype, limitations };
    };

    const scanAdverseNews = async (state: State): Promise<Update> => {
        const identity = required(state.identity, "identity");
        const founder = required(state.founder, "founder");
        if (identity.confidence < config.identity.adverse_threshold) {
            return { adverse: { ...NOT_RUN, reason: `Identity confidence ${identity.confidence} is below ${config.identity.adverse_threshold}, the level required before searching adverse news.` } };
        }

        const anchors = identityAnchors(state.startupName, required(state.record, "record"), founder.location ?? null);
        const responses = await Promise.all(adverseQueries(founder.claimed_name, anchors, config.adverse.terms).map((q) => search("news_search", q, "news")));
        const sourceLog = responses.map((r) => r.log);
        if (responses.every((r) => r.log.status !== "ok" && r.log.status !== "empty")) {
            return { adverse: { ...NOT_RUN, reason: "News search was unavailable, so adverse news was not checked. This is not a clean record." }, sourceLog };
        }

        const seen = new Set<string>();
        const results = responses.flatMap((r) => r.results).filter((r) => !seen.has(r.url) && seen.add(r.url)).slice(0, config.adverse.max_results);
        if (results.length === 0) return { adverse: { status: "clear", reason: null, confirmed_hits: [], unconfirmed_count: 0 }, sourceLog };

        try {
            const hits = selectHits(results, await deps.llm.readNews(founder.claimed_name, results));
            return {
                adverseCandidates: hits,
                adverse: hits.length === 0 ? { status: "clear", reason: null, confirmed_hits: [], unconfirmed_count: 0 } : null,
                sourceLog,
                trace: [traceEvent("adverse", "Adverse news scanned", { results: results.length, hits: hits.map((h) => h.result.url) })],
            };
        } catch (err) {
            return { adverse: { ...NOT_RUN, reason: `News results could not be read (${errorMessage(err)}), so adverse news was not checked.` }, sourceLog };
        }
    };

    const routeAfterScan = (state: State): "reconfirmAdverseHits" | "adverseDone" =>
        state.adverseCandidates.length > 0 ? "reconfirmAdverseHits" : "adverseDone";

    /** The one re-query: confirm each hit names this person together with enough identity anchors. */
    const reconfirmAdverseHits = async (state: State): Promise<Update> => {
        const founder = required(state.founder, "founder");
        const anchors = identityAnchors(state.startupName, required(state.record, "record"), founder.location ?? null);
        const sourceLog: SourceLogEntry[] = [];
        const confirmed: AdverseHit[] = [];
        const traceHits: Record<string, unknown>[] = [];
        const candidates = state.adverseCandidates.slice(0, config.adverse.max_reconfirm);

        for (const { result, read } of candidates) {
            const page = await guard.call("article_fetch", result.url, () => deps.pageFetcher(result.url), (p) => p.status >= 400);
            sourceLog.push(page.log);
            let found = page.data && page.data.status < 400 ? anchorsInText(htmlToText(page.data.body), founder.claimed_name, anchors) : null;
            if (found === null) {
                const { results, log } = await search("news_search", reconfirmQuery(founder.claimed_name, anchors, result.title), "news");
                sourceLog.push(log);
                found = results
                    .map((r) => anchorsInText(`${r.title} ${r.snippet}`, founder.claimed_name, anchors))
                    .reduce<string[] | null>((best, a) => (a && (!best || a.length > best.length) ? a : best), null);
            }
            const isConfirmed = found !== null && found.length >= config.adverse.min_anchors;
            traceHits.push({ url: result.url, about_person: read.about_person, anchors_found: found ?? [], confirmed: isConfirmed });
            if (isConfirmed) confirmed.push({ url: result.url, title: result.title, category: read.category, anchors_matched: found!, published_at: result.published_at });
        }

        const unconfirmed = state.adverseCandidates.length - confirmed.length;
        return {
            adverse: {
                status: confirmed.length > 0 ? "confirmed_hits" : "unconfirmed_only",
                reason: null,
                confirmed_hits: confirmed,
                unconfirmed_count: unconfirmed,
            },
            flags: confirmed.map((h) => adverseHitFlag(h.category, h.anchors_matched, h.url)),
            limitations: unconfirmed > 0 ? [`${unconfirmed} news results could not be confirmed as being about this person and were not used.`] : [],
            sourceLog,
            trace: [traceEvent("adverse", "Adverse hits re-confirmed", { min_anchors: config.adverse.min_anchors, hits: traceHits })],
        };
    };

    const scoreFounder = async (state: State): Promise<Update> => {
        const founder = required(state.founder, "founder");
        const identity: IdentityResolution = required(state.identity, "identity");
        const recordHasEntries = (state.record?.experience.length ?? 0) > 0;
        const finding: FounderFinding = {
            claimed_name: founder.claimed_name,
            claimed_role: founder.claimed_role,
            identity_resolution: identity,
            claims_checked: state.checks,
            timeline_gaps: state.gaps,
            adverse_news: state.adverse ?? NOT_RUN,
            archetype: state.archetype ?? { value: "insufficient_evidence", evidence: [], confidence: 0 },
            confidence: founderConfidence(identity, state.checks, recordHasEntries, config.confidence.unresolved_cap),
            flags: state.flags,
            limitations: state.limitations,
        };
        return { finding };
    };

    // Waits for every parallel check; the adverse branch joins through adverseDone whether or not it re-queried.
    const checkNodes = ["crossReferenceClaims", "analyzeTimeline", "classifyArchetype", "adverseDone"] as const;

    return new StateGraph(FounderState)
        .addNode("extractClaims", extractClaims)
        .addNode("resolveIdentity", resolveIdentity)
        .addNode("markUnresolved", markUnresolved)
        .addNode("collectProfile", collectProfile)
        .addNode("collectExitNews", collectExitNews)
        .addNode("normalizeRecord", normalizeRecord)
        .addNode("crossReferenceClaims", crossReferenceClaims)
        .addNode("analyzeTimeline", analyzeTimeline)
        .addNode("classifyArchetype", classifyArchetypeNode)
        .addNode("scanAdverseNews", scanAdverseNews)
        .addNode("reconfirmAdverseHits", reconfirmAdverseHits)
        .addNode("adverseDone", async (): Promise<Update> => ({}))
        .addNode("scoreFounder", scoreFounder)
        .addEdge(START, "extractClaims")
        // Claims come first: their prior companies are disambiguation anchors.
        .addEdge("extractClaims", "resolveIdentity")
        .addConditionalEdges("resolveIdentity", routeAfterIdentity, ["collectProfile", "collectExitNews", "markUnresolved"])
        .addEdge(["collectProfile", "collectExitNews"], "normalizeRecord")
        .addEdge("normalizeRecord", "crossReferenceClaims")
        .addEdge("normalizeRecord", "analyzeTimeline")
        .addEdge("normalizeRecord", "classifyArchetype")
        .addEdge("normalizeRecord", "scanAdverseNews")
        .addConditionalEdges("scanAdverseNews", routeAfterScan, ["reconfirmAdverseHits", "adverseDone"])
        .addEdge("reconfirmAdverseHits", "adverseDone")
        .addEdge([...checkNodes], "scoreFounder")
        .addEdge("markUnresolved", "scoreFounder")
        .addEdge("scoreFounder", END)
        .compile({ name: "founder_dna_founder" });
}
