// src\agents\founderDna\tools\claims.ts
// Claim cross-referencing is deterministic and pure over (claim, record, evidence), so it can later move into the
// shared claim-verification tool the roadmap plans. "mismatch" needs a public record that positively contradicts
// the claim; missing evidence is always "unverifiable" (spec §3).
import type {
    Claim,
    ClaimCheck,
    ClaimResult,
    ExperienceEntry,
    ExtractedClaim,
    FounderRecord,
    SearchResult,
} from "../../../types/founderDna";
import type { FounderDnaConfig } from "../config";
import { companiesMatch, containsPhrase, institutionsMatch, normalizeText, titlesShareFamily } from "./matching";
import { UNVERIFIABLE_NOTE } from "./wording";

/** Drops claims whose quote is not in the founder's text, so the model cannot add claims nobody made. */
export function finalizeClaims(extracted: ExtractedClaim[], background: string): { claims: Claim[]; dropped: number } {
    const source = normalizeText(background);
    const kept = extracted.filter((c) => {
        const quote = normalizeText(c.quote);
        return quote.length > 0 && source.includes(quote);
    });
    return { claims: kept.map((c, i) => ({ ...c, id: `c${i + 1}` })), dropped: extracted.length - kept.length };
}

/** Companies the founder claims to have worked at, other than the startup itself. */
export function priorCompanies(claims: Claim[], startupName: string): string[] {
    const companies: string[] = [];
    for (const { company } of claims) {
        if (company && !companiesMatch(company, startupName) && !companies.some((c) => companiesMatch(c, company))) companies.push(company);
    }
    return companies;
}

const ACQUISITION = /\b(acquir\w*|acquisition|merged with|merges with|bought|buys)\b/i;

/** Exit claims need their own targeted news queries; everything else is checked against the record. */
export const exitQuery = (claim: Claim): string | null =>
    claim.type === "exit" && claim.company && claim.acquirer ? `"${claim.company}" "${claim.acquirer}" acquired` : null;

type FieldResult = ClaimCheck["field_results"][number];

function combine(fields: FieldResult[]): ClaimResult {
    if (fields.some((f) => f.result === "mismatch")) return "mismatch";
    // A claim is a match only when every fact it states was found; a partly checked claim stays unverifiable.
    return fields.length > 0 && fields.every((f) => f.result === "match") ? "match" : "unverifiable";
}

function check(claim: Claim, result: ClaimResult, fields: FieldResult[], evidence: { source: string; quote: string; confidence: number } | null, note: string): ClaimCheck {
    return {
        claim_id: claim.id,
        claim: claim.text,
        type: claim.type,
        result,
        field_results: fields,
        source: evidence?.source ?? null,
        evidence_quote: evidence?.quote ?? null,
        confidence: result === "unverifiable" ? null : evidence?.confidence ?? null,
        note: result === "unverifiable" ? `${note ? `${note} ` : ""}${UNVERIFIABLE_NOTE}` : note,
    };
}

const unverifiable = (claim: Claim, fields: FieldResult[], note: string): ClaimCheck => check(claim, "unverifiable", fields, null, note);

function compareYear(field: string, claimed: number | null, verified: number | null): FieldResult | null {
    if (claimed === null) return null;
    if (verified === null) return { field, claimed, verified: null, result: "unverifiable" };
    return { field, claimed, verified, result: Math.abs(claimed - verified) <= 1 ? "match" : "mismatch" };
}

