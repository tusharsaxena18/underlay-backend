// src\agents\aiVisibility\tools\benchmarkCompetitors.ts
// Competitive benchmarking over the SAME battery: category and problem queries never name anyone, so each answer already
// holds every competitor's mention, position and framing too. No extra model calls are needed; the competitors are
// simply parsed out of the answers the startup's battery already produced.
import {
    DISCOVERY_QUERY_TYPES,
    type CompetitorStats,
    type NormalizedGroundTruth,
    type ParsedResponse,
    type RawResponse,
} from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";
import { determinable, mentionRate } from "./calculateVisibilityScore";
import { markUndetermined, parseResponse } from "./parsing/parseResponse";

const mean = (values: number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

export interface BenchmarkInput {
    raw: RawResponse[];
    startupResponses: ParsedResponse[];
    startupName: string;
    competitors: string[];
    groundTruth: NormalizedGroundTruth;
    category: string;
    categoryTerms: string[];
    config: VisibilityConfig;
}

export interface BenchmarkOutput {
    stats: CompetitorStats[];
    /** Each competitor's parse of every successful answer, for share-of-voice and source analysis. */
    competitorResponses: ParsedResponse[];
}

/** Parses one competitor out of every answer. Ambiguity is never resolved by an LLM here: it is excluded instead. */
export function parseCompetitor(competitor: string, input: BenchmarkInput): ParsedResponse[] {
    return input.raw
        .filter((r) => r.status === "success")
        .map((raw) => {
            const parsed = parseResponse(raw, {
                subject: competitor,
                aliases: [],
                knownEntities: [input.startupName, ...input.competitors],
                categoryTerms: input.categoryTerms,
                groundTruth: input.groundTruth,
                category: input.category,
                config: input.config,
                isStartup: false,
            });
            return parsed.mentioned === null && parsed.status === "parsed" ? markUndetermined(parsed, "ambiguous competitor mention") : parsed;
        });
}

export function benchmarkCompetitors(input: BenchmarkInput): BenchmarkOutput {
    const stats: CompetitorStats[] = [];
    const competitorResponses: ParsedResponse[] = [];
    const ours = mentionRate(input.startupResponses, DISCOVERY_QUERY_TYPES);
    const startupByQuery = new Map(
        input.startupResponses.filter((r) => DISCOVERY_QUERY_TYPES.includes(r.query_type)).map((r) => [`${r.provider}|${r.query_id}`, r]),
    );

    for (const competitor of input.competitors) {
        const parsed = parseCompetitor(competitor, input);
        competitorResponses.push(...parsed);

        const discovery = determinable(parsed).filter((r) => DISCOVERY_QUERY_TYPES.includes(r.query_type));
        const mentioned = discovery.filter((r) => r.mentioned === true);
        const wins: string[] = [];
        for (const response of mentioned) {
            const startup = startupByQuery.get(`${response.provider}|${response.query_id}`);
            if (!startup || startup.mentioned === null) continue;
            const startupAhead = startup.mentioned && (startup.position_score ?? 0) >= (response.position_score ?? 0);
            if (!startupAhead) wins.push(response.query_id);
        }

        stats.push({
            competitor,
            their_mention_rate: discovery.length === 0 ? null : mentioned.length / discovery.length,
            our_mention_rate: ours,
            their_avg_position_score: mean(mentioned.filter((r) => r.position_score !== null).map((r) => r.position_score as number)),
            their_sentiment_score: mean(mentioned.filter((r) => r.framing !== null).map((r) => input.config.sentiment_map[r.framing as keyof typeof input.config.sentiment_map])),
            queries_they_win: [...new Set(wins)],
            determinable_responses: discovery.length,
        });
    }
    return { stats, competitorResponses };
}

/**
 * For each comparison answer, the named competitor's own parse of it, so share of voice can be measured between the
 * two entities the question was about.
 */
export function rivalsForComparisons(
    raw: RawResponse[],
    targetByQuery: Map<string, string>,
    input: Omit<BenchmarkInput, "raw" | "startupResponses" | "competitors"> & { competitors: string[] },
): ParsedResponse[] {
    const rivals: ParsedResponse[] = [];
    for (const response of raw) {
        const target = targetByQuery.get(response.query_id);
        if (response.status !== "success" || response.query_type !== "comparison" || !target) continue;
        const parsed = parseResponse(response, {
            subject: target,
            aliases: [],
            knownEntities: [input.startupName, ...input.competitors],
            categoryTerms: input.categoryTerms,
            groundTruth: input.groundTruth,
            category: input.category,
            config: input.config,
            isStartup: false,
        });
        rivals.push(parsed.mentioned === null && parsed.status === "parsed" ? markUndetermined(parsed, "ambiguous competitor mention") : parsed);
    }
    return rivals;
}
