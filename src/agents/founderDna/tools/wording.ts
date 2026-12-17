// src\agents\founderDna\tools\wording.ts
// Fixed phrasings for statements about real people. They are constants, not LLM output, so the agent never
// words an unverifiable claim as false, a gap as a red flag, or an adverse hit as a finding of guilt.

export const UNVERIFIABLE_NOTE = "No public record found either way. This is not evidence the claim is false.";
export const GAP_NOTE = "Gap in public employment record. Flagged as a data point, no judgment implied.";

export const unverifiableExitFlag = (company: string, acquirer: string): string =>
    `Claimed exit of ${company} to ${acquirer} not found in public records — unverifiable, not evidence the claim is false.`;

export const mismatchFlag = (claim: string, note: string): string => `Claim "${claim}" is contradicted by a public record: ${note}`;

export const adverseHitFlag = (category: string, anchors: string[], url: string): string =>
    `Adverse news hit (${category}), matched on ${anchors.join(", ")}: ${url}. Human review required before relying on it.`;

export const ambiguousIdentityFlag = "Several public profiles match this name; identity not resolved, so no public-record checks were made.";
export const unresolvedIdentityFlag = "Identity could not be confirmed from public sources; all claims are unverifiable and no public-record checks were made.";
export const providedUrlMismatchFlag = "The LinkedIn URL provided does not match the claimed name or startup.";
