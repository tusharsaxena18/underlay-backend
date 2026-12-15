// src\agents\aiVisibility\tools\parsing\regions.ts
// Picks the parts of a response that are about the subject, so claims and framing are not read from text
// about a different entity in the same answer (a comparison, a ranked list of competitors).
import type { QueryType } from "../../../../types/aiVisibility";
import { splitSentences, type Sentence } from "../text";
import { findNameMatches, type Occurrence } from "./mentions";

export interface Region {
    text: string;
    /** "all": every sentence is about the subject. "subject": only sentences naming it (or a pronoun follow-up). */
    mode: "all" | "subject";
}

export const LIST_ITEM = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:[-*•]|\d+[.)])\s+/;
const PRONOUN_FOLLOWUP = /^(it|its|they|their|the (company|startup|tool|platform|product|service))\b/i;

export const stripMarkup = (value: string): string => value.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();

const HEADING = /^\s*#{1,6}\s/;
const SEPARATOR = /^\s*(-{3,}|_{3,}|\*{3,})\s*$/;

function blockAround(text: string, index: number): Region {
    const start = text.lastIndexOf("\n", index - 1) + 1;
    const lineEnd = text.indexOf("\n", index);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const line = text.slice(start, end);

    // A heading owns everything under it, up to the next heading: that is where the model describes the entry.
    if (HEADING.test(line)) {
        const lines = text.slice(start).split("\n");
        const block = [lines[0] ?? ""];
        for (const next of lines.slice(1)) {
            if (HEADING.test(next) || SEPARATOR.test(next)) break;
            block.push(next);
        }
        return { text: block.join("\n"), mode: "all" };
    }

    if (LIST_ITEM.test(line)) {
        // A list item plus its continuation lines, up to the next item or a blank line.
        const lines = text.slice(start).split("\n");
        const block = [lines[0] ?? ""];
        for (const next of lines.slice(1)) {
            if (next.trim() === "" || (LIST_ITEM.test(next) && !/^\s{2,}/.test(next))) break;
            block.push(next);
        }
        return { text: block.join("\n"), mode: "all" };
    }

    const before = text.lastIndexOf("\n\n", index);
    const after = text.indexOf("\n\n", index);
    return { text: text.slice(before === -1 ? 0 : before + 2, after === -1 ? text.length : after), mode: "subject" };
}

export function regionsFor(text: string, occurrences: Occurrence[], queryType: QueryType): Region[] {
    if (queryType === "direct") return [{ text, mode: "all" }];
    if (queryType === "comparison") return [{ text, mode: "subject" }];

    const regions: Region[] = [];
    for (const occurrence of occurrences) {
        const region = blockAround(text, occurrence.index);
        if (!regions.some((r) => r.text === region.text)) regions.push(region);
    }
    return regions;
}

export function candidateSentences(region: Region, names: string[]): Sentence[] {
    const sentences = splitSentences(region.text);
    if (region.mode === "all") return sentences;
    const kept: Sentence[] = [];
    let previousNamed = false;
    for (const sentence of sentences) {
        const named = findNameMatches(sentence.text, names).some((m) => m.exact);
        if (named || (previousNamed && PRONOUN_FOLLOWUP.test(sentence.text))) kept.push(sentence);
        previousNamed = named || (previousNamed && PRONOUN_FOLLOWUP.test(sentence.text));
    }
    return kept;
}
