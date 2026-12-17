// src\agents\founderDna\connectors\apifyProfile.ts
// LinkedIn person profiles through an Apify actor, with the same apify-client the Traction agent uses for
// company pages (src/agents/traction/tools/linkedin.ts). The actor is configurable, so the output mapper accepts
// the two shapes seen in no-cookie profile actors: a flat `experiences[]` row (futurizerush) and a nested
// `profile.position_groups[]` row (atomus).
import { ApifyClient } from "apify-client";
import { z } from "zod";
import type { EducationEntry, ExperienceEntry, ProfileData, YearMonth } from "../../../types/founderDna";
import type { ProfileConnector } from "./types";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Accepts "2014-02", "2017", "2016-06-01", "Jan 2020" and {year, month}; anything else is unknown. */
export function parseYearMonth(value: unknown): YearMonth | null {
    if (value && typeof value === "object") {
        const { year, month } = value as { year?: unknown; month?: unknown };
        return typeof year === "number" ? { year, month: typeof month === "number" ? month : null } : null;
    }
    if (typeof value !== "string") return null;
    const iso = /^(\d{4})(?:-(\d{1,2}))?/.exec(value.trim());
    if (iso) return { year: Number(iso[1]), month: iso[2] ? Number(iso[2]) : null };
    const named = /^([a-z]{3})[a-z]*\.?\s+(\d{4})$/i.exec(value.trim());
    if (named) {
        const month = MONTHS.indexOf(named[1]!.toLowerCase());
        return { year: Number(named[2]), month: month >= 0 ? month + 1 : null };
    }
    return null;
}

const yearOf = (value: unknown): number | null => parseYearMonth(value)?.year ?? null;
const text = z.string().nullish();
const date = z.unknown();

const FlatRowSchema = z.object({
    succeeded: z.boolean().nullish(),
    fullName: text,
    firstName: text,
    lastName: text,
    headline: text,
    location: text,
    linkedinUrl: text,
    experiences: z.array(z.object({ title: text, company: text, startedOn: date, endedOn: date, isCurrent: z.boolean().nullish() }).loose()),
    educations: z.array(z.object({ school: text, field: text, startedOn: date, endedOn: date }).loose()).nullish(),
}).loose();

const DateRange = z.object({ start: date, end: date }).loose().nullish();
const NestedRowSchema = z.object({
    status: text,
    profile: z.object({
        full_name: text,
        headline: text,
        location: z.object({ default: text }).loose().nullish(),
        position_groups: z.array(z.object({
            company: z.object({ name: text }).loose().nullish(),
            date: DateRange,
            profile_positions: z.array(z.object({ title: text, date: DateRange }).loose()).nullish(),
        }).loose()).nullish(),
        educations: z.array(z.object({
            school: z.object({ name: text }).loose().nullish(),
            field_of_study: text,
            date: DateRange,
        }).loose()).nullish(),
    }).loose(),
}).loose();

function experienceEntry(company: string, title: string | null, start: unknown, end: unknown, current: boolean | null, sourceUrl: string): ExperienceEntry {
    const endDate = parseYearMonth(end);
    return {
        company,
        title,
        start: parseYearMonth(start),
        end: endDate,
        // An explicit flag wins; otherwise an open-ended role is only "current" if the actor said so.
        current: current ?? false,
        source_url: sourceUrl,
        provenance: "profile",
        quote: [title, company].filter(Boolean).join(" at "),
    };
}

/** Maps one actor dataset row to ProfileData. Returns null for rows the actor marks as not found or failed. */
export function mapProfileRow(row: unknown, profileUrl: string): ProfileData | null {
    const flat = FlatRowSchema.safeParse(row);
    if (flat.success) {
        const r = flat.data;
        if (r.succeeded === false) return null;
        const name = r.fullName ?? ([r.firstName, r.lastName].filter(Boolean).join(" ") || null);
        return {
            profile_url: r.linkedinUrl ?? profileUrl,
            full_name: name,
            headline: r.headline ?? null,
            location: r.location ?? null,
            experience: r.experiences
                .filter((e) => e.company)
                .map((e) => experienceEntry(e.company!, e.title ?? null, e.startedOn, e.endedOn, e.isCurrent ?? null, profileUrl)),
            education: (r.educations ?? [])
                .filter((e) => e.school)
                .map((e): EducationEntry => ({ institution: e.school!, field: e.field ?? null, start_year: yearOf(e.startedOn), end_year: yearOf(e.endedOn), source_url: profileUrl })),
        };
    }

    const nested = NestedRowSchema.safeParse(row);
    if (nested.success) {
        if (nested.data.status && nested.data.status !== "success") return null;
        const p = nested.data.profile;
        const experience: ExperienceEntry[] = [];
        for (const group of p.position_groups ?? []) {
            const company = group.company?.name;
            if (!company) continue;
            const positions = group.profile_positions?.length ? group.profile_positions : [{ title: null, date: group.date }];
            for (const position of positions) {
                const range = position.date ?? group.date;
                // atomus marks a current role only by a null end date.
                experience.push(experienceEntry(company, position.title ?? null, range?.start, range?.end, range ? range.end == null : null, profileUrl));
            }
        }
        return {
            profile_url: profileUrl,
            full_name: p.full_name ?? null,
            headline: p.headline ?? null,
            location: p.location?.default ?? null,
            experience,
            education: (p.educations ?? [])
                .filter((e) => e.school?.name)
                .map((e): EducationEntry => ({ institution: e.school!.name!, field: e.field_of_study ?? null, start_year: yearOf(e.date?.start), end_year: yearOf(e.date?.end), source_url: profileUrl })),
        };
    }
    throw new Error("Apify actor returned a row in an unrecognized shape; check APIFY_LINKEDIN_PROFILE_ACTOR");
}

export function createApifyProfileConnector(token: string, options: { actorId: string; waitSecs: number }): ProfileConnector {
    const client = new ApifyClient({ token });
    return {
        async fetchProfile(profileUrl: string): Promise<ProfileData | null> {
            // log: null stops the client streaming the actor's run log to stdout, which would corrupt JSON output.
            const run = await client.actor(options.actorId).call({ profileUrls: [profileUrl] }, { waitSecs: options.waitSecs, log: null });
            if (run.status !== "SUCCEEDED") throw new Error(`Apify actor run ended with status ${run.status}`);
            const { items } = await client.dataset(run.defaultDatasetId).listItems({ limit: 1 });
            return items[0] ? mapProfileRow(items[0], profileUrl) : null;
        },
    };
}

export const apifyProfileFromEnv = (options: { actorId: string; waitSecs: number }): ProfileConnector | null =>
    process.env.APIFY_TOKEN ? createApifyProfileConnector(process.env.APIFY_TOKEN, options) : null;
