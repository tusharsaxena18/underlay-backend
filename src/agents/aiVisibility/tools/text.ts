// src\agents\aiVisibility\tools\text.ts
// Small deterministic text helpers shared by parsing, accuracy and consistency checks.

export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const STOPWORDS = new Set([
    "a", "an", "the", "and", "or", "of", "for", "to", "in", "on", "at", "by", "with", "from", "is", "are", "was",
    "were", "be", "been", "it", "its", "that", "this", "these", "those", "as", "into", "your", "you", "their",
    "they", "them", "can", "will", "has", "have", "had", "which", "who", "also", "such", "than", "then", "more",
    "most", "other", "any", "all", "both", "each", "how", "what", "so", "not", "no", "per", "via", "like", "about",
]);

const SUFFIXES = ["ically", "ations", "ation", "ical", "ing", "ed", "es", "ic", "ly", "s"] as const;
const MIN_STEM = 4;

/** Crude suffix stripping: good enough to match "categorizes" with "categorization"; it is not a real stemmer. */
export function stem(token: string): string {
    if (token.endsWith("ies") && token.length > MIN_STEM + 1) return `${token.slice(0, -3)}y`;
    for (const suffix of SUFFIXES) {
        if (token.endsWith(suffix) && token.length - suffix.length >= MIN_STEM) return token.slice(0, -suffix.length);
    }
    return token.length > MIN_STEM + 1 && token.endsWith("e") ? token.slice(0, -1) : token;
}

export function tokenize(text: string): string[] {
    return text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((token) => token.length > 1 && !STOPWORDS.has(token))
        .map(stem);
}

export const tokenSet = (text: string): Set<string> => new Set(tokenize(text));

/** Share of the reference's words that also appear in the candidate (0 when the reference has no content words). */
export function recall(candidate: string, reference: string): number {
    const ref = tokenSet(reference);
    if (ref.size === 0) return 0;
    const cand = tokenSet(candidate);
    let hits = 0;
    for (const token of ref) if (cand.has(token)) hits += 1;
    return hits / ref.size;
}

/** Symmetric word overlap (Sørensen–Dice) between two texts, for comparing two statements of equal standing. */
export function dice(a: string, b: string): number {
    const sa = tokenSet(a);
    const sb = tokenSet(b);
    if (sa.size === 0 || sb.size === 0) return 0;
    let hits = 0;
    for (const token of sa) if (sb.has(token)) hits += 1;
    return (2 * hits) / (sa.size + sb.size);
}

export interface Sentence {
    text: string;
    start: number;
    end: number;
}

/** Sentences with their offsets in the original text, so quotes stay exact substrings. Line breaks end a sentence. */
export function splitSentences(text: string): Sentence[] {
    const sentences: Sentence[] = [];
    const pattern = /[^.!?\n]+(?:[.!?]+(?=\s|$)|(?=\n)|$)/g;
    for (const match of text.matchAll(pattern)) {
        const raw = match[0];
        const trimmed = raw.trim();
        if (trimmed.length === 0 || match.index === undefined) continue;
        const start = match.index + raw.indexOf(trimmed);
        sentences.push({ text: trimmed, start, end: start + trimmed.length });
    }
    return sentences;
}

export function domainOf(url: string): string | null {
    try {
        return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
        return null;
    }
}

export const normalizeWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim();
