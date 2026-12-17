// src\agents\founderDna\tools\matching.ts
// Deterministic name, company and title matching. Identity and claim verdicts are built on these, never on an
// LLM's opinion, so they behave the same on every run.
import { dice, escapeRegExp } from "../../aiVisibility/tools/text";

/** Lowercase, accents stripped, punctuation turned into spaces. */
export function normalizeText(value: string): string {
    return value
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/** Whole-phrase match on normalized text, so "Ann" does not match "Annabel" and "Acme" does not match "Acmed". */
export function containsPhrase(haystack: string, phrase: string): boolean {
    const needle = normalizeText(phrase);
    if (!needle) return false;
    return new RegExp(`(^| )${escapeRegExp(needle)}( |$)`).test(normalizeText(haystack));
}

// Common short forms only. A nickname still needs the surname to match.
const NICKNAMES: Record<string, string[]> = {
    alexander: ["alex"], alexandra: ["alex", "sasha"], andrew: ["andy", "drew"], anthony: ["tony"],
    benjamin: ["ben"], christopher: ["chris"], daniel: ["dan", "danny"], david: ["dave"], elizabeth: ["liz", "beth"],
    james: ["jim", "jimmy"], jennifer: ["jen", "jenny"], jonathan: ["jon"], joseph: ["joe"], katherine: ["kate", "katie"],
    matthew: ["matt"], michael: ["mike"], nicholas: ["nick"], patrick: ["pat"], rebecca: ["becky"], richard: ["rich", "rick"],
    robert: ["rob", "bob"], samuel: ["sam"], stephen: ["steve"], steven: ["steve"], thomas: ["tom"], william: ["will", "bill"],
};

const sameFirstName = (a: string, b: string): boolean =>
    a === b || (NICKNAMES[a]?.includes(b) ?? false) || (NICKNAMES[b]?.includes(a) ?? false);

/** First and last tokens must match (first may be a known nickname); middle names and initials are ignored. */
export function namesMatch(claimed: string, candidate: string): boolean {
    const a = normalizeText(claimed).split(" ").filter(Boolean);
    const b = normalizeText(candidate).split(" ").filter(Boolean);
    if (a.length === 0 || b.length === 0) return false;
    if (a.length === 1 || b.length === 1) return a.join(" ") === b.join(" ");
    return a.at(-1) === b.at(-1) && sameFirstName(a[0]!, b[0]!);
}

const LEGAL_SUFFIXES = /\b(inc|incorporated|llc|ltd|limited|corp|corporation|gmbh|plc|co|company|pvt|private|sa|ag|bv)\b/g;

export function normalizeCompany(name: string): string {
    return normalizeText(name).replace(LEGAL_SUFFIXES, " ").replace(/\s+/g, " ").trim();
}

export function companiesMatch(a: string, b: string): boolean {
    const na = normalizeCompany(a);
    const nb = normalizeCompany(b);
    if (!na || !nb) return false;
    return na === nb || dice(na, nb) >= 0.85;
}

// Generic words that do not identify a school, so "Harvard" matches "Harvard University".
const INSTITUTION_FILLER = new Set(["the", "of", "at", "and", "university", "college", "institute", "school"]);

const distinctiveWords = (name: string): string[] => normalizeText(name).split(" ").filter((w) => w && !INSTITUTION_FILLER.has(w));

/** Initials of every word except "of", "the", "and", "at": "Massachusetts Institute of Technology" gives "mit". */
const acronym = (name: string): string =>
    normalizeText(name).split(" ").filter((w) => w && !["of", "the", "and", "at"].includes(w)).map((w) => w[0]).join("");

/** Exact or fuzzy name match, the same name without generic words, or a single-word acronym of the other name. */
export function institutionsMatch(a: string, b: string): boolean {
    if (companiesMatch(a, b)) return true;
    const wa = distinctiveWords(a).join(" ");
    const wb = distinctiveWords(b).join(" ");
    if (wa && wa === wb) return true;
    const [short, long] = normalizeText(a).length <= normalizeText(b).length ? [a, b] : [b, a];
    const shortNorm = normalizeText(short);
    return /^[a-z]{2,6}$/.test(shortNorm) && acronym(long).length >= 2 && acronym(long) === shortNorm;
}

export type TitleFamily = "founder" | "executive" | "technical" | "product" | "other";

const FAMILY_PATTERNS: [TitleFamily, RegExp][] = [
    ["founder", /\b(co ?founder|founder|founding)\b/],
    ["executive", /\b(ceo|chief executive|president|managing director|coo|cfo|chief operating|chief financial|general manager)\b/],
    ["technical", /\b(cto|chief technology|engineer|engineering|developer|architect|scientist|research|software|data|machine learning|ml|ai|technical)\b/],
    ["product", /\b(product|cpo|pm|design|designer)\b/],
];

/** A title can belong to several families ("CEO & Co-founder" is founder and executive). */
export function titleFamilies(title: string): Set<TitleFamily> {
    const normalized = normalizeText(title);
    const families = new Set<TitleFamily>();
    for (const [family, pattern] of FAMILY_PATTERNS) if (pattern.test(normalized)) families.add(family);
    if (families.size === 0) families.add("other");
    return families;
}

export function titlesShareFamily(a: string, b: string): boolean {
    const fa = titleFamilies(a);
    for (const family of titleFamilies(b)) if (fa.has(family)) return true;
    return false;
}

export const isFounderTitle = (title: string | null): boolean => title !== null && titleFamilies(title).has("founder");

/** First comma-separated part, e.g. "San Francisco" from "San Francisco, CA, United States". */
export const primaryPlace = (location: string): string => location.split(",")[0]!.trim();
