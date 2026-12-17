// src\agents\founderDna\tools\confidence.ts
// Confidence is inherited from identity resolution (spec §3): a clean-looking record about the wrong person is
// worth nothing, so no founder can score above their identity confidence.
import { round } from "../../businessModel/tools/confidence";
import type { ClaimCheck, IdentityResolution } from "../../../types/founderDna";

const NO_CLAIMS_EVIDENCE = 0.6;

export function founderConfidence(identity: IdentityResolution, checks: ClaimCheck[], recordHasEntries: boolean, unresolvedCap: number): number {
    if (identity.status !== "resolved") return round(Math.min(identity.confidence, unresolvedCap));

    // With no claims to check, a found record is moderate evidence on its own, and an empty one is none.
    if (checks.length === 0) return round(Math.min(identity.confidence, recordHasEntries ? NO_CLAIMS_EVIDENCE : 0));

    const evaluated = checks.filter((c) => c.result !== "unverifiable" && c.confidence !== null);
    const coverage = evaluated.length / checks.length;
    const meanCheck = evaluated.length === 0 ? 0 : evaluated.reduce((sum, c) => sum + c.confidence!, 0) / evaluated.length;
    const evidence = 0.5 * meanCheck + 0.5 * coverage;
    return round(Math.min(identity.confidence, evidence));
}

/** Half the mean, half the weakest founder: one well-documented founder cannot hide an unresolved co-founder. */
export function agentConfidence(founderConfidences: number[]): number {
    if (founderConfidences.length === 0) return 0;
    const mean = founderConfidences.reduce((a, b) => a + b, 0) / founderConfidences.length;
    return round(0.5 * mean + 0.5 * Math.min(...founderConfidences));
}
