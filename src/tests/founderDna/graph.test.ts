// src\tests\founderDna\graph.test.ts
// The full Founder DNA graph, offline, with fake search, profile, page fetch and LLM steps.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryTraceStore } from "../../agents/businessModel/tools/trace";
import { runFounderDnaAgent } from "../../agents/founderDna/founderDnaAgent";
import { FounderDnaOutputSchema, type SearchResult } from "../../types/founderDna";
import { ADVERSE_URLS, JANE_CLAIMS, JANE_PROFILE, PROFILE_URL, janeInput, janePages, janeSearchRules } from "./fixtures";
import { FakeProfiles, FakeSearch, fakeLlm, fakePages, options, result } from "./harness";

const readBoth = (results: SearchResult[]) =>
    results.map((r, index) => ({ index, about_person: "unclear" as const, adverse: true, category: r.url === ADVERSE_URLS.real ? "litigation" as const : "criminal" as const, quote: r.title }));

function janeRun(overrides: { profile?: FakeProfiles; input?: Record<string, unknown> } = {}) {
    const search = new FakeSearch(janeSearchRules());
    const profile = overrides.profile ?? new FakeProfiles({ [PROFILE_URL]: JANE_PROFILE });
    const pages = fakePages(janePages());
    const llm = fakeLlm({ claims: JANE_CLAIMS, newsReads: readBoth, related: ["Boston Dynamics"] });
    const traceStore = new InMemoryTraceStore();
    return { search, profile, pages, llm, traceStore, run: () => runFounderDnaAgent(janeInput(overrides.input), options({ search, profile, pages, llm, traceStore })) };
}

test("resolved founder with a profile: claims checked, gap reported, success and verified", async () => {
    const { run, traceStore } = janeRun();
    const out = await run();

    assert.doesNotThrow(() => FounderDnaOutputSchema.parse(out));
    assert.equal(out.agent_name, "founder_dna");
    assert.equal(out.status, "success");
    assert.equal(out.source_type, "verified");

    const jane = out.findings.founders[0]!;
    assert.equal(jane.identity_resolution.status, "resolved");
    assert.equal(jane.identity_resolution.method, "disambiguation");
    assert.equal(jane.identity_resolution.matched_profile_url, PROFILE_URL);

    // The invented Stanford claim had no quote in the text and was dropped before checking.
    assert.equal(jane.claims_checked.length, 3);
    assert.deepEqual(jane.claims_checked.map((c) => c.result), ["match", "match", "match"]);

    assert.deepEqual(jane.timeline_gaps.map((g) => [g.period, g.months]), [["2021-09 to 2022-02", 6]]);
    assert.equal(jane.archetype.value, "repeat_founder");
    assert.ok(jane.archetype.evidence.some((e) => e.includes("technical_cofounder")));
    assert.ok(jane.confidence > 0.8);
    assert.ok(traceStore.traces.has(out.raw_trace_id));
    assert.ok(out.sources_used.includes("LinkedIn/Apify"));
});

test("adverse news: the namesake hit is dropped at re-confirmation, the anchored one is flagged neutrally", async () => {
    const { run } = janeRun();
    const out = await run();
    const adverse = out.findings.founders[0]!.adverse_news;

    assert.equal(adverse.status, "confirmed_hits");
    assert.deepEqual(adverse.confirmed_hits.map((h) => h.url), [ADVERSE_URLS.real]);
    assert.equal(adverse.unconfirmed_count, 1);
    assert.ok(adverse.confirmed_hits[0]!.anchors_matched.length >= 2);

    const flags = out.findings.flags.join("\n");
    assert.ok(flags.includes(ADVERSE_URLS.real));
    assert.ok(!flags.includes(ADVERSE_URLS.namesake));
    assert.ok(flags.includes("Human review required"));
    assert.ok(!/\b(guilty|committed|fraudster|convicted)\b/i.test(flags));
    // Timeline gaps are data points, never flags.
    assert.ok(!/gap/i.test(flags));
});

