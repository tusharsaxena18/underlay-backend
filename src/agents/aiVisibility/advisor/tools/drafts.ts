// LLM drafts for the plan's actions: fact sheet, FAQ, comparison outline and listing copy. The model is given only the
// founder's ground truth and the audit's own questions, and every draft must pass the deterministic fact check
// (validateDraft). A failing draft gets one regeneration with the problems listed; if it fails again it is dropped and
// the action keeps its steps. Drafting never removes or reorders actions.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { invokeStructured } from "../../../../services/structuredLlm";
import type { RunError, VisibilityQuery } from "../../../../types/aiVisibility";
import {
    DraftResponseSchema,
    fieldLabel,
    type AdvisorAction,
    type DraftFn,
    type DraftRequest,
    type DraftResponse,
    type LlmDraftKind,
    type RenderedDraft,
} from "../../../../types/aiVisibilityAdvisor";
import type { AIVisibilityInput } from "../../../../types/schema";
import { errorMessage } from "../../graph/context";
import type { AdvisorConfig } from "../config";
import { renderDraft, structureProblems } from "./renderDraft";
import { validateDraft } from "./validateDraft";

const KIND_BRIEF: Record<LlmDraftKind, string> = {
    fact_sheet: "A canonical 'About' block (80-150 words) the founder can paste on their website, G2 and LinkedIn so every page states the same facts. Use one or two sections with an empty heading, the text in body and no bullets.",
    faq: "An FAQ: exactly one section per question below. Each section's heading is the question copied word for word, and its body is a 2-4 sentence answer explaining how the startup helps. No bullets.",
    comparison_outline: "An outline for an honest comparison page: 3-5 sections with short headings (for example 'Who each product is for', 'Pricing', 'Key differences'), each with one or two bullets. Write '[fill in]' wherever a fact about the competitor would be needed.",
    listing_copy: "A short listing description (50-120 words) for the listing site named below. Use one section with an empty heading, the text in body and no bullets.",
};

/** The facts a draft may use: the founder's ground truth, nothing inferred. */
export function profileFacts(snapshot: AIVisibilityInput): DraftRequest["facts"] {
    const gt = snapshot.ground_truth;
    const website = gt.website_url ?? snapshot.public_surfaces?.website ?? null;
    const differentiators = (gt.key_differentiators ?? []).filter((d) => d.trim().length > 0);
    const facts: DraftRequest["facts"] = [];
    if (gt.product_description) facts.push({ field: "product_description", value: gt.product_description });
    if (differentiators.length > 0) facts.push({ field: "key_differentiators", value: differentiators.join(", ") });
    if (gt.pricing_model) facts.push({ field: "pricing_model", value: gt.pricing_model });
    if (gt.current_stage) facts.push({ field: "current_stage", value: gt.current_stage });
    if (gt.founding_year !== undefined) facts.push({ field: "founding_year", value: String(gt.founding_year) });
    if (website) facts.push({ field: "website", value: website });
    return facts;
}

export function buildDraftPrompt(request: DraftRequest): string {
    const facts = request.facts.length > 0
        ? request.facts.map((f) => `- ${f.field} (${fieldLabel(f.field)}): ${f.value}`).join("\n")
        : "- (no facts provided)";
    const questions = request.questions.length > 0 ? `\nQuestions to answer, word for word:\n${request.questions.map((q) => `- ${q}`).join("\n")}\n` : "";
    const retry = request.problems.length > 0
        ? `\nYour previous draft was rejected by a fact check for these reasons. Fix every one:\n${request.problems.map((p) => `- ${p}`).join("\n")}\n`
        : "";
    return `You write marketing copy for ${request.startup_name}, a ${request.category} for ${request.icp} that helps with ${request.problem_statement}.

Task: ${KIND_BRIEF[request.kind]}${request.competitor ? `\nCompetitor to compare with: ${request.competitor}` : ""}${request.surface ? `\nListing site: ${request.surface}` : ""}

Facts you may use:
${facts}
${questions}${retry}
Rules:
- Use only the facts listed above. Do not add numbers, prices, dates, customer counts, funding stages, awards or rankings that are not listed.
- No superlatives or unverifiable claims ("best", "#1", "leading", "fastest", "guaranteed").
- Do not name any other company${request.competitor ? ` except ${request.competitor}` : ""}.
- Plain, neutral language. Plain text only in headings, bodies and bullets: no markdown symbols, no line breaks.
Return the draft as "sections" (each with heading, body and bullets; use "" or [] when a part is unused) and list every fact you used as "facts_used" (field and value, exactly as listed above).`;
}

export function createDrafter(model: BaseChatModel, options: { timeoutMs?: number; attempts?: number } = {}): DraftFn {
    return (request) => invokeStructured(model, DraftResponseSchema, "ai_visibility_advisor_draft", buildDraftPrompt(request), {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
    });
}

export interface DraftActionsInput {
    actions: AdvisorAction[];
    inputSnapshot: AIVisibilityInput;
    queries: VisibilityQuery[];
    draft: DraftFn;
    config: AdvisorConfig;
}

