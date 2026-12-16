// src\agents\aiVisibility\tools\validateStartupInput.ts
import {
    GROUND_TRUTH_FIELDS,
    type GroundTruthField,
    type NormalizedGroundTruth,
} from "../../../types/aiVisibility";
import { AIVisibilityInputSchema, type AIVisibilityInput } from "../../../types/schema";

export interface ValidatedInput {
    valid: boolean;
    input?: AIVisibilityInput;
    groundTruth?: NormalizedGroundTruth;
    /** Share of the five scored ground-truth fields that are present (0..1). */
    groundTruthCompleteness: number;
    /** Ground-truth fields that are missing, so the checks that depend on them are not evaluable. */
    missingFields: GroundTruthField[];
    warnings: string[];
    errors: string[];
}

const clean = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
};

export function normalizeGroundTruth(input: AIVisibilityInput): NormalizedGroundTruth {
    const raw = input.ground_truth;
    const differentiators = (raw.key_differentiators ?? []).map((d) => d.trim()).filter(Boolean);
    const lastUpdated = Object.fromEntries(
        Object.entries(raw.field_last_updated ?? {}).filter(([, date]) => !Number.isNaN(Date.parse(date))),
    );
    const normalized: NormalizedGroundTruth = {
        previous_names_or_taglines: (raw.previous_names_or_taglines ?? []).map((n) => n.trim()).filter(Boolean),
        field_last_updated: lastUpdated,
    };
    const description = clean(raw.product_description);
    const pricing = clean(raw.pricing_model);
    const stage = clean(raw.current_stage);
    if (description) normalized.product_description = description;
    if (pricing) normalized.pricing_model = pricing;
    if (stage) normalized.current_stage = stage;
    if (differentiators.length > 0) normalized.key_differentiators = differentiators;
    if (raw.founding_year !== undefined) normalized.founding_year = raw.founding_year;
    return normalized;
}

export function missingGroundTruthFields(groundTruth: NormalizedGroundTruth): GroundTruthField[] {
    return GROUND_TRUTH_FIELDS.filter((field) => groundTruth[field] === undefined);
}

export function validateStartupInput(rawInput: unknown): ValidatedInput {
    const parsed = AIVisibilityInputSchema.safeParse(rawInput);
    if (!parsed.success) {
        return {
            valid: false,
            groundTruthCompleteness: 0,
            missingFields: [...GROUND_TRUTH_FIELDS],
            warnings: [],
            errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`),
        };
    }

    const warnings: string[] = [];
    if (typeof rawInput === "object" && rawInput !== null && "tier" in rawInput) {
        warnings.push("The `tier` input is deprecated and ignored: every run is the same full audit.");
    }

    const seen = new Set<string>([parsed.data.startup_name.toLowerCase()]);
    const competitors = parsed.data.competitors.filter((name) => {
        const key = name.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    const input: AIVisibilityInput = { ...parsed.data, competitors };

    const groundTruth = normalizeGroundTruth(input);
    const missingFields = missingGroundTruthFields(groundTruth);
    for (const field of missingFields) {
        warnings.push(`ground_truth.${field} is missing; checks that depend on it are not evaluable and confidence is lowered.`);
    }

    return {
        valid: true,
        input,
        groundTruth,
        groundTruthCompleteness: (GROUND_TRUTH_FIELDS.length - missingFields.length) / GROUND_TRUTH_FIELDS.length,
        missingFields,
        warnings,
        errors: [],
    };
}
