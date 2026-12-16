// Renders a model's structured draft into markdown, and checks its structure. Rendering in code means every heading
// and bullet lands on its own line whatever the model does with whitespace or markdown symbols.
import type { DraftRequest, DraftSection, LlmDraftKind } from "../../../../types/aiVisibilityAdvisor";
import { resolveAdvisorConfig, type AdvisorConfig } from "../config";

/** Kinds pasted as a single block of prose (About text, listing description): headings would not belong there. */
const PROSE_KINDS: readonly LlmDraftKind[] = ["fact_sheet", "listing_copy"];

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
// Markers the model may add itself; the renderer adds its own, so they would otherwise be doubled.
const cleanHeading = (text: string): string => oneLine(text).replace(/^(#+|[-*•]|\d+[.)])\s*/, "").trim();
const cleanBullet = (text: string): string => oneLine(text).replace(/^([-*•]|\d+[.)])\s+/, "").trim();
const sameText = (a: string, b: string): boolean => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();

function blocks(kind: LlmDraftKind, section: DraftSection): string[] {
    const heading = cleanHeading(section.heading);
    const body = oneLine(section.body);
    const bullets = section.bullets.map(cleanBullet).filter((b) => b.length > 0);
    return [
        ...(!PROSE_KINDS.includes(kind) && heading ? [`### ${heading}`] : []),
        ...(body ? [body] : []),
        ...(bullets.length > 0 ? [bullets.map((b) => `- ${b}`).join("\n")] : []),
    ];
}

export function renderDraft(kind: LlmDraftKind, sections: DraftSection[]): string {
    return sections
        .map((section) => blocks(kind, section).join("\n\n"))
        .filter((text) => text.length > 0)
        .join("\n\n");
}

/** Problems with the draft's shape, fed back to the model like fact-check problems. */
export function structureProblems(request: DraftRequest, sections: DraftSection[], config: AdvisorConfig = resolveAdvisorConfig()): string[] {
    const problems: string[] = [];
    if (renderDraft(request.kind, sections).trim().length === 0) return ["the draft has no content"];

    if (request.kind === "faq") {
        for (const question of request.questions) {
            if (!sections.some((s) => sameText(cleanHeading(s.heading), question))) {
                problems.push(`does not answer "${question}" under its own heading (use the question, word for word, as one section's heading)`);
            }
        }
    }
    if (!PROSE_KINDS.includes(request.kind)) {
        for (const section of sections) {
            const heading = cleanHeading(section.heading);
            const isQuestion = request.questions.some((q) => sameText(q, heading));
            if (heading.length > config.drafts.max_heading_chars && !isQuestion) {
                problems.push(`has a heading too long to be a heading ("${heading.slice(0, 60)}..."); split it into separate sections`);
            }
        }
    }
    return problems;
}