function checkEmployment(claim: Claim, record: FounderRecord, config: FounderDnaConfig, now: Date): ClaimCheck {
    if (!claim.company) return unverifiable(claim, [], "The claim names no company to check.");
    const entries = record.experience.filter((e) => companiesMatch(e.company, claim.company!));
    if (entries.length === 0) {
        return unverifiable(claim, [{ field: "company", claimed: claim.company, verified: null, result: "unverifiable" }], `${claim.company} is not in the public work history found.`);
    }

    const fields: FieldResult[] = [{ field: "company", claimed: claim.company, verified: entries[0]!.company, result: "match" }];
    // A founding claim states a founder title even when it does not spell one out.
    const claimedTitle = claim.title ?? (claim.type === "founding" ? "founder" : null);
    let entry: ExperienceEntry = entries[0]!;
    if (claimedTitle) {
        const titled = entries.filter((e) => e.title !== null);
        const matching = titled.find((e) => titlesShareFamily(claimedTitle, e.title!));
        if (matching) {
            entry = matching;
            fields.push({ field: "title", claimed: claimedTitle, verified: matching.title, result: "match" });
        } else if (titled.length === entries.length) {
            // Every record of the role has a title, and none is in the claimed family: a positive contradiction.
            entry = titled[0]!;
            fields.push({ field: "title", claimed: claimedTitle, verified: titled.map((e) => e.title).join("; "), result: "mismatch" });
        } else {
            fields.push({ field: "title", claimed: claimedTitle, verified: null, result: "unverifiable" });
        }
    }

    const start = compareYear("start_year", claim.start_year, entry.start?.year ?? null);
    if (start) fields.push(start);
    if (claim.end_year !== null) {
        if (entry.current) {
            // The record says the role is ongoing; a claimed end more than a year ago contradicts it.
            fields.push({ field: "end_year", claimed: claim.end_year, verified: "present", result: claim.end_year >= now.getFullYear() - 1 ? "match" : "mismatch" });
        } else {
            fields.push(compareYear("end_year", claim.end_year, entry.end?.year ?? null)!);
        }
    }

    const result = combine(fields);
    const evidence = { source: entry.source_url, quote: entry.quote, confidence: config.confidence.provenance[entry.provenance] };
    const contradicted = fields.filter((f) => f.result === "mismatch").map((f) => `${f.field}: claimed ${f.claimed}, record shows ${f.verified}`);
    const note = result === "mismatch" ? contradicted.join("; ") : result === "match" ? "Every stated fact matches the public record." : "Only part of the claim could be checked.";
    return check(claim, result, fields, evidence, note);
}

function checkExit(claim: Claim, evidence: SearchResult[], config: FounderDnaConfig): ClaimCheck {
    if (!claim.company || !claim.acquirer) return unverifiable(claim, [], "The claim does not name both the company and the acquirer.");
    const hit = evidence.find((r) => {
        const text = `${r.title} ${r.snippet}`;
        return containsPhrase(text, claim.company!) && containsPhrase(text, claim.acquirer!) && ACQUISITION.test(text);
    });
    if (!hit) {
        return unverifiable(claim, [{ field: "acquirer", claimed: claim.acquirer, verified: null, result: "unverifiable" }], "No public report of this acquisition was found.");
    }

    const fields: FieldResult[] = [{ field: "acquirer", claimed: claim.acquirer, verified: claim.acquirer, result: "match" }];
    if (claim.exit_year !== null) {
        const text = `${hit.title} ${hit.snippet} ${hit.published_at ?? ""}`;
        const years = [...text.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => Number(m[0]));
        const near = years.find((y) => Math.abs(y - claim.exit_year!) <= 1);
        // A report that names other years does not contradict the claim: it may be a later article.
        fields.push({ field: "exit_year", claimed: claim.exit_year, verified: near ?? null, result: near !== undefined ? "match" : "unverifiable" });
    }
    const result = combine(fields);
    return check(claim, result, fields, { source: hit.url, quote: hit.title, confidence: config.confidence.provenance.news },
        result === "match" ? "A published report names both companies in an acquisition." : "The acquisition is reported, but not every stated detail could be checked.");
}

function checkEducation(claim: Claim, record: FounderRecord, config: FounderDnaConfig): ClaimCheck {
    if (!claim.institution) return unverifiable(claim, [], "The claim names no institution.");
    const entry = record.education.find((e) => institutionsMatch(e.institution, claim.institution!));
    if (!entry) {
        // Profiles often omit education, so absence is never a contradiction.
        return unverifiable(claim, [{ field: "institution", claimed: claim.institution, verified: null, result: "unverifiable" }], `${claim.institution} is not in the public education history found.`);
    }
    return check(claim, "match", [{ field: "institution", claimed: claim.institution, verified: entry.institution, result: "match" }],
        { source: entry.source_url, quote: entry.institution, confidence: config.confidence.provenance.profile }, "The institution matches the public record.");
}

export function crossReference(claim: Claim, record: FounderRecord, exitEvidence: SearchResult[], config: FounderDnaConfig, now: Date): ClaimCheck {
    switch (claim.type) {
        case "role":
        case "company":
        case "founding":
            return checkEmployment(claim, record, config, now);
        case "exit":
            return checkExit(claim, exitEvidence, config);
        case "education":
            return checkEducation(claim, record, config);
        case "other":
            return unverifiable(claim, [], "This kind of statement is not checked against public records.");
    }
}

/** Every claim when identity is not resolved: checking someone else's record would be worse than not checking. */
export const unverifiableForUnresolved = (claims: Claim[]): ClaimCheck[] =>
    claims.map((claim) => unverifiable(claim, [], "Identity not resolved, so no record was checked."));