test("unresolved identity: no collection, every claim unverifiable, adverse not run, confidence capped", async () => {
    const search = new FakeSearch([]);
    const profile = new FakeProfiles({});
    const llm = fakeLlm({ claims: JANE_CLAIMS });
    const out = await runFounderDnaAgent(janeInput(), options({ search, profile, llm, pages: fakePages({}) }));

    assert.doesNotThrow(() => FounderDnaOutputSchema.parse(out));
    assert.equal(out.status, "partial");
    const jane = out.findings.founders[0]!;
    assert.equal(jane.identity_resolution.status, "unresolved");
    assert.ok(jane.claims_checked.every((c) => c.result === "unverifiable"));
    assert.ok(jane.claims_checked.every((c) => c.note.includes("not evidence the claim is false")));
    assert.equal(jane.adverse_news.status, "not_run");
    assert.equal(jane.archetype.value, "insufficient_evidence");
    assert.ok(jane.confidence <= 0.2);
    assert.equal(profile.calls.length, 0);
    assert.ok(!search.calls.some((c) => c.category === "news"), "no news search may run for an unresolved founder");
    assert.ok(!llm.calls.includes("readNews"));
});

test("common name: two plausible profiles are ambiguous, and nothing is attached to either", async () => {
    const twin = (slug: string, place: string) => result(`John Smith - Founder - Acme | LinkedIn`, `https://www.linkedin.com/in/${slug}`, `Founder at Acme. Previously Google. ${place}`);
    const search = new FakeSearch([{ when: (q, c) => c === "general" && q.includes('"John Smith"'), results: [twin("john-smith-1", "Austin"), twin("john-smith-2", "Leeds")] }]);
    const profile = new FakeProfiles({});
    const llm = fakeLlm({ claims: [] });
    const input = {
        startup_name: "Acme",
        founders: [{ claimed_name: "John Smith", claimed_role: "Founder & CEO", claimed_background: "Previously at Google." }],
    };
    const out = await runFounderDnaAgent(input, options({ search, profile, llm }));

    const john = out.findings.founders[0]!;
    assert.equal(john.identity_resolution.status, "ambiguous");
    assert.equal(john.identity_resolution.matched_profile_url, null);
    assert.equal(out.status, "partial");
    assert.ok(john.flags.some((f) => f.includes("Several public profiles")));
    assert.equal(profile.calls.length, 0);
});

test("Apify outage: news search still runs, the record falls back to snippets, status partial", async () => {
    const { run, search } = janeRun({ profile: new FakeProfiles({ [PROFILE_URL]: new Error("actor run timed out") }) });
    const out = await run();

    assert.equal(out.status, "partial");
    assert.equal(out.source_type, "inferred");
    assert.ok(search.calls.some((c) => c.category === "news"));
    assert.ok(out.findings.limitations.some((l) => l.includes("LinkedIn/Apify failed")));
    assert.ok(!out.sources_used.includes("LinkedIn/Apify"));
});

test("a provided LinkedIn URL that belongs to someone else is flagged and not used", async () => {
    const wrongUrl = "https://www.linkedin.com/in/janet-smith";
    const profile = new FakeProfiles({
        [wrongUrl]: { ...JANE_PROFILE, profile_url: wrongUrl, full_name: "Janet Smith", experience: [] },
        [PROFILE_URL]: JANE_PROFILE,
    });
    const { run } = janeRun({ profile, input: { linkedin_url: wrongUrl } });
    const out = await run();

    const jane = out.findings.founders[0]!;
    assert.ok(jane.flags.some((f) => f.includes("LinkedIn URL provided does not match")));
    assert.equal(jane.identity_resolution.matched_profile_url, PROFILE_URL);
    assert.equal(jane.identity_resolution.method, "disambiguation");
});

test("a provided LinkedIn URL that matches resolves directly", async () => {
    const { run, search } = janeRun({ input: { linkedin_url: PROFILE_URL } });
    const out = await run();
    const jane = out.findings.founders[0]!;
    assert.equal(jane.identity_resolution.method, "direct_url");
    assert.equal(jane.identity_resolution.status, "resolved");
    assert.ok(!search.calls.some((c) => c.query.startsWith("site:linkedin.com/in")), "no disambiguation search when the URL resolves");
});

test("several founders run in isolation and the weakest founder pulls agent confidence down", async () => {
    const search = new FakeSearch(janeSearchRules());
    const input = { ...janeInput(), founders: [...janeInput().founders, { claimed_name: "Zed Unknown", claimed_role: "CEO", claimed_background: "" }] };
    const out = await runFounderDnaAgent(input, options({
        search,
        profile: new FakeProfiles({ [PROFILE_URL]: JANE_PROFILE }),
        pages: fakePages(janePages()),
        llm: fakeLlm({ claims: JANE_CLAIMS, newsReads: readBoth }),
    }));

    assert.deepEqual(out.findings.founders.map((f) => f.claimed_name), ["Jane Doe", "Zed Unknown"]);
    assert.equal(out.findings.founders[1]!.identity_resolution.status, "unresolved");
    assert.equal(out.status, "partial");
    assert.ok(out.confidence < out.findings.founders[0]!.confidence);
    assert.ok(out.findings.flags.some((f) => f.startsWith("[Zed Unknown]")));
});

