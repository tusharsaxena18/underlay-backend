// src\services\search\pageFetcher.ts
import { isFetchableUrl, type PageFetcher } from "../../agents/aiVisibility/tools/consistencyAudit";

export type { PageFetcher };

/** Bounded HTML fetch. Only public http(s) hosts, because URLs come from input and from search results. */
export function createPageFetcher(
    options: { timeoutMs: number; maxBytes: number; userAgent?: string },
    fetchFn: typeof fetch = fetch,
): PageFetcher {
    return async (url) => {
        if (!isFetchableUrl(url)) throw new Error("URL is not a public http(s) address");
        const response = await fetchFn(url, {
            signal: AbortSignal.timeout(options.timeoutMs),
            headers: { "user-agent": options.userAgent ?? "Underlay/1.0", accept: "text/html,application/xhtml+xml" },
        });
        const body = (await response.text()).slice(0, options.maxBytes);
        return { status: response.status, body };
    };
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };

export function htmlToText(html: string): string {
    return html
        .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&(amp|quot|#39|lt|gt|nbsp);/g, (m) => ENTITIES[m] ?? m)
        .replace(/\s+/g, " ")
        .trim();
}

export function metaDescription(html: string): string | null {
    const forward = /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i.exec(html);
    const reverse = /<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i.exec(html);
    const value = (forward?.[1] ?? reverse?.[1])?.trim();
    return value ? htmlToText(value) : null;
}
