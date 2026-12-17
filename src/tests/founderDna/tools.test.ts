// src\tests\founderDna\tools.test.ts
// Unit tests for the deterministic pieces: matching, identity scoring, claims, timeline and the Apify mapper.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../../agents/founderDna/config";
import { mapProfileRow, parseYearMonth } from "../../agents/founderDna/connectors/apifyProfile";
import { crossReference, finalizeClaims } from "../../agents/founderDna/tools/claims";
import { decideDirect, decideDisambiguation, groupCandidates, linkedInProfileKey, scoreCandidate, type IdentityContext } from "../../agents/founderDna/tools/identity";
import { companiesMatch, containsPhrase, institutionsMatch, namesMatch, titlesShareFamily } from "../../agents/founderDna/tools/matching";
import { findTimelineGaps } from "../../agents/founderDna/tools/timeline";
import { GAP_NOTE } from "../../agents/founderDna/tools/wording";
import type { Claim, FounderRecord } from "../../types/founderDna";
import { JANE_PROFILE } from "./fixtures";
import { NOW, claim, result } from "./harness";

const config = DEFAULT_CONFIG;

test("matching: nicknames, accents, word boundaries, legal suffixes, title families", () => {
    assert.ok(namesMatch("Robert Smith", "Bob Smith"));
    assert.ok(namesMatch("José García", "Jose A. Garcia"));
    assert.ok(!namesMatch("Robert Smith", "Robert Smithson"));
    assert.ok(containsPhrase("Founder at Acme Robotics.", "acme robotics"));
    assert.ok(!containsPhrase("Acmed Inc", "Acme"));
    assert.ok(companiesMatch("Botly, Inc.", "botly"));
    assert.ok(titlesShareFamily("Co-founder", "CEO & Co-Founder"));
    assert.ok(!titlesShareFamily("Founder", "Senior Engineer"));
});

const ctx = (overrides: Partial<IdentityContext> = {}): IdentityContext => ({
    founder: { claimed_name: "Jane Doe", claimed_role: "CTO", claimed_background: "" },
    startupName: "Acme Robotics",
    priorCompanies: ["Botly"],
    site: null,
    ...overrides,
});

test("identity: a name-only candidate is capped and can never pass the gate", () => {
    const [candidate] = groupCandidates([result("Jane Doe | LinkedIn", "https://uk.linkedin.com/in/jane-doe-1?trk=x", "Marketing in Leeds")], "Jane Doe", 5);
    assert.equal(candidate!.profile_url, "https://www.linkedin.com/in/jane-doe-1");
    const scored = scoreCandidate(candidate!, ctx(), config);
    assert.ok(scored.score <= config.identity.name_only_cap);
    assert.equal(decideDisambiguation([scored], config).resolution.status, "unresolved");
});

test("identity: a link from the startup's own site raises the score", () => {
    const [candidate] = groupCandidates([result("Jane Doe - CTO - Acme Robotics | LinkedIn", "https://www.linkedin.com/in/jd", "CTO at Acme Robotics")], "Jane Doe", 5);
    const withoutSite = scoreCandidate(candidate!, ctx({ site: { pages: [{ url: "https://a.example/", html: "<p>team</p>", text: "team" }], description: null } }), config);
    const withSite = scoreCandidate(candidate!, ctx({ site: { pages: [{ url: "https://a.example/", html: '<a href="https://linkedin.com/in/jd">Jane</a>', text: "Jane" }], description: null } }), config);
    assert.ok(withSite.score > withoutSite.score);
});

test("identity: a provided profile with the wrong name does not resolve", () => {
    const profile = { ...JANE_PROFILE, full_name: "Janet Smith" };
    const scored = scoreCandidate({ key: "p", kind: "profile", profile_url: profile.profile_url, display_name: profile.full_name, evidence: [], text: "CTO at Acme Robotics" }, ctx(), config);
    assert.equal(decideDirect(scored, config).resolution.status, "unresolved");
});

test("identity: linkedInProfileKey ignores non-profile URLs", () => {
    assert.equal(linkedInProfileKey("https://www.linkedin.com/company/acme"), null);
});

const record = (overrides: Partial<FounderRecord> = {}): FounderRecord => ({
    profile_url: JANE_PROFILE.profile_url,
    headline: null,
    location: null,
    experience: JANE_PROFILE.experience,
    education: [],
    ...overrides,
});

