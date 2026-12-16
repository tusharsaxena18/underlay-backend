// src\agents\aiVisibility\tools\knowledgeCutoff.ts
// Flags answers that are stale in a way a model's training cutoff explains: an old name or tagline, an earlier
// funding stage, or a field that changed after the model was trained. Also ranks which public surface to fix first.
import type {
    AccuracyDiffEntry,
    KnowledgeCutoffFlag,
    ParsedResponse,
    RawResponse,
    Surface,
    SurfaceSnapshot,
} from "../../../types/aiVisibility";
import type { AIVisibilityInput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import { outdatedReason, type AccuracyContext } from "./accuracy";
import { dice, domainOf } from "./text";
import { findNameMatches } from "./parsing/mentions";

export interface SurfaceContext {
    /** Surfaces the startup actually has, with the domains that identify each one. */
    available: { surface: Surface; domains: string[] }[];
    snapshots: SurfaceSnapshot[];
    /** Domains each model cited, from the parsed responses. */
    citedDomainsByModel: Record<string, Set<string>>;
}

export function availableSurfaces(input: AIVisibilityInput): SurfaceContext["available"] {
    const surfaces = input.public_surfaces;
    const out: SurfaceContext["available"] = [];
    const add = (surface: Surface, urls: (string | null | undefined)[]) => {
        const domains = urls.map((u) => (u ? domainOf(u) : null)).filter((d): d is string => d !== null);
        if (domains.length > 0) out.push({ surface, domains });
    };
    add("website", [surfaces?.website, input.ground_truth.website_url]);
    add("g2", [surfaces?.g2]);
    add("linkedin", [surfaces?.linkedin]);
    add("product_hunt", [surfaces?.product_hunt]);
    add("press", surfaces?.press ?? []);
    return out;
}

export function citedDomainsByModel(parsed: ParsedResponse[]): Record<string, Set<string>> {
    const byModel: Record<string, Set<string>> = {};
    for (const response of parsed) {
        const set = (byModel[response.provider] ??= new Set<string>());
        for (const citation of response.citations) set.add(citation.domain);
    }
    return byModel;
}

/**
 * Surfaces ordered by how much fixing them would help: one that currently shows the stale value ranks highest,
 * then one this model cites, then the configured default order for the field.
 */
export function rankSurfaces(field: string, staleValue: string, model: string, surfaces: SurfaceContext, config: VisibilityConfig): string[] {
    const order = config.surfaces.update_priority[field] ?? config.surfaces.update_priority.product_description ?? [];
    const cited = surfaces.citedDomainsByModel[model] ?? new Set<string>();

    return surfaces.available
        .map(({ surface, domains }) => {
            const snapshot = surfaces.snapshots.find((s) => s.surface === surface && s.reachable);
            const shownText = [snapshot?.tagline, snapshot?.description, snapshot?.text_excerpt].filter(Boolean).join(" ");
            const showsStale = shownText.length > 0 && dice(shownText, staleValue) >= 0.3;
            const citedByModel = domains.some((d) => cited.has(d));
            const defaultIndex = order.indexOf(surface);
            const defaultBonus = defaultIndex === -1 ? 0 : (order.length - defaultIndex) / (order.length + 1);
            return { surface, score: (showsStale ? 3 : 0) + (citedByModel ? 2 : 0) + defaultBonus };
        })
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.surface);
}

export interface CutoffInputs {
    entries: AccuracyDiffEntry[];
    parsed: ParsedResponse[];
    raw: RawResponse[];
    accuracyContext: AccuracyContext;
    surfaces: SurfaceContext;
    startupName: string;
    config: VisibilityConfig;
}

export function buildCutoffFlags(inputs: CutoffInputs): KnowledgeCutoffFlag[] {
    const { entries, parsed, raw, accuracyContext, surfaces, startupName, config } = inputs;
    const parsedById = new Map(parsed.map((p) => [p.response_id, p]));
    const flags: KnowledgeCutoffFlag[] = [];
    const seen = new Set<string>();

    for (const entry of entries) {
        if (entry.verdict !== "outdated" || entry.claimed === null || entry.truth === null) continue;
        const response = parsedById.get(entry.response_id);
        const reason = response ? outdatedReason(entry, response, accuracyContext) : undefined;
        const key = `${entry.model}|${entry.field}|${entry.claimed}`;
        if (!reason || seen.has(key)) continue;
        seen.add(key);
        flags.push({
            model: entry.model,
            field: entry.field,
            stale_value: entry.claimed,
            current_value: entry.truth,
            ...(entry.evidence_quote ? { evidence_quote: entry.evidence_quote } : {}),
            query_id: entry.query_id,
            reason,
            surfaces_to_update_first: rankSurfaces(entry.field, entry.claimed, entry.model, surfaces, config),
        });
    }

    // A previous name or tagline appearing in an answer means the model still knows the startup by its old identity.
    const { previous_names_or_taglines, product_description } = accuracyContext.groundTruth;
    for (const previous of previous_names_or_taglines) {
        const isName = previous.trim().split(/\s+/).length <= 3;
        for (const response of raw) {
            if (response.status !== "success" || !response.response_text) continue;
            if (!findNameMatches(response.response_text, [previous]).some((m) => m.exact)) continue;
            const key = `${response.provider}|${isName ? "name" : "tagline"}|${previous}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const field = isName ? "name" : "tagline";
            flags.push({
                model: response.provider,
                field,
                stale_value: previous,
                current_value: isName ? startupName : (product_description ?? startupName),
                evidence_quote: previous,
                query_id: response.query_id,
                reason: "matches_previous_value",
                surfaces_to_update_first: rankSurfaces(isName ? "product_description" : "tagline", previous, response.provider, surfaces, config),
            });
        }
    }
    return flags;
}