export interface DraftActionsResult {
    actions: AdvisorAction[];
    limitations: string[];
    errors: RunError[];
    calls: number;
}

interface Job {
    action: AdvisorAction;
    request: DraftRequest;
}

/** Which kind of draft an action gets, if any. The competitor comes from the action's verification metric. */
function draftTarget(action: AdvisorAction): { kind: LlmDraftKind; competitor: string | null; key: string } | null {
    if (action.status !== "todo" || action.draft) return null;
    switch (action.category) {
        case "fix_facts":
        case "fix_consistency":
            // One canonical fact sheet covers every fact correction in the plan.
            return { kind: "fact_sheet", competitor: null, key: "fact_sheet" };
        case "create_content":
            return action.action_id === "a_create_content_discovery" ? { kind: "faq", competitor: null, key: "faq" } : null;
        case "competitive_content": {
            const competitor = /^competitive_gap\.(.+)\.queries_they_win$/.exec(action.verification.metric)?.[1] ?? null;
            return competitor ? { kind: "comparison_outline", competitor, key: `comparison:${competitor}` } : null;
        }
        case "get_listed":
            return action.surface ? { kind: "listing_copy", competitor: null, key: `listing:${action.surface}` } : null;
        default:
            return null;
    }
}

/** Runs tasks with at most `limit` in flight; results keep the input order whatever finishes first. */
async function pool<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next;
            next += 1;
            results[index] = await task(items[index] as T);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

export async function draftActions(input: DraftActionsInput): Promise<DraftActionsResult> {
    const { actions, inputSnapshot, queries, config } = input;
    const questionText = new Map(queries.map((q) => [q.query_id, q.text]));
    const facts = profileFacts(inputSnapshot);

    const jobs: Job[] = [];
    const seen = new Set<string>();
    for (const action of actions) {
        const target = draftTarget(action);
        if (!target || seen.has(target.key)) continue;
        seen.add(target.key);
        const questions = target.kind === "faq" || target.kind === "comparison_outline"
            ? action.verification.query_ids.map((id) => questionText.get(id)).filter((q): q is string => q !== undefined).slice(0, 5)
            : [];
        jobs.push({
            action,
            request: {
                action_id: action.action_id,
                kind: target.kind,
                startup_name: inputSnapshot.startup_name,
                category: inputSnapshot.category,
                icp: inputSnapshot.icp,
                problem_statement: inputSnapshot.problem_statement,
                facts,
                questions,
                competitor: target.competitor,
                surface: target.kind === "listing_copy" ? action.surface : null,
                problems: [],
            },
        });
    }

    const budget = config.drafts.max_llm_drafts;
    const budgetNote = jobs.length > budget
        ? [`${jobs.length - budget} more action(s) could have had a draft; the limit is ${budget} per plan to stay within free-tier quota.`]
        : [];
    const draftNotes: string[] = [];
    const selected = jobs.slice(0, budget);
    const ctx = { competitors: inputSnapshot.competitors, config };
    const errors: RunError[] = [];
    let calls = 0;

    const outcomes = await pool(selected, config.drafts.concurrency, async ({ action, request }) => {
        // Structure is checked on the model's sections, facts on the rendered text a founder would publish.
        const review = (response: DraftResponse): { rendered: RenderedDraft; problems: string[] } => {
            const rendered = { content: renderDraft(request.kind, response.sections), facts_used: response.facts_used };
            return { rendered, problems: [...structureProblems(request, response.sections, config), ...validateDraft(rendered, request, ctx)] };
        };
        try {
            calls += 1;
            let { rendered, problems } = review(await input.draft(request));
            if (problems.length > 0) {
                calls += 1;
                ({ rendered, problems } = review(await input.draft({ ...request, problems })));
            }
            if (problems.length > 0) {
                draftNotes.push(`The draft for ${action.action_id} was dropped after one retry because it ${problems.join("; ")}.`);
                return null;
            }
            return {
                actionId: action.action_id,
                draft: {
                    kind: request.kind,
                    content: rendered.content,
                    facts_used: rendered.facts_used,
                    generated_by: "llm" as const,
                    validation: { passed: true, problems: [] },
                    needs_review: true as const,
                },
            };
        } catch (error) {
            const message = `the draft for ${action.action_id} could not be generated (${errorMessage(error)})`;
            errors.push({ node: "draft_content", message });
            draftNotes.push(`${message[0]?.toUpperCase()}${message.slice(1)}; the action's steps still apply.`);
            return null;
        }
    });

    const drafts = new Map(outcomes.filter((o): o is NonNullable<typeof o> => o !== null).map((o) => [o.actionId, o.draft]));
    return {
        actions: actions.map((a) => {
            const draft = drafts.get(a.action_id);
            return draft ? { ...a, draft } : a;
        }),
        // Notes arrive in completion order; sorting keeps the plan reproducible.
        limitations: [...budgetNote, ...draftNotes.sort()],
        errors: errors.sort((a, b) => a.message.localeCompare(b.message)),
        calls,
    };
}
