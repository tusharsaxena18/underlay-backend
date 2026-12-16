// Deterministic fact check for LLM drafts. A draft may only state what the founder's profile supports: every number,
// funding stage and cited fact must trace to a provided value, no unverifiable superlatives, and no competitor other
// than the one a comparison is about. Text quoted from the questions being answered is exempt, since the founder did
// not write it and the draft has to restate it.
import { normalizeStage } from "../../tools/facts";
import { escapeRegExp } from "../../tools/text";
import type { DraftRequest, RenderedDraft } from "../../../../types/aiVisibilityAdvisor";
import type { AdvisorConfig } from "../config";

export interface ValidationContext {
    /** Every competitor named in the audit input. */
    competitors: string[];
    config: AdvisorConfig;
}

/** Whole-word, case-insensitive match that also works for phrases starting or ending in a symbol, such as "#1". */
const wholeWord = (phrase: string): RegExp => new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(phrase)}(?![A-Za-z0-9])`, "i");

/** Numbers as canonical strings: "10,000" and "10000" are the same claim, as are "19" and "19.00". */
function numbersIn(text: string): string[] {
    return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((raw) => {
        const value = Number(raw.replace(/,/g, ""));
        return Number.isFinite(value) ? String(value) : raw;
    });
}

const STAGE_PATTERN = /\b(pre-?seed|seed|series\s+[a-e])\b/gi;
const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();

function withoutQuestions(content: string, questions: string[]): string {
    return questions.reduce((text, q) => (q.trim() ? text.replace(new RegExp(escapeRegExp(q.trim()), "gi"), " ") : text), content);
}

export function validateDraft(draft: RenderedDraft, request: DraftRequest, ctx: ValidationContext): string[] {
    const problems: string[] = [];
    const limits = ctx.config.drafts;
    const content = draft.content.trim();

    if (content.length < limits.min_chars) problems.push("the draft is empty or too short");
    if (content.length > limits.max_chars) problems.push(`the draft is too long (${content.length} characters, limit ${limits.max_chars})`);

    // Markdown list markers ("1. ", "2) ") are structure, not claims.
    const checked = withoutQuestions(content, request.questions).replace(/^\s*\d+[.)]\s/gm, " ");

    const sources = [
        ...request.facts.map((f) => f.value),
        ...request.questions,
        request.startup_name, request.category, request.icp, request.problem_statement,
        request.competitor ?? "",
    ];
    const allowedNumbers = new Set(sources.flatMap(numbersIn));
    const invented = [...new Set(numbersIn(checked).filter((n) => !allowedNumbers.has(n)))];
    if (invented.length > 0) problems.push(`states numbers not in your profile: ${invented.join(", ")}`);

    const stageFact = request.facts.find((f) => f.field === "current_stage");
    const currentStage = stageFact ? normalizeStage(stageFact.value) : null;
    const wrongStages = [...new Set((checked.match(STAGE_PATTERN) ?? []).filter((m) => normalizeStage(m) !== currentStage))];
    if (wrongStages.length > 0) problems.push(`mentions funding stage ${wrongStages.map((s) => `"${s}"`).join(", ")}, which is not your current stage`);

    for (const phrase of limits.banned_phrases) {
        if (wholeWord(phrase).test(checked)) problems.push(`uses the unverifiable claim "${phrase}"`);
    }

    const allowedRival = request.competitor ? normalize(request.competitor) : null;
    for (const rival of ctx.competitors) {
        const name = normalize(rival);
        if (name === allowedRival || name === normalize(request.startup_name)) continue;
        if (wholeWord(rival).test(checked)) problems.push(`names competitor "${rival}", which this draft is not about`);
    }

    for (const used of draft.facts_used) {
        const fact = request.facts.find((f) => f.field === used.field);
        if (!fact) {
            problems.push(`cites a fact not in your profile: ${used.field}`);
            continue;
        }
        const truth = normalize(fact.value);
        const claimed = normalize(used.value);
        if (!truth.includes(claimed) && !claimed.includes(truth)) problems.push(`cites ${used.field} as "${used.value}", which does not match your profile`);
    }
    return problems;
}
