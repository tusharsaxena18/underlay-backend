// src\agents\aiVisibility\tools\parsing\framing.ts
// Rule-based framing label from the language around the subject's mentions.
import type { Framing } from "../../../../types/aiVisibility";

export interface FramingResult {
    framing: Framing;
    confidence: number;
}

const RECOMMENDED = /\b(highly recommend\w*|top (pick|choice)|best (choice|option|fit|for|overall)|great (choice|option|fit)|excellent|ideal(ly)?|stands? out|leading|standout|strong (choice|option|contender)|go-to|worth (a look|considering|trying)|well[- ]suited|i('d| would) (suggest|recommend)|recommended)\b/i;
const CAVEATED = /\b(however|but|although|though|limited|lacks?|may not|might not|not as|less (suitable|mature|established)|newer|smaller|fewer|drawbacks?|downsides?|concerns?|keep in mind|be aware|caveat|only (supports|works)|early[- ]stage|still (growing|developing))\b/i;
const NEGATIVE = /\b(not recommended|avoid|poor(ly)?|unreliable|scam|fraud|terrible|worst|disappointing|bad reviews|complaints|shut down|discontinued|defunct|abandoned|does(n't| not) (work|deliver))\b/i;

/** `text` is the language around the mentions (see regions.ts), not the whole response. */
export function classifyFraming(text: string): FramingResult {
    const negative = NEGATIVE.test(text);
    const caveated = CAVEATED.test(text);
    const recommended = RECOMMENDED.test(text);

    if (negative) return { framing: "negative", confidence: recommended ? 0.5 : 0.8 };
    if (caveated) return { framing: "caveated", confidence: recommended ? 0.7 : 0.8 };
    if (recommended) return { framing: "recommended", confidence: 0.85 };
    return { framing: "neutral_listing", confidence: 0.7 };
}
