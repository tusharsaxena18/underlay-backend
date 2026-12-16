// src\agents\aiVisibility\tools\recommendations.ts
// Targeted, per-model fixes. Each recommendation names the finding that triggered it. Advice wording comes from config
// (model heuristics and listing advice); this module only decides which findings warrant which advice.
import type {
    AccuracyDiffEntry,
    CompetitorStats,
    ConsistencyIssue,
    KnowledgeCutoffFlag,
    ModelRecommendation,
    ScoreResult,
    SourceTraceEntry,
} from "../../../types/aiVisibility";
import type { VisibilityConfig } from "../config";
import { accuracyScore } from "./calculateVisibilityScore";
import type { NormalizedGroundTruth } from "../../../types/aiVisibility";

export interface RecommendationInput {
    score: ScoreResult;
    queriedModels: string[];
    accuracyEntries: AccuracyDiffEntry[];
    groundTruth: NormalizedGroundTruth;
    cutoffFlags: KnowledgeCutoffFlag[];
    sourceTrace: SourceTraceEntry[];
    consistencyIssues: ConsistencyIssue[];
    competitorStats: CompetitorStats[] | null;
    config: VisibilityConfig;
}

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 } as const;
const MAX_RECOMMENDATIONS = 12;
const MAX_LISTING_RECOMMENDATIONS = 3;

export function buildRecommendations(input: RecommendationInput): ModelRecommendation[] {
    const { score, queriedModels, config } = input;
    const out: ModelRecommendation[] = [];
    const seen = new Set<string>();
    const add = (rec: ModelRecommendation): void => {
        const key = `${rec.model}|${rec.action}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push(rec);
        }
    };

    const gaps = input.sourceTrace.filter((s) => !s.startup_present && s.competitor_citations > 0);

    for (const model of queriedModels) {
        const heuristic = config.model_heuristics[model];
        const rate = score.mention_rate_by_model[model];

        if (rate !== null && rate !== undefined && rate < config.recommendation_thresholds.low_mention_rate) {
            const priority = rate === 0 ? "high" : "medium";
            const trigger = `metrics.mention_rate_by_model.${model}=${rate.toFixed(2)}`;
            if (heuristic && heuristic.actions.length > 0) {
                for (const action of heuristic.actions) add({ model, action, triggered_by: trigger, priority });
            } else {
                // Models without a fixed heuristic are advised from what was actually observed: sources that cite competitors.
                for (const gap of gaps.slice(0, MAX_LISTING_RECOMMENDATIONS)) {
                    add({ model, action: gap.how_to_get_listed, triggered_by: `${trigger}; source_trace[${gap.domain}] cites competitors ${gap.competitor_citations}x and not the startup`, priority });
                }
            }
        }

        for (const flag of input.cutoffFlags.filter((f) => f.model === model)) {
            const where = flag.surfaces_to_update_first.length > 0 ? ` Update it first on: ${flag.surfaces_to_update_first.join(", ")}.` : "";
            add({
                model,
                action: `${heuristic?.label ?? model} still states "${flag.stale_value}" for ${flag.field}; the current value is "${flag.current_value}".${where}`,
                triggered_by: `knowledge_cutoff_flags[${flag.model}/${flag.field}]`,
                priority: "high",
            });
        }

        const accuracy = accuracyScore(input.accuracyEntries.filter((e) => e.model === model), input.groundTruth, config);
        if (accuracy !== null && accuracy < config.recommendation_thresholds.low_accuracy) {
            const wrong = [...new Set(input.accuracyEntries.filter((e) => e.model === model && (e.verdict === "incorrect" || e.verdict === "partially_correct")).map((e) => e.field))];
            add({
                model,
                action: `Make ${wrong.join(", ") || "the key facts"} explicit and consistent on every public page ${heuristic?.label ?? model} is likely to read.`,
                triggered_by: `accuracy_diff[${model}] accuracy=${accuracy.toFixed(2)}`,
                priority: "medium",
            });
        }
    }

    if (input.consistencyIssues.length > 0) {
        const issue = input.consistencyIssues[0] as ConsistencyIssue;
        add({
            model: "all",
            action: `Resolve the ${input.consistencyIssues.length} contradiction(s) between your public surfaces, starting with ${issue.field} on ${issue.surface}; conflicting pages give every model mixed signals.`,
            triggered_by: `consistency_issues[${issue.surface}/${issue.field}]`,
            priority: "medium",
        });
    }

    const losing = (input.competitorStats ?? []).filter((c) => c.queries_they_win.length > 0).sort((a, b) => b.queries_they_win.length - a.queries_they_win.length)[0];
    if (losing && gaps[0]) {
        add({
            model: "all",
            action: `${losing.competitor} appears in ${losing.queries_they_win.length} discovery answer(s) where you do not. ${gaps[0].how_to_get_listed}`,
            triggered_by: `competitive_gap[${losing.competitor}]; source_trace[${gaps[0].domain}]`,
            priority: "medium",
        });
    }

    return out.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]).slice(0, MAX_RECOMMENDATIONS);
}
