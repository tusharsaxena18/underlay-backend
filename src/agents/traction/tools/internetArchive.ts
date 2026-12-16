import type { InternetArchive } from "../../../types/traction";

const INTERNET_ARCHIVE_BASE_URL = "https://web.archive.org/cdx/search/cdx";
const TIMEOUT_MS = 20000;

export interface InternetArchiveInput {
    domain: string;
}

export interface InternetArchiveError {
    tool: "internetArchive";
    reason: string;
}

// Normalize domain: lowercase, strip protocol, strip www.
export function normalizeDomain(domain: string): string {
    let normalized = domain.trim().toLowerCase();
    // Strip protocol
    normalized = normalized.replace(/^https?:\/\//, "");
    // Strip www.
    normalized = normalized.replace(/^www\./, "");
    // Strip path
    const slashIndex = normalized.indexOf("/");
    if (slashIndex > 0) {
        normalized = normalized.substring(0, slashIndex);
    }
    return normalized;
}

export async function checkInternetArchive(
    input: InternetArchiveInput,
    now = Date.now,
): Promise<InternetArchive | null> {
    try {
        const domain = normalizeDomain(input.domain);

        const url = new URL(INTERNET_ARCHIVE_BASE_URL);
        url.searchParams.set("url", domain);
        url.searchParams.set("limit", "1");
        url.searchParams.set("output", "json");
        url.searchParams.set("fl", "timestamp");

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

        let response;
        try {
            response = await fetch(url.toString(), {
                method: "GET",
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const rawData = await response.json();

        // Response is an array: [[header], [timestamp, ...], ...]
        // The first row is a header, subsequent rows are data
        if (!Array.isArray(rawData) || rawData.length < 2) {
            // No snapshots found
            return {
                firstSnapshot: null,
                ageYears: null,
            };
        }

        // Get the timestamp from the first data row (row index 1)
        const firstRow = rawData[1];
        if (!Array.isArray(firstRow) || firstRow.length === 0) {
            return {
                firstSnapshot: null,
                ageYears: null,
            };
        }

        const timestamp = String(firstRow[0]);

        // Timestamp format: YYYYMMDDHHMMSS
        // Parse it to a date
        const year = parseInt(timestamp.substring(0, 4), 10);
        const month = parseInt(timestamp.substring(4, 6), 10) - 1; // 0-indexed
        const day = parseInt(timestamp.substring(6, 8), 10);

        const firstSnapshotDate = new Date(year, month, day);

        // Calculate age in years
        const nowDate = new Date(now());
        const ageMs = nowDate.getTime() - firstSnapshotDate.getTime();
        const ageYears = ageMs / (1000 * 60 * 60 * 24 * 365.25);

        // Format the date as YYYY-MM-DD
        const firstSnapshot = `${firstSnapshotDate.getFullYear()}-${String(firstSnapshotDate.getMonth() + 1).padStart(2, "0")}-${String(firstSnapshotDate.getDate()).padStart(2, "0")}`;

        return {
            firstSnapshot,
            ageYears: Math.round(ageYears * 10) / 10, // Round to 1 decimal place
        };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);

        if (errorMessage.includes("aborted") || errorMessage.includes("AbortError")) {
            throw new Error("Internet Archive timeout");
        }

        throw new Error(`Internet Archive failed: ${errorMessage}`);
    }
}