// src\agents\founderDna\connectors\pageFetcher.ts
// Moved to src/services/search so every agent shares one fetcher.
import { createPageFetcher as createSharedPageFetcher, type PageFetcher } from "../../../services/search/pageFetcher";

export { htmlToText, metaDescription } from "../../../services/search/pageFetcher";
export type { PageFetcher };

export const createPageFetcher = (options: { timeoutMs: number; maxBytes: number }, fetchFn: typeof fetch = fetch): PageFetcher =>
    createSharedPageFetcher({ ...options, userAgent: "UnderlayFounderDna/1.0" }, fetchFn);
