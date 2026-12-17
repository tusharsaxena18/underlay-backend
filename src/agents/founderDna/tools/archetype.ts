// src\agents\founderDna\tools\archetype.ts
// A small fixed taxonomy so results are comparable across evaluations (spec §3). Rules are applied in a fixed
// precedence; rules that also matched are listed as evidence, so nothing is hidden by the single label.
// Only roles, companies and dates are used: never age, gender, ethnicity, nationality or school prestige.
import type { ArchetypeResult, ExperienceEntry, FounderRecord, IdentityResolution } from "../../../types/founderDna";
import { companiesMatch, isFounderTitle, titleFamilies } from "./matching";

export interface ArchetypeInput {
    record: FounderRecord | null;
    identity: IdentityResolution;
    claimedRole: string;
    startupName: string;
    /** Companies an LLM judged to be in the startup's industry; null when that could not be judged. */
    relatedCompanies: string[] | null;
    domainYears: number;
    now: Date;
}

const isTechnical = (title: string | null): boolean => title !== null && titleFamilies(title).has("technical");

function yearsAt(entries: ExperienceEntry[], now: Date): number {
    const nowMonths = now.getFullYear() * 12 + now.getMonth();
    let months = 0;
    for (const e of entries) {
        if (!e.start) continue;
        const start = e.start.year * 12 + ((e.start.month ?? 1) - 1);
        const end = e.current ? nowMonths : e.end ? e.end.year * 12 + ((e.end.month ?? 12) - 1) : null;
        if (end !== null && end >= start) months += end - start + 1;
    }
    return months / 12;
}

const describe = (e: ExperienceEntry): string => `${e.title ?? "role"} at ${e.company}${e.start ? ` from ${e.start.year}` : ""} (${e.source_url})`;

export function classifyArchetype(input: ArchetypeInput): ArchetypeResult {
    const { record, identity } = input;
    if (identity.status !== "resolved" || !record || record.experience.length === 0) {
        return { value: "insufficient_evidence", evidence: [identity.status === "resolved" ? "No public work history was found." : "Identity not resolved."], confidence: 0 };
    }

    const prior = record.experience.filter((e) => !companiesMatch(e.company, input.startupName));
    const priorFounding = prior.filter((e) => isFounderTitle(e.title));
    const currentTechnical = isTechnical(input.claimedRole) || record.experience.some((e) => e.current && companiesMatch(e.company, input.startupName) && isTechnical(e.title));
    const priorTechnical = prior.filter((e) => isTechnical(e.title));
    const related = input.relatedCompanies;
    const domainEntries = related ? prior.filter((e) => related.some((c) => companiesMatch(c, e.company))) : [];
    const domainYears = yearsAt(domainEntries, input.now);

    const matches: { value: ArchetypeResult["value"]; deciding: ExperienceEntry[]; evidence: string }[] = [];
    if (priorFounding.length > 0) {
        matches.push({ value: "repeat_founder", deciding: priorFounding, evidence: `Founder role before this startup: ${priorFounding.map(describe).join("; ")}` });
    }
    if (currentTechnical && priorTechnical.length > 0) {
        matches.push({ value: "technical_cofounder", deciding: priorTechnical, evidence: `Technical role here and before: ${priorTechnical.map(describe).join("; ")}` });
    }
    if (domainYears >= input.domainYears) {
        matches.push({ value: "domain_expert", deciding: domainEntries, evidence: `${domainYears.toFixed(1)} years in related companies: ${domainEntries.map(describe).join("; ")}` });
    }

    const notes = related === null ? ["Industry overlap could not be judged (no startup description), so domain_expert was not evaluated."] : [];
    const chosen = matches[0] ?? { value: "first_time_founder" as const, deciding: record.experience, evidence: "No earlier founder, technical or same-industry track record in the public work history." };
    const profileShare = chosen.deciding.length === 0 ? 0 : chosen.deciding.filter((e) => e.provenance === "profile").length / chosen.deciding.length;
    // Snippet-only evidence still counts, at half weight: it is real but less complete than a profile.
    const confidence = Math.round(identity.confidence * (0.5 + 0.5 * profileShare) * 100) / 100;

    return { value: chosen.value, evidence: [chosen.evidence, ...matches.slice(1).map((m) => `Also matches ${m.value}: ${m.evidence}`), ...notes], confidence };
}
