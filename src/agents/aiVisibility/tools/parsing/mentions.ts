// src\agents\aiVisibility\tools\parsing\mentions.ts
// Deterministic mention detection with a guard for names that are also ordinary words ("Orbit", "Linear").
import { escapeRegExp, splitSentences } from "../text";

export interface MentionContext {
    subject: string;
    /** Other names the entity is known by (e.g. previous names). */
    aliases: string[];
    /** Names of other entities (competitors) whose presence nearby corroborates a product mention. */
    knownEntities: string[];
    /** Words from the category and problem that corroborate a product mention. */
    categoryTerms: string[];
    windowChars: number;
}

export interface Occurrence {
    index: number;
    length: number;
    text: string;
    corroborated: boolean;
}

export interface MentionResult {
    /** Exact-case matches only; "orbit" in lower case is the common noun, not the product. */
    occurrences: Occurrence[];
    /** Case-insensitive matches that were rejected as probable common nouns. */
    weak_matches: number;
    denied: boolean;
    /** Occurrences exist, but nothing in their context says they are the product. Needs a re-read. */
    ambiguous: boolean;
    hedged: boolean;
    confidence: number;
}

const TLD_SUFFIX = /\.(ai|io|com|co|app|dev|so|xyz)$/i;
const PRODUCT_WORDS = /\b(tool|tools|app|apps|platform|software|startup|company|solution|product|service|assistant|saas|api|plugin|extension|vendor|competitor)\b/i;
const DEFINITIONAL = /^\s*(?:\*\*|__|\*|")?\s*[,:\-—]?\s*(?:is|are|was|offers|provides|helps|lets|allows|enables|builds|makes|uses|focuses|specializes|positions|describes|(?:a|an|the)\b)/i;
const DENIAL = /(not (familiar|aware)|don't (have|know)|do not (have|know)|no (specific |reliable )?(information|record|data)|cannot find|can't find|couldn't find|unable to find|isn't (a )?(widely|well)[- ]known|doesn't appear to (be|exist)|not a (widely|well)[- ]known)/i;
const HEDGE = /(i('m| am) not (sure|certain)|if you('re| are) referring|did you mean|could (also )?be (referring|a different)|there (are|is) (several|multiple|more than one)|may be (referring|thinking)|perhaps you mean)/i;

const LIST_PREFIX = /^\s*(?:#{1,6}\s*)?(?:[-*•]|\d+[.)])\s*(?:\*\*|__)?\s*$/;

function aliasVariants(name: string): string[] {
    const variants = new Set<string>([name.trim()]);
    const withoutTld = name.trim().replace(TLD_SUFFIX, "");
    if (withoutTld.length > 0) variants.add(withoutTld);
    return [...variants].filter((v) => v.length > 0);
}

function buildPattern(alias: string): RegExp {
    // Letters and digits on either side mean part of a longer word ("Notion" inside "notional").
    const body = escapeRegExp(alias).replace(/\\?\s+/g, "[\\s-]+");
    return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu");
}

function lineStart(text: string, index: number): number {
    return text.lastIndexOf("\n", index - 1) + 1;
}

function isCorroborated(text: string, index: number, length: number, ctx: MentionContext, entities: string[]): boolean {
    const before = text[index - 1] ?? "";
    const after = text[index + length] ?? "";
    if (/["`*_\[]/.test(before) || /["`*_\]]/.test(after)) return true;

    if (LIST_PREFIX.test(text.slice(lineStart(text, index), index))) return true;
    if (DEFINITIONAL.test(text.slice(index + length, index + length + 40))) return true;

    const window = text.slice(Math.max(0, index - ctx.windowChars), index + length + ctx.windowChars);
    const lower = window.toLowerCase();
    if (PRODUCT_WORDS.test(window)) return true;
    if (entities.some((entity) => entity.length > 0 && lower.includes(entity.toLowerCase()))) return true;
    return ctx.categoryTerms.some((term) => term.length >= 4 && lower.includes(term.toLowerCase()));
}

export const nameVariants = (subject: string, aliases: string[]): string[] =>
    [...new Set([subject, ...aliases].flatMap(aliasVariants))];

export interface NameMatch {
    index: number;
    length: number;
    text: string;
    /** false when the casing differs from a name written with capitals (probably the common noun). */
    exact: boolean;
}

/** Whole-word matches of any of the names. A name written with capitals must match its casing. */
export function findNameMatches(text: string, names: string[]): NameMatch[] {
    const matches: NameMatch[] = [];
    for (const name of names) {
        const caseSensitive = name !== name.toLowerCase();
        for (const match of text.matchAll(buildPattern(name))) {
            if (match.index === undefined) continue;
            const squash = (value: string) => value.replace(/[\s-]+/g, " ");
            const exact = !caseSensitive || squash(match[0]) === squash(name);
            if (matches.some((m) => Math.abs(m.index - match.index!) < match[0].length)) continue;
            matches.push({ index: match.index, length: match[0].length, text: match[0], exact });
        }
    }
    return matches.sort((a, b) => a.index - b.index);
}

export function detectMentions(text: string, ctx: MentionContext): MentionResult {
    const entities = ctx.knownEntities.filter((entity) => entity.toLowerCase() !== ctx.subject.toLowerCase());
    const all = findNameMatches(text, nameVariants(ctx.subject, ctx.aliases));
    const weak = all.filter((m) => !m.exact).length;
    const occurrences: Occurrence[] = all
        .filter((m) => m.exact)
        .map((m) => ({ ...m, corroborated: isCorroborated(text, m.index, m.length, ctx, entities) }));

    const sentences = splitSentences(text);
    const around = (o: Occurrence) => sentences.filter((s) => s.start <= o.index && o.index < s.end).map((s) => s.text).join(" ");
    const denied = occurrences.length > 0 && occurrences.every((o) => DENIAL.test(around(o)));
    const hedged = occurrences.some((o) => HEDGE.test(around(o)));
    const ambiguous = occurrences.length > 0 && !denied && !occurrences.some((o) => o.corroborated);

    let confidence = 0.95;
    if (occurrences.length === 0) confidence = weak > 0 ? 0.85 : 0.95;
    else if (denied) confidence = 0.85;
    else if (ambiguous) confidence = 0.4;
    else if (hedged) confidence = 0.45;
    else confidence = 0.9;

    return { occurrences, weak_matches: weak, denied, ambiguous, hedged, confidence };
}
