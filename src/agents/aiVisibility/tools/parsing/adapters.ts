// src\agents\aiVisibility\tools\parsing\adapters.ts
// One adapter per provider: each model formats answers and citations differently, so normalisation is per model.
// Adding a provider means adding an entry here; providers without one use the generic adapter.
import type { CitedSource } from "../../../../types/aiVisibility";
import { domainOf } from "../text";

export interface NormalizedResponse {
    text: string;
    citations: CitedSource[];
    notes: string[];
}

export interface AdapterInput {
    response_text?: string | undefined;
    citations?: string[] | undefined;
}

export interface ModelAdapter {
    provider: string;
    normalize(raw: AdapterInput): NormalizedResponse;
}

const URL_IN_TEXT = /https?:\/\/[^\s)\]>"']+/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const ZERO_WIDTH = /[​-‍﻿]/g;
// Gemini grounding returns opaque redirect URLs; their domain says nothing about the real source.
const OPAQUE_HOSTS = new Set(["vertexaisearch.cloud.google.com"]);

function toCited(urls: string[], notes: string[]): CitedSource[] {
    const seen = new Set<string>();
    const cited: CitedSource[] = [];
    for (const url of urls) {
        const domain = domainOf(url);
        if (!domain || seen.has(url)) continue;
        if (OPAQUE_HOSTS.has(domain)) {
            notes.push("dropped an opaque grounding redirect URL");
            continue;
        }
        seen.add(url);
        cited.push({ url, domain });
    }
    return cited;
}

const geminiAdapter: ModelAdapter = {
    provider: "gemini",
    normalize(raw) {
        const notes: string[] = [];
        const text = (raw.response_text ?? "").replace(ZERO_WIDTH, "");
        return { text, citations: toCited(raw.citations ?? [], notes), notes };
    },
};

/** Markdown links keep their label (so a linked product name still counts as a mention); inline URLs become citations. */
const genericAdapter: ModelAdapter = {
    provider: "generic",
    normalize(raw) {
        const notes: string[] = [];
        const original = (raw.response_text ?? "").replace(ZERO_WIDTH, "");
        const linked = [...original.matchAll(MARKDOWN_LINK)].map((m) => m[2] ?? "");
        const text = original.replace(MARKDOWN_LINK, "$1");
        const bare = text.match(URL_IN_TEXT) ?? [];
        return { text, citations: toCited([...(raw.citations ?? []), ...linked, ...bare], notes), notes };
    },
};

// Grounded Gemini formats answers the same way; its citations are already resolved by the provider.
const ADAPTERS: Record<string, ModelAdapter> = { gemini: geminiAdapter, gemini_grounded: geminiAdapter };

export const getAdapter = (provider: string): ModelAdapter => ADAPTERS[provider] ?? genericAdapter;
