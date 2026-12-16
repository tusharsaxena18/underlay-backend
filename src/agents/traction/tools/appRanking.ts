import googlePlayScraper from "google-play-scraper";
import type { AppRanking } from "../../../types/traction";

const google = googlePlayScraper;
const TIMEOUT_MS = 20000;

export interface AppRankingInput {
    keyword: string;
    playPackage: string;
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

        let result;
        try {
            result = await google.app({
                appId: input.playPackage,
                country: input.country,
            });
        } finally {
            clearTimeout(timeout);
        }

        // If we got the app directly by package, we have its details
        const checkedAt = new Date(now()).toISOString().split(".")[0] + "Z";

        // google-play-scraper doesn't return keyword rank, only app details
        // We need to search by keyword to get the position
        let rank = null;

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

            // Find the app in search results (1-based position)
            const foundIndex = searchResults.findIndex(
                (app: { appId: string }) => app.appId === input.playPackage,
            );

            if (foundIndex >= 0) {
                rank = foundIndex + 1;
            }
            // If not found in top 250, rank stays null
        } catch (searchErr) {
            // Search failed, but we have the app info
            // Search is best effort; rank can be null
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