test("no search connector or invalid input: schema-valid failed output", async () => {
    const noSearch = await runFounderDnaAgent(janeInput(), options({ search: null, llm: fakeLlm({}) }));
    assert.equal(noSearch.status, "failed");
    assert.ok(noSearch.findings.limitations[0]!.includes("SEARXNG_URL"));
    assert.doesNotThrow(() => FounderDnaOutputSchema.parse(noSearch));

    const invalid = await runFounderDnaAgent({ startup_name: "", founders: [] }, options({ search: new FakeSearch([]), llm: fakeLlm({}) }));
    assert.equal(invalid.status, "failed");
    assert.doesNotThrow(() => FounderDnaOutputSchema.parse(invalid));
});

test("a reported acquisition whose year cannot be confirmed is not flagged as not found", async () => {
    const rules = janeSearchRules().map((r) => r.results[0]?.url === "https://news.example/botly"
        ? { ...r, results: [result("Google acquires robotics startup Botly", "https://news.example/botly", "Botly, co-founded by Jane Doe, was acquired by Google.")] }
        : r);
    const out = await runFounderDnaAgent(janeInput(), options({
        search: new FakeSearch(rules),
        profile: new FakeProfiles({ [PROFILE_URL]: JANE_PROFILE }),
        pages: fakePages(janePages()),
        llm: fakeLlm({ claims: JANE_CLAIMS, newsReads: readBoth }),
    }));
    const exit = out.findings.founders[0]!.claims_checked.find((c) => c.type === "exit")!;
    assert.equal(exit.result, "unverifiable");
    assert.equal(exit.source, "https://news.example/botly");
    assert.ok(!out.findings.flags.some((f) => f.includes("not found in public records")));
});

test("a profile that omits a claimed company still lets search snippets show it", async () => {
    const withoutBotly = { ...JANE_PROFILE, experience: JANE_PROFILE.experience.filter((e) => e.company !== "Botly") };
    const llm = fakeLlm({
        claims: JANE_CLAIMS,
        newsReads: readBoth,
        snippetEntries: [{ source_index: 0, company: "Botly", title: "Co-founder", start_year: null, end_year: null, current: false, quote: "Botly" }],
    });
    const out = await runFounderDnaAgent(janeInput(), options({
        search: new FakeSearch(janeSearchRules()),
        profile: new FakeProfiles({ [PROFILE_URL]: withoutBotly }),
        pages: fakePages(janePages()),
        llm,
    }));
    assert.ok(llm.calls.includes("structureSnippets"));
    const founding = out.findings.founders[0]!.claims_checked.find((c) => c.type === "founding")!;
    assert.equal(founding.result, "match");
    assert.equal(founding.confidence, 0.6);
    assert.equal(out.findings.founders[0]!.claims_checked.find((c) => c.type === "role")!.source, PROFILE_URL);
});

test("a profile covering every claimed company needs no snippet read", async () => {
    const { run, llm } = janeRun();
    await run();
    assert.ok(!llm.calls.includes("structureSnippets"));
});

test("an exit with no news coverage falls back to a general web search", async () => {
    // Only the general category knows about the acquisition, as when SearXNG's news engines are blocked.
    const rules = janeSearchRules().map((r) => r.results[0]?.url === "https://news.example/botly"
        ? { ...r, when: (q: string, c: string) => c === "general" && q.includes('"Botly" "Google" acquired') }
        : r);
    const out = await runFounderDnaAgent(janeInput(), options({
        search: new FakeSearch(rules),
        profile: new FakeProfiles({ [PROFILE_URL]: JANE_PROFILE }),
        pages: fakePages(janePages()),
        llm: fakeLlm({ claims: JANE_CLAIMS, newsReads: readBoth }),
    }));
    const exit = out.findings.founders[0]!.claims_checked.find((c) => c.type === "exit")!;
    assert.equal(exit.result, "match");
    assert.equal(exit.source, "https://news.example/botly");
});
