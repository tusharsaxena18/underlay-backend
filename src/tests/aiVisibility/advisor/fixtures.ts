// Builders for the advisor tests: a schema-valid audit output with every finding empty and every metric healthy, so
// each test adds only the finding it is about.
import { resolveAdvisorConfig } from "../../../agents/aiVisibility/advisor/config";
import type { AdvisorConfig } from "../../../agents/aiVisibility/advisor/config";
import type { DeepPartial } from "../../../agents/aiVisibility/config";
import type { StoredRun } from "../../../services/persistence/visibilityStore";
import type { VisibilityQuery } from "../../../types/aiVisibility";
import { AIVisibilityOutputSchema, type AIVisibilityInput, type AIVisibilityOutput } from "../../../types/schema";

export const advisorConfig = (overrides: DeepPartial<AdvisorConfig> = {}): AdvisorConfig => resolveAdvisorConfig(overrides);

export const INPUT_SNAPSHOT: AIVisibilityInput = {
    startup_name: "Ledgerly",
    icp: "freelancers and solo consultants",
    problem_statement: "tracking invoices and expenses without an accountant",
    category: "bookkeeping software",
    competitors: ["QuickBooks", "FreshBooks", "Wave"],
    ground_truth: {
        product_description: "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers",
        pricing_model: "Subscription, $19 per month",
        founding_year: 2022,
        key_differentiators: ["automatic expense categorization", "automated invoice reminders"],
        current_stage: "Series A",
        website_url: "https://ledgerly.example.com",
    },
    public_surfaces: {
        website: "https://ledgerly.example.com",
        g2: "https://www.g2.com/products/ledgerly",
        linkedin: "https://www.linkedin.com/company/ledgerly",
    },
};

export const QUERIES: VisibilityQuery[] = [
    { query_id: "cat_01", template_id: "cat_01", query_type: "category", text: "What is the best bookkeeping software for freelancers?", template_text: "t", paraphrased: false },
    { query_id: "cat_02", template_id: "cat_02", query_type: "category", text: "Which bookkeeping tools suit solo consultants?", template_text: "t", paraphrased: false },
    { query_id: "prob_01", template_id: "prob_01", query_type: "problem", text: "How can freelancers track invoices without an accountant?", template_text: "t", paraphrased: false },
    { query_id: "dir_01", template_id: "dir_01", query_type: "direct", text: "What does Ledgerly do?", template_text: "t", paraphrased: false },
];

type OutputOverrides = {
    status?: AIVisibilityOutput["status"];
    confidence?: number;
    ground_truth_completeness?: number;
    discovery_mention_rate?: number | null;
    mention_rate_by_query_type?: Record<string, number | null>;
    mention_rate_by_model?: Record<string, number | null>;
    accuracy_score?: number | null;
    sentiment_score?: number | null;
    undetermined_responses?: number;
    findings?: Partial<AIVisibilityOutput["findings"]>;
};

/** A healthy audit: well mentioned, accurate, consistent. Overrides introduce the problem a test is about. */
export function auditOutput(o: OutputOverrides = {}): AIVisibilityOutput {
    const discovery = o.discovery_mention_rate === undefined ? 0.8 : o.discovery_mention_rate;
    const output: AIVisibilityOutput = {
        agent_name: "ai_visibility",
        status: o.status ?? "success",
        run_id: "run_1",
        startup_name: "Ledgerly",
        run_timestamp: "2026-12-01T00:00:00.000Z",
        generated_at: "2026-12-01T00:05:00.000Z",
        findings: {
            summary: "fixture",
            metrics: {
                mention_rate_by_model: o.mention_rate_by_model ?? { chatgpt: null, claude: null, gemini: discovery, perplexity: null, grok: null },
                mention_rate_by_query_type: o.mention_rate_by_query_type ?? { category: discovery, problem: discovery, comparison: 1, direct: 1 },
                avg_position_score: 0.8,
                accuracy_score: o.accuracy_score === undefined ? 0.9 : o.accuracy_score,
                sentiment_score: o.sentiment_score === undefined ? 0.7 : o.sentiment_score,
                competitive_fairness_score: 0.7,
                composite_visibility_score: 0.75,
                dimensions_included: ["mention_rate", "position", "accuracy", "sentiment", "competitive_fairness"],
                weights_used: { mention_rate: 0.3, accuracy: 0.25, position: 0.15, sentiment: 0.15, competitive_fairness: 0.15 },
            },
            accuracy_diff: [],
            flags: [],
            flag_details: [],
            knowledge_cutoff_flags: [],
            source_trace: [],
            consistency_issues: [],
            competitive_gap: [],
            model_recommendations: [],
            deltas_vs_previous_run: { baseline_run_id: null, composite: null, by_dimension: {}, by_model: {}, by_query_type: {}, large_swings: [] },
            ...o.findings,
        },
        scoring_details: {
            component_scores: { mention_rate: discovery, position: 0.8, accuracy: 0.9, sentiment: 0.7, competitive_fairness: 0.7 },
            weights_used: {},
            coverage: 1,
            scoring_version: "v2",
            limitations: [],
            fairness_basis: "comparison_and_benchmark",
            non_mention_count: 0,
        },
        confidence: o.confidence ?? 0.8,
        confidence_breakdown: { ground_truth_completeness: o.ground_truth_completeness ?? 1, model_coverage: 1, mean_parse_confidence: 0.9 },
        run_stats: {
            queries_generated: 40,
            calls_attempted: 40,
            calls_succeeded: 40,
            undetermined_responses: o.undetermined_responses ?? 0,
            escalations: 0,
            cost_usd: 0,
            cost_cap_hit: false,
            cached_responses: 0,
            calls_skipped_by_cap: 0,
            models_queried: ["gemini"],
        },
        source_type: "mixed",
        sources_used: ["Google API"],
        raw_trace_id: "run_1",
        limitations: [],
    };
    // Fail loudly if a fixture drifts from the real audit contract.
    return AIVisibilityOutputSchema.parse(output);
}

export function storedRun(output: AIVisibilityOutput = auditOutput(), input: AIVisibilityInput = INPUT_SNAPSHOT): StoredRun {
    return {
        run_id: output.run_id,
        startup_id: "ledgerly",
        startup_name: output.startup_name,
        run_timestamp: output.run_timestamp,
        scoring_version: "v2",
        status: output.status,
        inputs_hash: "hash_1",
        input_snapshot: input,
        output,
    };
}
