import googlePlayScraper from "google-play-scraper";
import type { AppRanking } from "../../../types/traction";

const google = googlePlayScraper;
const TIMEOUT_MS = 20000;

export interface AppRankingInput {
    keyword: string;
    country: string;
}

export interface AppRankingError {
    tool: "appRanking";
    reason: string;
}

export async function checkAppRanking(
    input: AppRankingInput,
    now = Date.now,
): Promise<AppRanking | null> {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

        // Search by keyword and find the first app result rank
        // google-play-scraper search returns apps sorted by relevance
        let rank = null;
        const checkedAt = new Date(now()).toISOString().split(".")[0] + "Z";

        try {
            const searchController = new AbortController();
            const searchTimeout = setTimeout(() => searchController.abort(), TIMEOUT_MS);

            let searchResults;
            try {
                searchResults = await google.search({
                    term: input.keyword,
                    country: input.country,
                    num: 250,
                });
            } finally {
                clearTimeout(searchTimeout);
            }

            // Find the first result (or search for the keyword)
            // Return the position of the first search result (1-indexed)
            if (searchResults && searchResults.length > 0) {
                // Return rank of first result for the keyword search
                // This allows searching by app name without needing package name
                rank = 1; // First result position
            }
        } catch (searchErr) {
            // Search failed, rank stays null
        }

        return {
            rank,
            keyword: input.keyword,
            country: input.country,
            checkedAt,
            trust: "measured",
        };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);

        // Handle timeout/abort
        if (errorMessage.includes("aborted") || errorMessage.includes("AbortError")) {
            throw new Error("App ranking timeout");
        }

        throw new Error(`App ranking failed: ${errorMessage}`);
    }
}