const asClaim = (c: ReturnType<typeof claim>, id = "c1"): Claim => ({ ...c, id });

test("claims: a quote that is not in the founder's text is dropped", () => {
    const { claims, dropped } = finalizeClaims([
        claim({ type: "company", text: "Worked at Botly", quote: "worked at  BOTLY", company: "Botly" }),
        claim({ type: "education", text: "Stanford PhD", quote: "Stanford PhD", institution: "Stanford" }),
    ], "She worked at Botly for three years.");
    assert.equal(claims.length, 1);
    assert.equal(dropped, 1);
    assert.equal(claims[0]!.id, "c1");
});

test("claims: absence of evidence is unverifiable, never mismatch", () => {
    const check = crossReference(asClaim(claim({ type: "role", text: "VP at Tesla", quote: "x", company: "Tesla", title: "VP" })), record(), [], config, NOW);
    assert.equal(check.result, "unverifiable");
    assert.equal(check.confidence, null);
    assert.ok(check.note.includes("not evidence the claim is false"));

    const exit = crossReference(asClaim(claim({ type: "exit", text: "Botly acquired by Apple", quote: "x", company: "Botly", acquirer: "Apple" })), record(), [], config, NOW);
    assert.equal(exit.result, "unverifiable");
});

test("claims: a record that positively contradicts the title is a mismatch, citing both sides", () => {
    const check = crossReference(asClaim(claim({ type: "founding", text: "Co-founded Boston Dynamics", quote: "x", company: "Boston Dynamics" })), record(), [], config, NOW);
    assert.equal(check.result, "mismatch");
    assert.ok(check.note.includes("Senior Engineer"));
    assert.equal(check.source, JANE_PROFILE.profile_url);
});

test("claims: years within one year match; a claimed end date on an ongoing role is a mismatch", () => {
    const ok = crossReference(asClaim(claim({ type: "role", text: "x", quote: "x", company: "Botly", title: "CEO", start_year: 2019 })), record(), [], config, NOW);
    assert.equal(ok.result, "match");
    const ended = crossReference(asClaim(claim({ type: "role", text: "x", quote: "x", company: "Acme Robotics", title: "CTO", end_year: 2020 })), record(), [], config, NOW);
    assert.equal(ended.result, "mismatch");
});

test("claims: a partly checkable claim stays unverifiable", () => {
    const check = crossReference(asClaim(claim({ type: "role", text: "x", quote: "x", company: "Botly", title: "CEO", start_year: 2018 })),
        record({ experience: [{ ...JANE_PROFILE.experience[1]!, start: null }] }), [], config, NOW);
    assert.equal(check.result, "unverifiable");
    assert.deepEqual(check.field_results.map((f) => f.result), ["match", "match", "unverifiable"]);
});

test("timeline: month-precise gaps only, the neutral note, nothing after an open-ended role", () => {
    const gaps = findTimelineGaps(record(), 6, NOW);
    assert.deepEqual(gaps, [{ period: "2021-09 to 2022-02", months: 6, note: GAP_NOTE }]);

    const yearOnly = record({ experience: JANE_PROFILE.experience.map((e) => ({ ...e, start: e.start && { year: e.start.year, month: null } })) });
    assert.deepEqual(findTimelineGaps(yearOnly, 6, NOW), []);

    const openEnded = record({ experience: [
        { ...JANE_PROFILE.experience[2]!, end: null, current: false },
        { ...JANE_PROFILE.experience[0]! },
    ] });
    assert.deepEqual(findTimelineGaps(openEnded, 6, NOW), []);
});

