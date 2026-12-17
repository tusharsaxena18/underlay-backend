// src\agents\founderDna\tools\identity.ts
// Identity resolution: which real person is the claimed founder? Scores are deterministic signals, never an LLM
// judgment, and a name on its own can never pass the gate (spec §3). Two profiles that score about the same are
// reported as ambiguous rather than guessed between: with common names, that is exactly where a wrong match
// would otherwise look confident.
import type {
    FounderInput,
    IdentityMethod,
    IdentityResolution,
    IdentitySignal,
    ProfileData,
    SearchResult,
    SourceName,
    StartupSite,
} from "../../../types/founderDna";
import type { FounderDnaConfig } from "../config";
import { containsPhrase, namesMatch, primaryPlace, titleFamilies } from "./matching";

export interface IdentityCandidate {
    /** Normalized profile URL, or "web" for the pool of non-profile pages that name the founder. */
    key: string;
    kind: "profile" | "web";
    profile_url: string | null;
    display_name: string | null;
    evidence: SearchResult[];
    text: string;
}

export interface IdentityContext {
    founder: FounderInput;
    startupName: string;
    priorCompanies: string[];
    site: StartupSite | null;
}

export interface ScoredCandidate {
    candidate: IdentityCandidate;
    score: number;
    /** Independent anchors matched besides the name: startup, prior company, site link, location. */
    anchors: number;
    signals: IdentityResolution["signals"];
}

export interface IdentityDecision {
    resolution: IdentityResolution;
    matched: ScoredCandidate | null;
}

export interface IdentityQuery {
    query: string;
    source: Extract<SourceName, "web_search" | "x_search">;
}

