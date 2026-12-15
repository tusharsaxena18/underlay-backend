// src\tests\businessModel\ingestion.test.ts
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { ingestDocument, normalizeVision, parseTextBlob, renderNormalizedDoc } from "../../agents/businessModel/tools/ingestion";
import type { VisionExtraction } from "../../types/businessModel";
import { STATED_DECK } from "./fixtures/sampleDecks";
import { writeMinimalPdf } from "./fixtures/minimalPdf";

const noVision = async (): Promise<VisionExtraction> => {
    throw new Error("vision must not be called");
};

test("text blobs split on slide headings and keep slide numbers", () => {
    const sections = parseTextBlob(STATED_DECK);
    assert.deepEqual(sections.map((s) => s.page), [1, 5, 8, 9]);
    assert.ok(sections.every((s) => s.source === "text-blob"));
});

test("text blobs without headings become one unnumbered section", () => {
    const sections = parseTextBlob("Just a paragraph about the company.");
    assert.equal(sections.length, 1);
    assert.equal(sections[0]?.page, null);
});

test("a text blob skips the vision pass", async () => {
    const { doc } = await ingestDocument(STATED_DECK, { extractVision: noVision, cacheDir: null, cacheTag: "t" });
    assert.equal(doc.visionAttempted, false);
    assert.deepEqual(doc.sourcesUsed, ["text-blob"]);
});

test("a missing PDF path is an error, not a text blob", async () => {
    await assert.rejects(
        ingestDocument("/no/such/deck.pdf", { extractVision: noVision, cacheDir: null, cacheTag: "t" }),
        /PDF file not found/,
    );
});

test("a file with a .pdf name but no PDF header is rejected", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-ingest-"));
    const file = path.join(dir, "fake.pdf");
    fs.writeFileSync(file, "not a pdf");
    await assert.rejects(ingestDocument(file, { extractVision: noVision, cacheDir: null, cacheTag: "t" }), /not a valid PDF/);
});

test("vision output keeps ranges only for chart reads", () => {
    const { metrics, tables } = normalizeVision({
        slides: [{ slide: 2, text: "Revenue chart" }],
        tables: [{ slide: 4, title: "P&L", headers: ["Year", "Revenue"], rows: ["2025 | 1000000"] }],
        metrics: [
            { label: "Revenue", value: 1_000_000, low: 900_000, high: 1_100_000, unit: "USD", slide: 2, read_from: "chart", context: "bar chart" },
            { label: "CAC", value: 500, low: 1, high: 2, unit: "USD", slide: 3, read_from: "text", context: "bullet" },
        ],
    });
    assert.deepEqual(metrics[0]?.range, { low: 900_000, high: 1_100_000 });
    assert.equal(metrics[1]?.range, null);
    assert.equal(tables[0]?.page, 4);
});

test("rendered document labels sources and slides, and truncates", () => {
    const rendered = renderNormalizedDoc({
        texts: parseTextBlob(STATED_DECK), tables: [], metrics: [], sourcesUsed: [], visionAttempted: false, visionSucceeded: false,
    });
    assert.match(rendered, /\[text-blob slide 8\]/);
    const short = renderNormalizedDoc({
        texts: parseTextBlob(STATED_DECK), tables: [], metrics: [], sourcesUsed: [], visionAttempted: false, visionSucceeded: false,
    }, 50);
    assert.match(short, /\[truncated\]$/);
});

test("an existing non-PDF file is rejected instead of being analysed as text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-ingest-"));
    const file = path.join(dir, "deck.docx");
    fs.writeFileSync(file, "binary-ish content");
    await assert.rejects(ingestDocument(file, { extractVision: noVision, cacheDir: null, cacheTag: "t" }), /Unsupported document type/);
});

test("the ingestion cache is keyed by the vision setup, not just the file", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-cache-"));
    const pdf = writeMinimalPdf("Acme Analytics pitch deck. Pricing $200 per seat per month, gross margin 75 percent.");
    let calls = 0;
    const vision = (label: string) => async (): Promise<VisionExtraction> => {
        calls++;
        return { slides: [{ slide: 1, text: label }], tables: [], metrics: [] };
    };

    const first = await ingestDocument(pdf, { extractVision: vision("model A"), cacheDir, cacheTag: "model-a" });
    const replay = await ingestDocument(pdf, { extractVision: vision("model A"), cacheDir, cacheTag: "model-a" });
    const switched = await ingestDocument(pdf, { extractVision: vision("model B"), cacheDir, cacheTag: "model-b" });

    assert.equal(calls, 2, "same setup replays the cache; a different setup re-runs the vision pass");
    assert.deepEqual(replay.doc, first.doc);
    assert.ok(switched.doc.texts.some((t) => t.text === "model B"));
});

test("a cache entry with the wrong shape is ignored, not trusted", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-cache-"));
    const pdf = writeMinimalPdf("Acme Analytics pitch deck. Pricing $200 per seat per month, gross margin 75 percent.");
    const vision = async (): Promise<VisionExtraction> => ({ slides: [{ slide: 1, text: "fresh" }], tables: [], metrics: [] });

    await ingestDocument(pdf, { extractVision: vision, cacheDir, cacheTag: "t" });
    const [cached] = fs.readdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir, cached!), JSON.stringify({ texts: "corrupt" }));

    const { doc } = await ingestDocument(pdf, { extractVision: vision, cacheDir, cacheTag: "t" });
    assert.ok(doc.texts.some((t) => t.text === "fresh"));
});

test("the size limit is checked on the base64 payload, so a 15 MB deck skips the vision pass", async () => {
    // 15 MB raw is under a naive 18 MB raw limit, but about 20 MB once base64-encoded, over Gemini's inline cap.
    const pdf = writeMinimalPdf("Acme Analytics pitch deck. Pricing $200 per seat per month, gross margin 75 percent.", 15 * 1024 * 1024);
    const { doc, events } = await ingestDocument(pdf, { extractVision: noVision, cacheDir: null, cacheTag: "t" });
    assert.equal(doc.visionAttempted, true);
    assert.equal(doc.visionSucceeded, false);
    assert.deepEqual(doc.sourcesUsed, ["pdf-parse-fork"]);
    assert.ok(events.some((e) => e.message.startsWith("Vision pass skipped")));
    fs.rmSync(path.dirname(pdf), { recursive: true, force: true });
});