test("apify mapper: flat (futurizerush) and nested (atomus) rows", () => {
    assert.deepEqual(parseYearMonth("2014-02"), { year: 2014, month: 2 });
    assert.deepEqual(parseYearMonth("2017"), { year: 2017, month: null });
    assert.deepEqual(parseYearMonth("Mar 2020"), { year: 2020, month: 3 });
    assert.equal(parseYearMonth("present"), null);

    const flat = mapProfileRow({
        fullName: "Jane Doe", headline: "CTO", location: "Boston",
        experiences: [{ title: "CTO", company: "Acme Robotics", startedOn: "2022-03", endedOn: null, isCurrent: true }],
        educations: [{ school: "MIT", field: "Robotics", startedOn: "2010", endedOn: "2014" }],
    }, "https://www.linkedin.com/in/jd")!;
    assert.equal(flat.full_name, "Jane Doe");
    assert.deepEqual(flat.experience[0]!.start, { year: 2022, month: 3 });
    assert.equal(flat.experience[0]!.current, true);
    assert.equal(flat.education[0]!.end_year, 2014);
    assert.equal(mapProfileRow({ succeeded: false, experiences: [] }, "u"), null);

    const nested = mapProfileRow({
        status: "success",
        profile: {
            full_name: "Jane Doe", headline: "CTO", location: { default: "Boston, MA" },
            position_groups: [{ company: { name: "Botly" }, date: { start: "2018", end: "2021" }, profile_positions: [{ title: "CEO", date: { start: "2018-06", end: "2021-08" } }] }],
            educations: [{ school: { name: "MIT" }, field_of_study: "Robotics", date: { start: "2010", end: "2014" } }],
        },
    }, "https://www.linkedin.com/in/jd")!;
    assert.equal(nested.location, "Boston, MA");
    assert.deepEqual(nested.experience[0]!.end, { year: 2021, month: 8 });
    assert.equal(nested.experience[0]!.current, false);
    assert.equal(mapProfileRow({ status: "not_found", profile: {} }, "u"), null);

    assert.throws(() => mapProfileRow({ something: "else" }, "u"), /unrecognized shape/);
});

test("identity: once web pages resolve the person, the single profile matching name and startup is adopted", () => {
    const web = result("Patrick Collison - Wikipedia", "https://en.wikipedia.org/wiki/Patrick_Collison", "Patrick Collison co-founded Stripe and earlier Auctomatic. He lives in San Francisco.");
    const profile = (slug: string) => result("Patrick Collison - Stripe | LinkedIn", `https://www.linkedin.com/in/${slug}`, "CEO at Stripe");
    const context = ctx({ founder: { claimed_name: "Patrick Collison", claimed_role: "CEO", claimed_background: "", location: "San Francisco" }, startupName: "Stripe", priorCompanies: ["Auctomatic"] });
    const decide = (results: ReturnType<typeof result>[]) =>
        decideDisambiguation(groupCandidates(results, "Patrick Collison", 5).map((c) => scoreCandidate(c, context, config)), config);

    const single = decide([profile("patrickcollison"), web]);
    assert.equal(single.resolution.status, "resolved");
    assert.equal(single.resolution.matched_profile_url, "https://www.linkedin.com/in/patrickcollison");

    // Two profiles carrying the same name and startup: the person is resolved, but neither profile is attached.
    const two = decide([profile("patrickcollison"), profile("patrick-collison-2"), web]);
    assert.equal(two.resolution.status, "resolved");
    assert.equal(two.resolution.matched_profile_url, null);
});

test("search: redirect stubs without a host are dropped", async () => {
    const { createSearXngConnector, isCitableUrl } = await import("../../agents/founderDna/connectors/searxng");
    assert.ok(!isCitableUrl("http:///url?opi=1&q=abc"));
    assert.ok(isCitableUrl("https://news.example/a"));
    const fetchFn = (async () => new Response(JSON.stringify({ results: [{ url: "http:///url?q=x", title: "a" }, { url: "https://ok.example/b", title: "b" }] }))) as typeof fetch;
    const results = await createSearXngConnector("http://searx.test", { timeoutMs: 1000, maxResults: 10 }, fetchFn).search("q", "news");
    assert.deepEqual(results.map((r) => r.url), ["https://ok.example/b"]);
});

test("matching: institutions match by short name or acronym, not by a shared generic word", () => {
    assert.ok(institutionsMatch("Massachusetts Institute of Technology", "MIT"));
    assert.ok(institutionsMatch("MIT", "Massachusetts Institute of Technology"));
    assert.ok(institutionsMatch("Harvard University", "Harvard"));
    assert.ok(institutionsMatch("The University of Texas at Austin", "University of Texas Austin"));
    assert.ok(!institutionsMatch("Stanford University", "Harvard University"));
    assert.ok(!institutionsMatch("Massachusetts Institute of Technology", "MIC"));
    assert.ok(!institutionsMatch("University of Washington", "University"));
});
