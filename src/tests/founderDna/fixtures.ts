// src\tests\founderDna\fixtures.ts
// "Jane Doe", CTO of Acme Robotics: a repeat founder with a public profile, one exit, a six-month gap, a confirmed
// adverse hit and a namesake's adverse hit that must be dropped.
import type { ProfileData } from "../../types/founderDna";
import { claim, result, type SearchRule } from "./harness";

export const SITE = "https://acmerobotics.example";
export const PROFILE_URL = "https://www.linkedin.com/in/janedoe-robotics";

export const BACKGROUND =
    "Previously co-founded Botly, which was acquired by Google in 2021. Senior Engineer at Boston Dynamics from 2015 to 2018.";

export const janeInput = (overrides: Record<string, unknown> = {}) => ({
    startup_name: "Acme Robotics",
    website_url: SITE,
    startup_description: "Acme Robotics builds warehouse picking robots.",
    founders: [{ claimed_name: "Jane Doe", claimed_role: "CTO & Co-founder", claimed_background: BACKGROUND, ...overrides }],
});

export const JANE_CLAIMS = [
    claim({ type: "founding", text: "Co-founded Botly", quote: "co-founded Botly", company: "Botly" }),
    claim({ type: "exit", text: "Botly was acquired by Google in 2021", quote: "acquired by Google in 2021", company: "Botly", acquirer: "Google", exit_year: 2021 }),
    claim({ type: "role", text: "Senior Engineer at Boston Dynamics, 2015–2018", quote: "Senior Engineer at Boston Dynamics from 2015 to 2018", company: "Boston Dynamics", title: "Senior Engineer", start_year: 2015, end_year: 2018 }),
    // Not in the background text: must be dropped before anything checks it.
    claim({ type: "education", text: "PhD from Stanford", quote: "PhD from Stanford", institution: "Stanford" }),
];

export const JANE_PROFILE: ProfileData = {
    profile_url: PROFILE_URL,
    full_name: "Jane Doe",
    headline: "CTO & Co-founder at Acme Robotics",
    location: "Boston, Massachusetts, United States",
    experience: [
        { company: "Acme Robotics", title: "CTO & Co-founder", start: { year: 2022, month: 3 }, end: null, current: true, source_url: PROFILE_URL, provenance: "profile", quote: "CTO & Co-founder at Acme Robotics" },
        { company: "Botly", title: "Co-founder & CEO", start: { year: 2018, month: 6 }, end: { year: 2021, month: 8 }, current: false, source_url: PROFILE_URL, provenance: "profile", quote: "Co-founder & CEO at Botly" },
        { company: "Boston Dynamics", title: "Senior Engineer", start: { year: 2015, month: 1 }, end: { year: 2018, month: 5 }, current: false, source_url: PROFILE_URL, provenance: "profile", quote: "Senior Engineer at Boston Dynamics" },
    ],
    education: [],
};

const LINKEDIN_RESULT = result(
    "Jane Doe - CTO & Co-founder - Acme Robotics | LinkedIn",
    PROFILE_URL,
    "Experience: Acme Robotics · Botly · Boston Dynamics. Senior Engineer at Boston Dynamics 2015–2018.",
);

const NAMESAKE_URL = "https://news.example/ohio-fraud";
const REAL_URL = "https://news.example/acme-patent-suit";

export const ADVERSE_URLS = { namesake: NAMESAKE_URL, real: REAL_URL };

export const janeSearchRules = (): SearchRule[] => [
    { when: (q, c) => c === "general" && q.includes('"Jane Doe"') && !q.includes("site:x.com"), results: [LINKEDIN_RESULT] },
    {
        when: (q, c) => c === "news" && q.includes('"Botly" "Google" acquired'),
        results: [result("Google acquires robotics startup Botly", "https://news.example/botly", "Botly, co-founded by Jane Doe, was acquired by Google in 2021.", "2021-09-02")],
    },
    {
        when: (q, c) => c === "news" && q.includes("lawsuit OR"),
        results: [
            result("Jane Doe charged in fraud case", NAMESAKE_URL, "Jane Doe, 54, was charged on Tuesday."),
            result("Acme Robotics sued over patent", REAL_URL, "A patent suit names Acme Robotics and its CTO Jane Doe."),
        ],
    },
];

export const janePages = (): Record<string, string> => ({
    [`${SITE}/`]: `<html><head><meta name="description" content="Warehouse picking robots"></head><body>Acme Robotics <a href="${PROFILE_URL}/">Jane Doe</a></body></html>`,
    [`${SITE}/team`]: "<html><body>Jane Doe, CTO</body></html>",
    [NAMESAKE_URL]: "<html><body>Jane Doe of Ohio was charged with fraud after a local investigation.</body></html>",
    [REAL_URL]: "<html><body>Jane Doe, CTO of Acme Robotics and a former Botly co-founder, was named in a patent lawsuit filed in Boston.</body></html>",
});
