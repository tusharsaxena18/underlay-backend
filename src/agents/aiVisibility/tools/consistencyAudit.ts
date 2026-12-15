// src\agents\aiVisibility\tools\consistencyAudit.ts
// A separate data pull from the AI answers: fetch the startup's own public surfaces and compare tagline, description,
// pricing and stage across them and against the ground truth. Inconsistent surfaces send models conflicting signals.
import type {
    ConsistencyIssue,
    NormalizedGroundTruth,
    PricingClaim,
    RunError,
    Surface,
    SurfaceSnapshot,
} from "../../../types/aiVisibility";
import type { AIVisibilityInput } from "../../../types/schema";
import type { VisibilityConfig } from "../config";
import { describePricing, extractPricing, normalizeStage, pricingTypesCompatible } from "./facts";
import { dice, splitSentences } from "./text";

export interface FetchedPage {
    status: number;
    body: string;
}
export type PageFetcher = (url: string) => Promise<FetchedPage>;

const PRIVATE_IPV4 = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** Only public http(s) hosts are fetched: the URLs come from an input, so internal addresses are refused. */
export function isFetchableUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host === "[::1]") return false;
        return !PRIVATE_IPV4.test(host);
    } catch {
        return false;
    }
}

export function createPageFetcher(config: VisibilityConfig): PageFetcher {
    return async (url) => {
        if (!isFetchableUrl(url)) throw new Error("URL is not a public http(s) address");
        const response = await fetch(url, {
            signal: AbortSignal.timeout(config.surfaces.fetch_timeout_ms),
            headers: { "user-agent": "UnderlayVisibilityAudit/1.0", accept: "text/html,application/xhtml+xml" },
        });
        const body = (await response.text()).slice(0, config.surfaces.max_bytes);
        return { status: response.status, body };
    };
}

