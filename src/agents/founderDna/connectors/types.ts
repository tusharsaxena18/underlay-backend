// src\agents\founderDna\connectors\types.ts
import type { ProfileData, SearchResult } from "../../../types/founderDna";

export type SearchCategory = "general" | "news";

export interface SearchConnector {
    search(query: string, category: SearchCategory): Promise<SearchResult[]>;
}

export interface ProfileConnector {
    /** Null when the source has no profile at that URL. Throws on transport or actor failure. */
    fetchProfile(profileUrl: string): Promise<ProfileData | null>;
}
