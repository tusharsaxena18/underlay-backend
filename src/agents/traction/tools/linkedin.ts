import { z } from "zod";
import { ApifyClient } from "apify-client";
import type { LinkedInResult } from "../../../types/traction";

const APIFY_TOKEN = process.env.APIFY_TOKEN;
// Using a well-maintained LinkedIn company scraper Actor (no login required)
// https://apify.com/automation-lab/linkedin-company-scraper
const LINKEDIN_ACTOR_ID = "automation-lab/linkedin-company-scraper";

export interface LinkedInInput {
    followers: number;
    employees: string | undefined;
    domain: string;
}

export interface LinkedInError {
    tool: "linkedinInsights";
    reason: string;
}

/** Parse employee range string like "11-50" → { min: 11, max: 50 } */
export function parseEmployeeRange(range: string): { min: number; max: number } | null {
    const match = range.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return null;

    const min = parseInt(match[1]!, 10);
    const max = match[2] ? parseInt(match[2]!, 10) : min;

    return { min, max };
}

/** Normalize domain to likely LinkedIn company slug */
export function domainToLinkedInSlug(domain: string): string {
    let slug = domain.trim().toLowerCase();
    slug = slug.replace(/^https?:\/\//, "");
    slug = slug.replace(/^www\./, "");
    const slashIndex = slug.indexOf("/");
    if (slashIndex > 0) slug = slug.substring(0, slashIndex);
    // Remove TLD for slug heuristic
    slug = slug.replace(/\.(com|io|co|ai|app|dev|org|net)$/, "");
    return slug;
}

/** Scrape LinkedIn company page via Apify Actor */
async function scrapeLinkedInCompany(domain: string): Promise<LinkedInResult | null> {
    if (!APIFY_TOKEN) {
        throw new Error("APIFY_TOKEN not set — cannot scrape LinkedIn");
    }

    const client = new ApifyClient({ token: APIFY_TOKEN });
    const slug = domainToLinkedInSlug(domain);

    // Actor input: company slugs or URLs (e.g., "google", "https://www.linkedin.com/company/google/")
    const runInput = {
        companyUrls: [slug],
    };

    try {
        const run = await client.actor(LINKEDIN_ACTOR_ID).call(runInput, {
            timeoutSecs: 120,
            waitSecs: 60,
        });

        if (!run.defaultDatasetId) {
            throw new Error("Actor run completed but no dataset produced");
        }

        const { items } = await client.dataset(run.defaultDatasetId).listItems({ limit: 1 });
        const company = items[0];

        if (!company) {
            return null;
        }

        // Map Actor output to our schema
        // Typical fields: companyName, followerCount, employeeCount, description, website, industry, headquarters, foundedYear, specialities, etc.
        const followers = typeof company.followerCount === "number" ? company.followerCount : 0;
        const employees = typeof company.employeeCount === "number" ? String(company.employeeCount) : "unknown"; // Use string format as per schema
        const employeeRange = typeof company.employeeCountRange === "string" ? company.employeeCountRange : null; // e.g., "11-50"

        return {
            followers: followers ?? 0,
            employees: employeeRange ?? employees ?? "unknown",
            trust: "verified" as const,
            // Additional enriched fields (optional, not in TractionOutputSchema yet)
            // description: company.description,
            // industry: company.industry,
            // headquarters: company.headquarters,
            // foundedYear: company.foundedYear,
            // website: company.website,
            // specialities: company.specialities,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`LinkedIn scrape failed: ${msg}`);
    }
}

/**
 * Main entry: scrapes LinkedIn via Apify Actor.
 * Requires APIFY_TOKEN to be set.
 */
export async function getLinkedInInsights(
    input: LinkedInInput,
): Promise<{ valid: true; data: LinkedInResult } | { valid: false; error: string }> {
    if (!APIFY_TOKEN) {
        return { valid: false, error: "APIFY_TOKEN not set — LinkedIn scraping requires Apify token" };
    }

    try {
        const scraped = await scrapeLinkedInCompany(input.domain);
        if (scraped) {
            return { valid: true, data: scraped };
        }
        return { valid: false, error: "No LinkedIn data found for domain" };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { valid: false, error: `LinkedIn scrape failed: ${msg}` };
    }
}

/** Backward-compat export for existing agent node - now requires APIFY_TOKEN */
export async function validateLinkedInInput(input: LinkedInInput & { domain: string }): Promise<{ valid: true; data: LinkedInResult } | { valid: false; error: string }> {
    return getLinkedInInsights(input);
}