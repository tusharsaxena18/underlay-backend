// src\agents\aiVisibility\tools\generateQueries.ts
// Builds the 40-80 query battery from templates. Selection is seeded, so identical inputs give an identical query set
// and score changes between runs reflect model changes rather than query drift.
import { createHash } from "crypto";
import type { QueryType, VisibilityQuery } from "../../../types/aiVisibility";
import type { AIVisibilityInput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import { TEMPLATES_BY_TYPE, type QueryTemplate } from "./queryTemplates";
import { normalizeWhitespace } from "./text";

export interface Battery {
    queries: VisibilityQuery[];
    seed: string;
    inputs_hash: string;
    limitations: string[];
}

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

export const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** Identifies the inputs that determine the battery, so a stored query set can be reused only for identical inputs. */
export function inputsHash(input: Pick<AIVisibilityInput, "startup_name" | "icp" | "problem_statement" | "category" | "competitors">): string {
    return sha(JSON.stringify([input.startup_name, input.icp, input.problem_statement, input.category, [...input.competitors].sort()])).slice(0, 16);
}

/** mulberry32: a tiny deterministic PRNG, so the same seed always yields the same shuffle. */
function rngFrom(seed: string): () => number {
    let state = parseInt(sha(seed).slice(0, 8), 16) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffled<T>(items: T[], rng: () => number): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
    }
    return copy;
}

/** Required templates first, then a seeded shuffle of the rest. */
function pick(templates: QueryTemplate[], count: number, rng: () => number): QueryTemplate[] {
    const required = templates.filter((t) => t.required);
    const rest = shuffled(templates.filter((t) => !t.required), rng);
    return [...required, ...rest].slice(0, Math.max(0, count));
}

function render(template: string, values: Record<string, string>): string {
    return normalizeWhitespace(template.replace(/\{([a-z_]+)\}/g, (_m, key: string) => values[key] ?? ""));
}

export function generateBattery(input: AIVisibilityInput, config: VisibilityConfig): Battery {
    const hash = inputsHash(input);
    const seed = config.seed ?? hash;
    const limitations: string[] = [];
    const competitors = input.competitors.slice(0, config.battery.max_competitors);
    const base = { startup: input.startup_name, icp: input.icp, problem: input.problem_statement, category: input.category };

    let categoryCount = config.battery.category;
    let problemCount = config.battery.problem;
    let comparisonPer = competitors.length > 0 ? config.battery.comparison_per_competitor : 0;
    const directCount = config.battery.direct;
    const total = () => categoryCount + problemCount + directCount + comparisonPer * competitors.length;

    // Top up from the neutral query types when there are too few comparisons (e.g. no competitors).
    const capacity = (type: QueryType) => TEMPLATES_BY_TYPE[type].length;
    while (total() < config.battery.min_total && (categoryCount < capacity("category") || problemCount < capacity("problem"))) {
        if (categoryCount < capacity("category")) categoryCount += 1;
        if (total() < config.battery.min_total && problemCount < capacity("problem")) problemCount += 1;
    }
    if (total() < config.battery.min_total) limitations.push(`Query battery has ${total()} queries, below the ${config.battery.min_total} minimum, because there are not enough templates.`);
    while (total() > config.battery.max_total && comparisonPer > 1) comparisonPer -= 1;
    while (total() > config.battery.max_total && categoryCount > 0) categoryCount -= 1;

    const queries: VisibilityQuery[] = [];
    const seen = new Set<string>();
    const add = (template: QueryTemplate, values: Record<string, string>, competitor?: string): void => {
        const text = render(template.text, values);
        const key = text.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        queries.push({
            query_id: competitor ? `${template.id}__${slug(competitor)}` : template.id,
            template_id: template.id,
            query_type: template.type,
            text,
            template_text: text,
            ...(competitor ? { target_competitor: competitor } : {}),
            paraphrased: false,
        });
    };

    for (const template of pick(TEMPLATES_BY_TYPE.category, categoryCount, rngFrom(`${seed}|category`))) add(template, base);
    for (const template of pick(TEMPLATES_BY_TYPE.problem, problemCount, rngFrom(`${seed}|problem`))) add(template, base);
    for (const template of pick(TEMPLATES_BY_TYPE.direct, directCount, rngFrom(`${seed}|direct`))) add(template, base);
    for (const competitor of competitors) {
        for (const template of pick(TEMPLATES_BY_TYPE.comparison, comparisonPer, rngFrom(`${seed}|comparison|${slug(competitor)}`))) {
            add(template, { ...base, competitor }, competitor);
        }
    }
    return { queries, seed, inputs_hash: hash, limitations };
}
