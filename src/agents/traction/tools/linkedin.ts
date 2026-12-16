import { z } from "zod";
import type { LinkedInResult } from "../../../types/traction";

const LINKEDIN_INPUT_SCHEMA = z.object({
    followers: z.number().positive(),
    employees: z.string().trim().min(1).optional(),
});

export interface LinkedInInput {
    followers: number;
    employees: string | undefined;
}

export interface LinkedInError {
    tool: "linkedinInsights";
    reason: string;
}

export function parseEmployeeRange(range: string): { min: number; max: number } | null {
    // Matches patterns like "11-50", "2-10", "1-5", "501-1000"
    const match = range.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return null;

    const min = parseInt(match[1]!, 10);
    const max = match[2] ? parseInt(match[2]!, 10) : min;

    return { min, max };
}

export function validateLinkedInInput(input: LinkedInInput): { valid: true; data: LinkedInResult } | { valid: false; error: string } {
    const result = LINKEDIN_INPUT_SCHEMA.safeParse({
        followers: input.followers,
        employees: input.employees ?? "",
    });

    if (!result.success) {
        const issues = result.error.issues.map((i) => i.message).join(", ");
        return { valid: false, error: `Invalid input: ${issues}` };
    }

    return {
        valid: true,
        data: {
            followers: input.followers,
            employees: input.employees ?? "",
            trust: "claimed",
        },
    };
}