const LINKEDIN_PROFILE = /linkedin\.com\/in\/([^/?#]+)/i;

/** Canonical form of a LinkedIn profile URL, so country subdomains and tracking parameters collapse to one key. */
export function linkedInProfileKey(url: string): string | null {
    const match = LINKEDIN_PROFILE.exec(url);
    if (!match) return null;
    return `https://www.linkedin.com/in/${decodeURIComponent(match[1]!).toLowerCase()}`;
}

const slugOf = (profileKey: string): string => profileKey.slice(profileKey.lastIndexOf("/") + 1);

const quoted = (value: string): string => `"${value.replace(/"/g, "")}"`;

export function buildIdentityQueries(ctx: IdentityContext, includeProfileUrlQuery: boolean): IdentityQuery[] {
    const name = quoted(ctx.founder.claimed_name);
    const queries: IdentityQuery[] = [
        { query: `${name} ${quoted(ctx.startupName)}`, source: "web_search" },
        { query: `site:linkedin.com/in ${name} ${quoted(ctx.startupName)}`, source: "web_search" },
        ...ctx.priorCompanies.slice(0, 2).map((company): IdentityQuery => ({ query: `${name} ${quoted(company)}`, source: "web_search" })),
    ];
    if (ctx.founder.location) queries.push({ query: `${name} ${quoted(primaryPlace(ctx.founder.location))}`, source: "web_search" });

    const profileKey = ctx.founder.linkedin_url ? linkedInProfileKey(ctx.founder.linkedin_url) : null;
    if (includeProfileUrlQuery && profileKey) queries.push({ query: `site:linkedin.com/in/${slugOf(profileKey)}`, source: "web_search" });

    const handle = ctx.founder.x_handle?.replace(/^@/, "");
    queries.push(handle
        ? { query: `site:x.com/${handle}`, source: "x_search" }
        : { query: `site:x.com ${name} ${quoted(ctx.startupName)}`, source: "x_search" });
    return queries;
}

/** "Jane Doe - CEO - Acme | LinkedIn" → "Jane Doe". */
const nameFromProfileTitle = (title: string): string | null => title.split(/\s[-–|]\s/)[0]?.trim() || null;

const resultText = (r: SearchResult): string => `${r.title} ${r.snippet}`;

/**
 * One candidate per distinct LinkedIn profile, plus one "web" candidate built from other pages that name the
 * founder in full. The web pool is never compared against profiles for ambiguity: it describes the same person
 * from the startup's side, not a rival identity.
 */
export function groupCandidates(results: SearchResult[], founderName: string, maxProfiles: number): IdentityCandidate[] {
    const profiles = new Map<string, IdentityCandidate>();
    const web: SearchResult[] = [];
    const seen = new Set<string>();

    for (const result of results) {
        if (seen.has(result.url)) continue;
        seen.add(result.url);
        const key = linkedInProfileKey(result.url);
        if (key) {
            const existing = profiles.get(key);
            if (existing) {
                existing.evidence.push(result);
                existing.text += ` ${resultText(result)}`;
            } else {
                profiles.set(key, { key, kind: "profile", profile_url: key, display_name: nameFromProfileTitle(result.title), evidence: [result], text: resultText(result) });
            }
        } else if (containsPhrase(resultText(result), founderName)) {
            web.push(result);
        }
    }

    const candidates = [...profiles.values()].slice(0, maxProfiles);
    if (web.length > 0) {
        candidates.push({ key: "web", kind: "web", profile_url: null, display_name: founderName, evidence: web, text: web.map(resultText).join(" ") });
    }
    return candidates;
}

/** A fetched profile is a candidate in its own right; its text is what the profile says about work history. */
export function profileCandidate(profile: ProfileData): IdentityCandidate {
    const roles = profile.experience.map((e) => [e.title, e.company].filter(Boolean).join(" at "));
    const key = linkedInProfileKey(profile.profile_url) ?? profile.profile_url;
    return {
        key,
        kind: "profile",
        profile_url: key,
        display_name: profile.full_name,
        evidence: [],
        text: [profile.headline, profile.location, ...roles].filter(Boolean).join(" . "),
    };
}

function siteLinks(candidate: IdentityCandidate, ctx: IdentityContext): { matched: boolean; evidence: string | null } {
    const pages = ctx.site?.pages ?? [];
    if (candidate.kind === "profile" && candidate.profile_url) {
        const slug = slugOf(candidate.profile_url);
        const page = pages.find((p) => p.html.toLowerCase().includes(`linkedin.com/in/${slug}`));
        return { matched: Boolean(page), evidence: page ? `${page.url} links to ${candidate.profile_url}` : null };
    }
    const page = pages.find((p) => containsPhrase(p.text, ctx.founder.claimed_name));
    return { matched: Boolean(page), evidence: page ? `${page.url} names ${ctx.founder.claimed_name}` : null };
}

const meaningfulFamilies = (text: string) => [...titleFamilies(text)].filter((f) => f !== "other");

export function scoreCandidate(candidate: IdentityCandidate, ctx: IdentityContext, config: FounderDnaConfig): ScoredCandidate {
    const { weights, name_only_cap } = config.identity;
    const nameMatched = candidate.kind === "web"
        ? true
        : candidate.display_name !== null && namesMatch(ctx.founder.claimed_name, candidate.display_name);
    const prior = ctx.priorCompanies.find((c) => containsPhrase(candidate.text, c)) ?? null;
    const claimedFamilies = meaningfulFamilies(ctx.founder.claimed_role);
    const candidateFamilies = new Set(meaningfulFamilies(candidate.text));
    const sharedFamily = claimedFamilies.find((f) => candidateFamilies.has(f)) ?? null;
    const site = siteLinks(candidate, ctx);
    const place = ctx.founder.location ? primaryPlace(ctx.founder.location) : null;

    const checks: Record<IdentitySignal, { applicable: boolean; matched: boolean; evidence: string | null }> = {
        name: { applicable: true, matched: nameMatched, evidence: candidate.display_name },
        startup_affiliation: {
            applicable: true,
            matched: containsPhrase(candidate.text, ctx.startupName),
            evidence: containsPhrase(candidate.text, ctx.startupName) ? `mentions ${ctx.startupName}` : null,
        },
        prior_company: { applicable: ctx.priorCompanies.length > 0, matched: prior !== null, evidence: prior ? `mentions ${prior}` : null },
        role_family: { applicable: claimedFamilies.length > 0, matched: sharedFamily !== null, evidence: sharedFamily ? `${sharedFamily} title` : null },
        startup_site_link: { applicable: (ctx.site?.pages.length ?? 0) > 0, matched: site.matched, evidence: site.evidence },
        location: { applicable: place !== null, matched: place !== null && containsPhrase(candidate.text, place), evidence: place && containsPhrase(candidate.text, place) ? place : null },
    };

    const signals = (Object.keys(checks) as IdentitySignal[]).map((signal) => ({
        signal,
        applicable: checks[signal].applicable,
        matched: checks[signal].applicable && checks[signal].matched,
        weight: weights[signal],
        evidence: checks[signal].applicable ? checks[signal].evidence : null,
    }));

    const applicableWeight = signals.filter((s) => s.applicable).reduce((sum, s) => sum + s.weight, 0);
    const matchedWeight = signals.filter((s) => s.matched).reduce((sum, s) => sum + s.weight, 0);
    let score = nameMatched && applicableWeight > 0 ? matchedWeight / applicableWeight : 0;
    // Role titles are shared by thousands of people, so only these count as independent anchors.
    const anchors = signals.filter((s) => s.matched && ["startup_affiliation", "prior_company", "startup_site_link", "location"].includes(s.signal));
    if (anchors.length === 0) score = Math.min(score, name_only_cap);

    return { candidate, score: Math.round(score * 100) / 100, anchors: anchors.length, signals };
}

const describe = (s: ScoredCandidate): string =>
    `${s.candidate.profile_url ?? "web mentions"} scored ${s.score} (${s.signals.filter((x) => x.matched).map((x) => x.signal).join(", ") || "no signals"})`;

function resolution(
    status: IdentityResolution["status"],
    method: IdentityMethod,
    best: ScoredCandidate | null,
    confidence: number,
    rationale: string,
): IdentityResolution {
    return {
        status,
        confidence,
        method,
        matched_profile_url: status === "resolved" ? best?.candidate.profile_url ?? null : null,
        signals: best?.signals ?? [],
        rationale,
    };
}

/**
 * A profile URL the founder supplied is checked, not trusted: it resolves only if the name matches and at least
 * one independent anchor (startup, prior company, site link, location) is on the profile.
 */
export function decideDirect(scored: ScoredCandidate, config: FounderDnaConfig): IdentityDecision {
    const { resolve_threshold } = config.identity;
    const nameOk = scored.signals.find((s) => s.signal === "name")?.matched ?? false;
    if (nameOk && scored.anchors > 0) {
        const confidence = Math.max(resolve_threshold, scored.score);
        return { resolution: resolution("resolved", "direct_url", scored, confidence, `Provided profile confirmed: ${describe(scored)}`), matched: scored };
    }
    return {
        resolution: resolution("unresolved", "direct_url", scored, scored.score, `Provided profile does not match the claimed founder: ${describe(scored)}`),
        matched: null,
    };
}

export function decideDisambiguation(scored: ScoredCandidate[], config: FounderDnaConfig): IdentityDecision {
    const { resolve_threshold, min_margin } = config.identity;
    const profiles = scored.filter((s) => s.candidate.kind === "profile").sort((a, b) => b.score - a.score);
    const web = scored.find((s) => s.candidate.kind === "web") ?? null;
    const top = profiles[0] ?? null;

    if (top && top.score >= resolve_threshold) {
        const second = profiles[1];
        if (second && top.score - second.score < min_margin) {
            return {
                resolution: resolution("ambiguous", "disambiguation", top, Math.min(top.score, second.score),
                    `Several public profiles match: ${describe(top)}; ${describe(second)}. Identity not resolved.`),
                matched: null,
            };
        }
        return { resolution: resolution("resolved", "disambiguation", top, top.score, `Matched profile: ${describe(top)}`), matched: top };
    }
    if (web && web.score >= resolve_threshold) {
        // LinkedIn snippets rarely list past employers, so the right profile often scores below the gate on its own.
        // Once the web pages have resolved the person, a profile is adopted only if it is the single one that carries
        // both the name and the startup; with two such profiles neither is attached.
        const matchedOn = (s: ScoredCandidate, signal: IdentitySignal) => s.signals.some((x) => x.signal === signal && x.matched);
        const corroborating = profiles.filter((p) => matchedOn(p, "name") && matchedOn(p, "startup_affiliation"));
        const rationale = `Matched from public pages naming the founder: ${describe(web)}`;
        if (corroborating.length === 1) {
            const profile = corroborating[0]!;
            const merged: ScoredCandidate = {
                ...web,
                candidate: { ...web.candidate, profile_url: profile.candidate.profile_url, evidence: [...profile.candidate.evidence, ...web.candidate.evidence] },
            };
            return {
                resolution: resolution("resolved", "disambiguation", merged, web.score, `${rationale}. Profile ${profile.candidate.profile_url} adopted: the only profile matching both name and startup.`),
                matched: merged,
            };
        }
        const note = corroborating.length > 1 ? `. ${corroborating.length} profiles match both name and startup, so none was attached.` : "";
        return { resolution: resolution("resolved", "disambiguation", web, web.score, `${rationale}${note}`), matched: web };
    }
    const best = [...profiles, ...(web ? [web] : [])].sort((a, b) => b.score - a.score)[0] ?? null;
    return {
        resolution: resolution("unresolved", best ? "disambiguation" : "none", best, best?.score ?? 0,
            best ? `No candidate reached ${resolve_threshold}: ${describe(best)}` : "No public profile or page naming the founder was found."),
        matched: null,
    };
}
