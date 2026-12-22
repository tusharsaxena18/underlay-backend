// src\tests\marketIntelligence\worldBankFx.test.ts
// The World Bank FX importer: parsing, inversion to USD per unit, and use by the market tables. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { createMarketTables } from "../../agents/marketIntelligence/tools/tables";
import { fetchWorldBankFx, parseWorldBankFx } from "../../services/data/worldBankFx";
import { FxFileSchema } from "../../types/marketIntelligence";

const row = (iso3: string, country: string, date: string, value: number | null) => ({
    indicator: { id: "PA.NUS.FCRF", value: "Official exchange rate (LCU per US$, period average)" },
    country: { id: "XX", value: country },
    countryiso3code: iso3,
    date,
    value,
});

// Shape and values copied from a real response (2025 averages).
const RESPONSE = [
    { page: 1, pages: 1, per_page: 500, total: 4, lastupdated: "2026-12-16" },
    [
        row("IND", "India", "2025", 87.1584483507393),
        row("EMU", "Euro area", "2025", 0.88496895841236),
        row("NGA", "Nigeria", "2024", null),
        row("XYZ", "Unmapped", "2025", 2),
    ],
];

test("World Bank rates are inverted to USD per unit, dated at year end, and cite their source", () => {
    const entries = parseWorldBankFx(RESPONSE);
    assert.deepEqual(entries.map((e) => e.currency), ["EUR", "INR"], "null values and unmapped economies are skipped");
    const inr = entries.find((e) => e.currency === "INR")!;
    assert.ok(Math.abs(inr.usd_per_unit * 87.1584483507393 - 1) < 1e-5, "inverse, kept to 6 significant digits");
    assert.equal(inr.as_of, "2025-12-31");
    assert.match(inr.source, /PA\.NUS\.FCRF.*India 2025.*data\.worldbank\.org/);
    assert.doesNotThrow(() => FxFileSchema.parse({ entries }));
});

test("a rupee figure converts to USD through the generated table", () => {
    const tables = createMarketTables({ norms: [], cagr: [], fx: parseWorldBankFx(RESPONSE) }, new Date("2026-12-23"), 365, []);
    const usd = tables.toUsd(87_158_448_350.7393, "inr")!;
    assert.ok(Math.abs(usd - 1e9) / 1e9 < 1e-5, "₹8,715 crore is about $1B at the 2025 average");
    assert.equal(tables.toUsd(100, "BRL"), null, "a currency the table lacks stays unconverted");
});

test("the fetcher asks for the latest non-empty year in one request and fails loudly on HTTP errors", async () => {
    const urls: string[] = [];
    const ok: typeof fetch = async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify(RESPONSE), { status: 200 });
    };
    const entries = await fetchWorldBankFx({ fetchImpl: ok, economies: { INR: "IND", EUR: "EMU" } });
    assert.equal(entries.length, 2);
    assert.equal(urls.length, 1);
    assert.match(urls[0]!, /country\/IND;EMU\/indicator\/PA\.NUS\.FCRF\?format=json&mrnev=1/);

    const down: typeof fetch = async () => new Response("unavailable", { status: 503 });
    await assert.rejects(fetchWorldBankFx({ fetchImpl: down }), /HTTP 503/);
});
