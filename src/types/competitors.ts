// src\types\competitors.ts
// Shared competitor-discovery types (src/services/competitors). Market Intelligence uses them now; AI Visibility's
// comparison queries can use the same list later.
import { z } from "zod";

export const CompetitorReadSchema = z.object({
    names: z.array(z.object({ source_index: z.number().int().min(0), name: z.string(), quote: z.string() })),
});
export type CompetitorRead = z.infer<typeof CompetitorReadSchema>["names"][number];

export interface CompetitorRecord {
    name: string;
    domain: string | null;
    from_seed: boolean;
    /** Independent publishers naming it as a competitor or alternative. Seeds count 0 until found. */
    mentions: number;
    evidence: string[];
}
