// src\types\businessModel.ts
import { z } from "zod";

// ==================== Shared vocabulary ====================

export const PROVENANCES = ["extracted", "inferred", "benchmarked"] as const;
export type Provenance = (typeof PROVENANCES)[number];

export const READ_FROM = ["text", "table", "chart"] as const;
export type ReadFrom = (typeof READ_FROM)[number];

/** How a value was obtained: read from the deck, derived in code, or looked up in the benchmark set. */
export type ExtractionMethod = ReadFrom | "derived" | "benchmark";

// Fixed and small on purpose so moat results are comparable across startups.
export const MOAT_TAXONOMY = [
    "network_effects",
    "switching_costs",
    "brand",
    "proprietary_ip_data",
    "economies_of_scale",
] as const;
export type MoatType = (typeof MOAT_TAXONOMY)[number];

export const CORE_METRICS = ["cac", "ltv", "payback_period_months", "gross_margin_pct"] as const;
export type CoreMetric = (typeof CORE_METRICS)[number];

/**
 * Everything the Field Mapper looks for: the four core metrics plus the adjacent figures
 * the reasoning chain can derive them from.
 */
export const FIELD_NAMES = [
    ...CORE_METRICS,
    "price_per_unit",
    "arpu_monthly",
    "monthly_churn_pct",
    "customer_lifetime_months",
    "marketing_spend",
    "new_customers",
    "cogs_per_unit",
    "annual_revenue",
    "annual_cogs",
    "annual_gross_profit",
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

export type Severity = "HIGH" | "MEDIUM" | "LOW";

export interface AgentFlag {
    severity: Severity;
    category: string;
    issue: string;
    recommendation: string;
}

export interface ValueRange {
    low: number;
    high: number;
}

// ==================== Input contract (from orchestrator) ====================

export const BusinessModelInputSchema = z.object({
    startup_name: z.string().trim().min(1),
    /** Path to a PDF deck, or a raw extracted-text blob. */
    document: z.string().trim().min(1),
    category: z.string().trim().min(1),
    stage: z.string().trim().min(1),
    /** Used as the benchmark lookup key together with stage. */
    sector: z.string().trim().min(1),
});
export type BusinessModelInput = z.infer<typeof BusinessModelInputSchema>;

// ==================== Normalized document (ingestion output) ====================

export interface SourcedText {
    id: string;
    page: number | null;
    text: string;
    source: "pdf-text" | "vision" | "text-blob";
}

export interface SourcedTable {
    id: string;
    page: number | null;
    title: string;
    headers: string[];
    rows: string[];
}

export interface SourcedMetric {
    id: string;
    label: string;
    value: number | null;
    range: ValueRange | null;
    unit: string | null;
    page: number | null;
    readFrom: ReadFrom;
    context: string;
}

export interface NormalizedDoc {
    texts: SourcedText[];
    tables: SourcedTable[];
    metrics: SourcedMetric[];
    sourcesUsed: string[];
    visionAttempted: boolean;
    visionSucceeded: boolean;
}

// ==================== LLM response schemas (validated with zod) ====================

export const VisionExtractionSchema = z.object({
    slides: z.array(z.object({
        slide: z.number().int(),
        text: z.string(),
    })),
    tables: z.array(z.object({
        slide: z.number().int().nullable(),
        title: z.string(),
        headers: z.array(z.string()),
        // One string per row, cells joined with " | ": nested arrays are unreliable in Gemini schemas.
        rows: z.array(z.string()),
    })),
    metrics: z.array(z.object({
        label: z.string(),
        value: z.number().nullable(),
        low: z.number().nullable(),
        high: z.number().nullable(),
        unit: z.string().nullable(),
        slide: z.number().int().nullable(),
        read_from: z.enum(READ_FROM),
        context: z.string(),
    })),
});
export type VisionExtraction = z.infer<typeof VisionExtractionSchema>;

export const FieldMapperResponseSchema = z.object({
    currency: z.string(),
    pricing_strategy: z.object({
        value: z.string().nullable(),
        slide: z.number().int().nullable(),
        evidence: z.string().nullable(),
    }),
    // Only fields the deck states explicitly; absent fields are simply omitted.
    fields: z.array(z.object({
        field: z.enum(FIELD_NAMES),
        value: z.number(),
        unit: z.string().nullable(),
        slide: z.number().int().nullable(),
        read_from: z.enum(READ_FROM),
        evidence: z.string(),
        low: z.number().nullable(),
        high: z.number().nullable(),
    })),
});
export type FieldMapperResponse = z.infer<typeof FieldMapperResponseSchema>;

export const MoatClassifierResponseSchema = z.object({
    moats: z.array(z.object({
        type: z.enum(MOAT_TAXONOMY),
        stated: z.boolean(),
        slide: z.number().int().nullable(),
        evidence: z.string(),
    })),
    thin_wrapper_risk: z.enum(["low", "medium", "high"]),
});
export type MoatClassifierResponse = z.infer<typeof MoatClassifierResponseSchema>;

export const NarrativeResponseSchema = z.object({
    summary: z.string(),
    extra_flags: z.array(z.object({
        severity: z.enum(["HIGH", "MEDIUM", "LOW"]),
        category: z.string(),
        issue: z.string(),
        recommendation: z.string(),
    })),
});
export type NarrativeResponse = z.infer<typeof NarrativeResponseSchema>;

// ==================== Field mapping ====================

export interface FieldCandidate {
    value: number;
    unit: string | null;
    page: number | null;
    readFrom: ReadFrom;
    evidence: string;
    range: ValueRange | null;
}

export interface MappedFields {
    currency: string;
    pricing: { value: string | null; page: number | null; evidence: string | null };
    fields: Partial<Record<FieldName, FieldCandidate>>;
}

// ==================== Unit economics resolution ====================

/** A number ready for use in a derivation, carrying its provenance with it. */
export interface Quantity {
    value: number;
    provenance: Provenance;
    confidence: number;
    source: string;
    method: ExtractionMethod;
    range: ValueRange | null;
}

export interface DerivationStep {
    step: number;
    description: string;
    formula: string;
    inputs: Record<string, number>;
    result: number;
}

export interface ResolvedMetric {
    value: number | null;
    provenance: Provenance | null;
    confidence: number;
    source: string;
    method: ExtractionMethod | null;
    range: ValueRange | null;
    derivation: DerivationStep[];
    notes: string[];
}

export type ResolvedMetrics = Record<CoreMetric, ResolvedMetric>;
export type ResolvedInputs = Partial<Record<FieldName, Quantity>>;

// ==================== Moat ====================

export interface MoatEvidence {
    type: MoatType;
    /** true = the deck claims it; false = inferred from the product description. */
    stated: boolean;
    page: number | null;
    evidence: string;
}

export interface MoatResult {
    types: MoatType[];
    provenance: Provenance | null;
    confidence: number;
    source: string;
    evidence: MoatEvidence[];
    thinWrapperRisk: "low" | "medium" | "high" | "unknown";
}

// ==================== Benchmarks ====================

export const MONETARY_METRICS: readonly CoreMetric[] = ["cac", "ltv"];

export const BenchmarkEntrySchema = z.object({
    sector: z.string().min(1),
    /** "*" matches any stage within the sector. */
    stage: z.string().min(1),
    metric: z.enum(CORE_METRICS),
    value: z.number().positive(),
    low: z.number().optional(),
    high: z.number().optional(),
    /** ISO currency code; required for CAC and LTV so a rupee benchmark is never applied to a dollar deck. */
    currency: z.string().min(1).optional(),
    /** Where the number came from (report, dataset, licence). */
    source: z.string().min(1),
    /** ISO date the figure was valid for; used to detect stale entries. */
    as_of: z.iso.date(),
}).refine((e) => !MONETARY_METRICS.includes(e.metric) || e.currency !== undefined, {
    message: "CAC and LTV entries need a currency",
    path: ["currency"],
});
export type BenchmarkEntry = z.infer<typeof BenchmarkEntrySchema>;

export const BenchmarkFileSchema = z.object({
    /** Market the dataset describes, e.g. "IN". */
    market: z.string().optional(),
    notes: z.array(z.string()).optional(),
    /** Sub-sector -> sourced sector, e.g. "ai_saas" -> "saas". Explicit, so there is no silent cross-sector fallback. */
    sector_aliases: z.record(z.string(), z.string()).optional(),
    entries: z.array(BenchmarkEntrySchema),
});

export interface BenchmarkHit {
    value: number;
    range: ValueRange | null;
    label: string;
    stale: boolean;
}

// ==================== LLM steps (injectable for testing) ====================

export interface NarrativeContext {
    input: BusinessModelInput;
    currency: string;
    metrics: ResolvedMetrics;
    pricing: string | null;
    moat: MoatResult;
    ruleFlagCategories: string[];
}

export interface BusinessModelLlmSteps {
    extractVision: (pdfBase64: string) => Promise<VisionExtraction>;
    mapFields: (renderedDoc: string, input: BusinessModelInput) => Promise<FieldMapperResponse>;
    classifyMoat: (renderedDoc: string, input: BusinessModelInput) => Promise<MoatClassifierResponse>;
    narrate: (context: NarrativeContext) => Promise<NarrativeResponse>;
}

// ==================== Trace ====================

export interface TraceEvent {
    ts: string;
    stage: string;
    message: string;
    data?: Record<string, unknown>;
}

// ==================== Output contract (shared subagent schema) ====================

const RangeSchema = z.object({ low: z.number(), high: z.number() });

const DerivationStepSchema = z.object({
    step: z.number().int(),
    description: z.string(),
    formula: z.string(),
    inputs: z.record(z.string(), z.number()),
    result: z.number(),
});

function metricOutputSchema<T extends z.ZodType>(value: T) {
    return z.object({
        value: value.nullable(),
        provenance: z.enum(PROVENANCES).nullable(),
        confidence: z.number().min(0).max(1),
        source: z.string(),
        // Additive to the base schema: chart reads and benchmarks carry a range, derivations their audit trail.
        range: RangeSchema.optional(),
        derivation_steps: z.array(DerivationStepSchema).optional(),
        notes: z.array(z.string()).optional(),
    });
}

const NumberMetricSchema = metricOutputSchema(z.number());
export type NumberMetricOutput = z.infer<typeof NumberMetricSchema>;

export const BusinessModelOutputSchema = z.object({
    agent_name: z.literal("business_model"),
    status: z.enum(["success", "partial", "failed"]),
    findings: z.object({
        summary: z.string(),
        metrics: z.object({
            cac: NumberMetricSchema,
            ltv: NumberMetricSchema,
            payback_period_months: NumberMetricSchema,
            gross_margin_pct: NumberMetricSchema,
            pricing_strategy: metricOutputSchema(z.string()),
            moat_type: metricOutputSchema(z.array(z.enum(MOAT_TAXONOMY))),
        }),
        flags: z.array(z.string()),
    }),
    confidence: z.number().min(0).max(1),
    source_type: z.enum(["verified", "inferred", "benchmark"]),
    sources_used: z.array(z.string()),
    raw_trace_id: z.string().min(1),
});
export type BusinessModelOutput = z.infer<typeof BusinessModelOutputSchema>;
