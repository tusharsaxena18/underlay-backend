// src\agents\founderDna\connectors\types.ts
import type { ProfileData } from "../../../types/founderDna";

export type { SearchCategory, SearchConnector } from "../../../types/search";

export interface ProfileConnector {
    /** Null when the source has no profile at that URL. Throws on transport or actor failure. */
    fetchProfile(profileUrl: string): Promise<ProfileData | null>;
}
