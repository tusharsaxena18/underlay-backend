// src\services\search\sourceText.ts
// Numbered source texts for LLM reads, and the quote check every read must pass: a quote that is not in its
// source is the model's own words and is dropped.
import { normalizeText } from "../../agents/founderDna/tools/matching";
import type { SearchResult, SourceText } from "../../types/search";

export function toSourceTexts(results: SearchResult[]): SourceText[] {
    return results.map((r, index) => ({ index, title: r.title, url: r.url, text: r.snippet, published_at: r.published_at }));
}

export const renderSources = (sources: SourceText[]): string =>
    sources.map((s) => `[${s.index}] ${s.title}\n${s.text}${s.published_at ? `\n(published ${s.published_at})` : ""}`).join("\n\n");

export function quoteInSource(quote: string, source: SourceText): boolean {
    const needle = normalizeText(quote);
    return needle.length > 0 && normalizeText(`${source.title} ${source.text}`).includes(needle);
}

export const sourceAt = (sources: SourceText[], index: number): SourceText | undefined => sources.find((s) => s.index === index);
