// src\agents\aiVisibility\tools\parsing\claims.ts
// Rule-based extraction of structured factual claims. It only records what the response says (with the exact
// quote); deciding whether a claim is right is the accuracy diff's job, in code, against the ground truth.
import type { ExtractedClaims, QueryType } from "../../../../types/aiVisibility";
import { extractPricing, normalizeStage } from "../facts";
import { escapeRegExp, splitSentences, tokenize, type Sentence } from "../text";
import { findNameMatches, type Occurrence } from "./mentions";
import { candidateSentences, LIST_ITEM, regionsFor, stripMarkup, type Region } from "./regions";

const FOUNDING = /\b(?:founded|established|launched|started|created|incorporated|formed)\b[^.\n]{0,50}?\b((?:19|20)\d{2})\b/i;
const FUNDING_CUE = /\b(raised|funding|funded|round|stage|backed|series|seed|bootstrapped|valuation)\b/i;
const PRICING_CUE = /(pric|cost|[$€£]\d|per (month|year|seat|user)|\/(month|mo|year|seat|user)|subscription|freemium|free (plan|tier|version)|\bplans?\b|billed|pay[- ]as)/i;
const DIFFERENTIATOR_CUE = /(key (features?|differentiators?|strengths?)|stands? out|known for|what sets|sets (it|them) apart|main features?|features include|differentiat\w+|specializ\w+ in|focus(es|ed)? on)/i;
const DEFINITIONAL_AFTER = /^\s*(?:\*\*|__|\*|")?\s*[,:\-—]?\s*(?:is|are|was|offers|provides|helps|lets|allows|enables|builds|makes|uses|focuses|specializes|(?:a|an|the)\b)/i;

const MIN_DESCRIPTION_TOKENS = 3;

/**
 * Whether a sentence can be the product description. Pricing, founding and funding sentences have their own fields and
 * say nothing about what the product is (Canva's "offers a tiered pricing structure" and "was founded in 2013" were both
 * judged as wrong descriptions), and a "Name: The Title-Case Label" section heading is a label, not a description.
 */
function describesProduct(text: string, names: string[]): boolean {
    if (PRICING_CUE.test(text) || FOUNDING.test(text) || FUNDING_CUE.test(text)) return false;
    for (const name of names) {
        const label = new RegExp(`^\\W*${escapeRegExp(name)}\\W*[:：]\\s*(.+)$`, "i").exec(text.trim());
        if (!label) continue;
        const words = (label[1] ?? "").replace(/["“”*_]/g, "").split(/[\s-]+/).filter((w) => w.length >= 4);
        if (words.length > 0 && words.every((w) => /^\p{Lu}/u.test(w))) return false;
    }
    return true;
}

const MAX_ITEMS = 8;
const MAX_ITEM_CHARS = 80;

function listItemsAfter(regionText: string, cue: Sentence): string[] {
    const items: string[] = [];
    for (const line of regionText.slice(cue.end).split("\n").slice(1)) {
        if (line.trim() === "") {
            if (items.length > 0) break;
            continue;
        }
        if (!LIST_ITEM.test(line)) {
            if (items.length > 0) break;
            continue;
        }
        const item = stripMarkup(line.replace(LIST_ITEM, ""));
        if (item) items.push(item.slice(0, MAX_ITEM_CHARS));
        if (items.length >= MAX_ITEMS) break;
    }
    return items;
}

function inlineItems(cue: Sentence): string[] {
    const afterCue = cue.text.replace(DIFFERENTIATOR_CUE, "").replace(/^[\s:,\-—]+/, "");
    return stripMarkup(afterCue)
        .split(/,|;|\band\b/i)
        .map((item) => item.trim().replace(/\.$/, "").slice(0, MAX_ITEM_CHARS))
        .filter((item) => item.length > 2)
        .slice(0, MAX_ITEMS);
}

function extractFromRegion(region: Region, names: string[], claims: ExtractedClaims): void {
    const sentences = candidateSentences(region, names);

    if (!claims.founding_year) {
        for (const sentence of sentences) {
            const match = FOUNDING.exec(sentence.text);
            if (match?.[1]) {
                claims.founding_year = { value: Number(match[1]), quote: sentence.text };
                break;
            }
        }
    }

    if (!claims.current_stage) {
        const sentence = sentences.find((s) => FUNDING_CUE.test(s.text) && normalizeStage(s.text) !== null);
        const stage = sentence ? normalizeStage(sentence.text) : null;
        if (sentence && stage) claims.current_stage = { value: stage, quote: sentence.text };
    }

    if (!claims.pricing_model) {
        const priced = sentences.filter((s) => PRICING_CUE.test(s.text)).slice(0, 3);
        const pricing = priced.length ? extractPricing(priced.map((s) => s.text).join(" ")) : null;
        if (pricing && priced[0]) claims.pricing_model = { value: pricing, quote: priced[0].text };
    }

    if (!claims.product_description) {
        const candidates = sentences.filter((s) => describesProduct(s.text, names));
        const defining = candidates.find((s) => {
            const match = findNameMatches(s.text, names).find((m) => m.exact);
            return match !== undefined && DEFINITIONAL_AFTER.test(s.text.slice(match.index + match.length, match.index + match.length + 40));
        });
        // Fallback (direct answers and list entries): the first sentence naming the startup that says something besides the
        // name, so a bare heading like "### 1. Ledgerly" is never taken for a description.
        const substantive = (sentence: Sentence): boolean => {
            const matches = findNameMatches(sentence.text, names).filter((m) => m.exact);
            if (matches.length === 0) return false;
            const rest = matches.reduceRight((text, m) => `${text.slice(0, m.index)} ${text.slice(m.index + m.length)}`, sentence.text);
            return tokenize(stripMarkup(rest)).length >= MIN_DESCRIPTION_TOKENS;
        };
        const chosen = defining ?? (region.mode === "all" ? candidates.find(substantive) : undefined);
        if (chosen) claims.product_description = { value: stripMarkup(chosen.text), quote: chosen.text };
    }

    if (!claims.key_differentiators) {
        const cue = sentences.find((s) => DIFFERENTIATOR_CUE.test(s.text));
        if (cue) {
            const items = /[:：]\s*$/.test(cue.text) || LIST_ITEM.test(region.text.slice(cue.end).split("\n")[1] ?? "")
                ? listItemsAfter(region.text, cue)
                : inlineItems(cue);
            if (items.length > 0) claims.key_differentiators = { value: items, quote: cue.text };
        }
    }
}

export function extractClaims(text: string, occurrences: Occurrence[], queryType: QueryType, names: string[]): ExtractedClaims {
    const claims: ExtractedClaims = {};
    for (const region of regionsFor(text, occurrences, queryType)) extractFromRegion(region, names, claims);
    return claims;
}

/** Context text used for framing and misattribution checks: only the parts about the subject. */
export function contextText(text: string, occurrences: Occurrence[], queryType: QueryType, names: string[]): string {
    return regionsFor(text, occurrences, queryType)
        .flatMap((region) => candidateSentences(region, names).map((s) => s.text))
        .join(" ");
}

export { splitSentences };
