// src\services\data\worldBankFx.ts
// Builds FX table entries from the World Bank's "Official exchange rate (LCU per US$, period average)"
// indicator (PA.NUS.FCRF, sourced from the IMF's International Financial Statistics, CC BY 4.0). It needs no
// API key. Annual averages suit market-size reports, which state a market for a whole year.
import { z } from "zod";
import type { FxEntry } from "../../types/marketIntelligence";

const INDICATOR = "PA.NUS.FCRF";
const API_BASE = "https://api.worldbank.org/v2/country";

/**
 * Currency → the World Bank economy whose official rate is that currency's rate. The euro uses the Euro area
 * aggregate (EMU) rather than one member state.
 */
export const FX_ECONOMIES: Readonly<Record<string, string>> = {
    INR: "IND", EUR: "EMU", GBP: "GBR", JPY: "JPN", CNY: "CHN", CAD: "CAN", AUD: "AUS", NZD: "NZL",
    SGD: "SGP", HKD: "HKG", CHF: "CHE", SEK: "SWE", NOK: "NOR", DKK: "DNK", KRW: "KOR", IDR: "IDN",
    MYR: "MYS", THB: "THA", PHP: "PHL", VND: "VNM", AED: "ARE", SAR: "SAU", ILS: "ISR", BRL: "BRA",
    MXN: "MEX", ZAR: "ZAF", NGN: "NGA", KES: "KEN", TRY: "TUR", PLN: "POL",
};

const ResponseSchema = z.tuple([
    z.object({ lastupdated: z.string().optional() }).loose(),
    z.array(z.object({
        country: z.object({ value: z.string() }),
        countryiso3code: z.string(),
        date: z.string().regex(/^\d{4}$/),
        value: z.number().nullable(),
    })).nullable(),
]);

/** Turns a World Bank response into FX entries; economies with no value or an unknown code are skipped. */
export function parseWorldBankFx(raw: unknown, economies: Readonly<Record<string, string>> = FX_ECONOMIES): FxEntry[] {
    const [, rows] = ResponseSchema.parse(raw);
    const currencyOf = new Map(Object.entries(economies).map(([currency, iso3]) => [iso3, currency]));
    const entries: FxEntry[] = [];
    for (const row of rows ?? []) {
        const currency = currencyOf.get(row.countryiso3code);
        if (!currency || row.value === null || row.value <= 0) continue;
        entries.push({
            currency,
            // The indicator is local currency per US dollar; the table stores the inverse.
            usd_per_unit: Number((1 / row.value).toPrecision(6)),
            source: `World Bank ${INDICATOR} (IMF IFS), ${row.country.value} ${row.date} annual average, CC BY 4.0: https://data.worldbank.org/indicator/${INDICATOR}`,
            // The rate is a full-year average, so it is dated at the end of that year.
            as_of: `${row.date}-12-31`,
        });
    }
    return entries.sort((a, b) => a.currency.localeCompare(b.currency));
}

export interface FetchFxOptions {
    economies?: Readonly<Record<string, string>>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

/** Fetches the most recent non-empty annual rate for every economy in one request. */
export async function fetchWorldBankFx(options: FetchFxOptions = {}): Promise<FxEntry[]> {
    const economies = options.economies ?? FX_ECONOMIES;
    const fetchImpl = options.fetchImpl ?? fetch;
    const codes = Object.values(economies).join(";");
    // mrnev=1: most recent non-empty value per economy, so a late-reporting country still gets its last year.
    const url = `${API_BASE}/${codes}/indicator/${INDICATOR}?format=json&mrnev=1&per_page=500`;
    const response = await fetchImpl(url, {
        headers: { "User-Agent": "UnderlayMarketIntel/1.0" },
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
    if (!response.ok) throw new Error(`World Bank API returned HTTP ${response.status}`);
    return parseWorldBankFx(await response.json(), economies);
}