// ==================== HTML extraction ====================

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };
const decode = (value: string): string => value.replace(/&(amp|quot|#39|lt|gt|nbsp);/g, (m) => ENTITIES[m] ?? m);
const clean = (value: string): string => decode(value.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function meta(html: string, key: string): string | undefined {
    const forward = new RegExp(`<meta[^>]+(?:name|property)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i").exec(html);
    const reverse = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${key}["']`, "i").exec(html);
    const value = forward?.[1] ?? reverse?.[1];
    return value ? clean(value) : undefined;
}

const FUNDING_CUE = /\b(raised|funding|funded|round|backed|series|seed)\b/i;
const PRICING_CUE = /(pric|[$€£]\d|per (month|year|seat|user)|\/(month|mo|year)|subscription|freemium|free plan)/i;
const MAX_EXCERPT = 3_000;

export function snapshotFromHtml(surface: Surface, url: string, html: string): SurfaceSnapshot {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
    const text = clean(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " "));
    const sentences = splitSentences(text);

    const tagline = meta(html, "og:title") ?? (h1 ? clean(h1) : undefined) ?? (title ? clean(title) : undefined);
    const description = meta(html, "og:description") ?? meta(html, "description");
    const priced = sentences.filter((s) => PRICING_CUE.test(s.text)).slice(0, 5).map((s) => s.text).join(" ");
    const pricing = priced ? extractPricing(priced) : null;
    const staged = sentences.find((s) => FUNDING_CUE.test(s.text) && normalizeStage(s.text) !== null);

    return {
        surface,
        url,
        reachable: true,
        ...(tagline ? { tagline } : {}),
        ...(description ? { description } : {}),
        ...(pricing ? { pricing_model: pricing } : {}),
        ...(staged ? { current_stage: normalizeStage(staged.text) as string } : {}),
        text_excerpt: text.slice(0, MAX_EXCERPT),
    };
}

// ==================== Fetching ====================

const MAX_PRESS_URLS = 2;

export function surfaceUrls(input: AIVisibilityInput): { surface: Surface; url: string }[] {
    const surfaces = input.public_surfaces;
    const out: { surface: Surface; url: string }[] = [];
    const website = surfaces?.website ?? input.ground_truth.website_url;
    if (website) out.push({ surface: "website", url: website });
    if (surfaces?.g2) out.push({ surface: "g2", url: surfaces.g2 });
    if (surfaces?.linkedin) out.push({ surface: "linkedin", url: surfaces.linkedin });
    if (surfaces?.product_hunt) out.push({ surface: "product_hunt", url: surfaces.product_hunt });
    for (const url of (surfaces?.press ?? []).slice(0, MAX_PRESS_URLS)) out.push({ surface: "press", url });
    return out;
}

export async function fetchSurfaces(
    input: AIVisibilityInput,
    fetcher: PageFetcher,
): Promise<{ snapshots: SurfaceSnapshot[]; errors: RunError[] }> {
    const snapshots: SurfaceSnapshot[] = [];
    const errors: RunError[] = [];
    await Promise.all(surfaceUrls(input).map(async ({ surface, url }) => {
        try {
            const page = await fetcher(url);
            if (page.status < 200 || page.status >= 300) throw new Error(`HTTP ${page.status}`);
            snapshots.push(snapshotFromHtml(surface, url, page.body));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            snapshots.push({ surface, url, reachable: false, error: message });
            // Many sites (LinkedIn, G2) block automated fetches, so an unreachable surface is reported, not hidden.
            errors.push({ node: "consistency_audit", message: `${surface} could not be fetched (${message})` });
        }
    }));
    snapshots.sort((a, b) => a.surface.localeCompare(b.surface) || a.url.localeCompare(b.url));
    return { snapshots, errors };
}

// ==================== Comparison ====================

function pricingConflict(a: PricingClaim, b: PricingClaim): boolean {
    if (a.model_type && b.model_type && !pricingTypesCompatible(a.model_type, b.model_type)) return true;
    return a.prices.length > 0 && b.prices.length > 0 && !a.prices.some((p) => b.prices.some((q) => q.amount === p.amount));
}

export function findConsistencyIssues(snapshots: SurfaceSnapshot[], groundTruth: NormalizedGroundTruth, config: VisibilityConfig): ConsistencyIssue[] {
    const reachable = snapshots.filter((s) => s.reachable);
    const threshold = config.surfaces.contradiction_threshold;
    const issues: ConsistencyIssue[] = [];
    const push = (surface: string, field: string, value: string, conflictsWith: string, conflicting: string): void => {
        issues.push({ surface, field, value, conflicts_with: conflictsWith, conflicting_value: conflicting });
    };

    for (const snap of reachable) {
        if (snap.description && groundTruth.product_description && dice(snap.description, groundTruth.product_description) < threshold) {
            push(snap.surface, "product_description", snap.description, "ground_truth", groundTruth.product_description);
        }
        const truthPricing = groundTruth.pricing_model ? extractPricing(groundTruth.pricing_model) : null;
        if (snap.pricing_model && truthPricing && groundTruth.pricing_model && pricingConflict(snap.pricing_model, truthPricing)) {
            push(snap.surface, "pricing_model", describePricing(snap.pricing_model), "ground_truth", groundTruth.pricing_model);
        }
        const truthStage = groundTruth.current_stage ? normalizeStage(groundTruth.current_stage) : null;
        if (snap.current_stage && truthStage && snap.current_stage !== truthStage) {
            push(snap.surface, "current_stage", snap.current_stage, "ground_truth", groundTruth.current_stage as string);
        }
    }

    for (let i = 0; i < reachable.length; i += 1) {
        for (let j = i + 1; j < reachable.length; j += 1) {
            const a = reachable[i] as SurfaceSnapshot;
            const b = reachable[j] as SurfaceSnapshot;
            if (a.tagline && b.tagline && dice(a.tagline, b.tagline) < threshold) push(b.surface, "tagline", b.tagline, a.surface, a.tagline);
            if (a.description && b.description && dice(a.description, b.description) < threshold) push(b.surface, "description", b.description, a.surface, a.description);
            if (a.pricing_model && b.pricing_model && pricingConflict(a.pricing_model, b.pricing_model)) {
                push(b.surface, "pricing_model", describePricing(b.pricing_model), a.surface, describePricing(a.pricing_model));
            }
            if (a.current_stage && b.current_stage && a.current_stage !== b.current_stage) push(b.surface, "current_stage", b.current_stage, a.surface, a.current_stage);
        }
    }
    return issues;
}
