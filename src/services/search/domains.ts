// src\services\search\domains.ts
// Publisher identity for "independent source" counts: two pages on blog.x.com and www.x.com are one publisher.
import { domainOf } from "../../agents/aiVisibility/tools/text";

// Second-level suffixes where the registrable name is one label further left (example.co.uk).
const TWO_LEVEL_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.in", "co.jp", "com.br", "co.nz", "com.sg", "co.za", "com.cn"]);

export function registrableDomain(host: string): string {
    const labels = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
    if (labels.length <= 2) return labels.join(".");
    const lastTwo = labels.slice(-2).join(".");
    return TWO_LEVEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

/** Registrable domain of a URL, or null when it has no usable host. */
export function publisherOf(url: string): string | null {
    const host = domainOf(url);
    return host ? registrableDomain(host) : null;
}

/** The name part of a registrable domain: "notion" for notion.so, "example" for example.co.uk. */
export const siteLabel = (domain: string): string => registrableDomain(domain).split(".")[0] ?? "";
