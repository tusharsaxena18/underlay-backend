// src\agents\aiVisibility\tools\parsing\position.ts
// Position of the first mention: 1 / rank when it sits in a list, otherwise 1 - (offset / length) in prose.
export interface PositionResult {
    score: number;
    basis: "list_rank" | "prose_offset";
}

const LIST_ITEM = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:[-*•]|\d+[.)])\s+/;
const EXPLICIT_NUMBER = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(\d+)[.)]/;

export function computePosition(text: string, firstMentionIndex: number): PositionResult {
    const lines = text.split("\n");
    const itemLines: { start: number; end: number; block: number }[] = [];
    let offset = 0;
    let block = 0;
    let previousWasItem = false;
    for (const line of lines) {
        const isItem = LIST_ITEM.test(line);
        if (isItem) {
            if (!previousWasItem) block += 1;
            itemLines.push({ start: offset, end: offset + line.length, block });
        }
        previousWasItem = isItem;
        offset += line.length + 1;
    }

    const containing = itemLines.find((item) => item.start <= firstMentionIndex && firstMentionIndex <= item.end);
    if (containing) {
        // "### 3. Name" headings have prose between them, so they never form one contiguous list: trust the number the model wrote.
        const written = EXPLICIT_NUMBER.exec(text.slice(containing.start, containing.end))?.[1];
        const rank = written
            ? Number(written)
            : itemLines.filter((item) => item.block === containing.block).findIndex((item) => item === containing) + 1;
        return { score: 1 / Math.max(1, rank), basis: "list_rank" };
    }

    const length = Math.max(1, text.length);
    return { score: Math.min(1, Math.max(0, 1 - firstMentionIndex / length)), basis: "prose_offset" };
}
