import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import pdfParse from "pdf-parse-fork";
import {
    NormalizedDoc,
    SourcedMetric,
    SourcedTable,
    SourcedText,
    TraceEvent,
    VisionExtraction,
    VisionExtractionSchema,
} from "../../../types/businessModel";
import { invokeStructured } from "../../../services/structuredLlm";
import { traceEvent } from "./trace";

// Bump when the NormalizedDoc shape or the vision prompt changes, so stale cache entries are ignored.
const CACHE_VERSION = "v4";
// Gemini caps a whole inline request at 20 MB and the PDF travels base64-encoded (about 4/3 of its size),
// so the encoded size is what is checked, with headroom for the prompt. Larger decks need the Files API.
const MAX_INLINE_BASE64_BYTES = 19 * 1024 * 1024;
const MIN_TEXT_LAYER_CHARS = 50;

export interface IngestionOptions {
    extractVision: (pdfBase64: string) => Promise<VisionExtraction>;
    /** Directory for the content-hash cache of complete ingestion results; null disables caching. */
    cacheDir: string | null;
    /** Identifies the vision setup (e.g. model names), so switching models does not replay another model's extraction. */
    cacheTag: string;
}

export interface IngestionResult {
    doc: NormalizedDoc;
    events: TraceEvent[];
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Carries the events logged before the failure, so the trace shows why ingestion gave up. */
export class IngestionError extends Error {
    constructor(message: string, readonly events: TraceEvent[]) {
        super(message);
        this.name = "IngestionError";
    }
}

async function isFile(p: string): Promise<boolean> {
    try {
        return (await fs.stat(p)).isFile();
    } catch {
        // A missing path just means the input is not a file path.
        return false;
    }
}

const VISION_PROMPT = `You are reading a startup pitch deck PDF. Slide numbers are the PDF page numbers (1-based).
1. "slides": for every slide, transcribe the key text and numbers as plain prose (multi-column layouts in reading order).
2. "tables": reproduce every literal table with its slide, title, headers, and one string per row with cells joined by " | ".
3. "metrics": every financial or unit-economics figure visible (CAC, LTV, payback, price, gross margin, COGS, revenue,
   churn, ARPU, marketing spend, new customers, ...). "read_from" is where it appears: "text", "table", or "chart"
   (read off a graph or infographic). For chart reads give your best low/high estimate around the value; otherwise
   low and high are null. Keep the deck's own currency and units; do not convert.`;

/**
 * Vision-model pass over the whole PDF: catches tables and numbers that only exist inside charts.
 * Takes a primary model plus fallbacks, so a stronger model with a small free quota can be tried first.
 */
export function createVisionExtractor(models: [BaseChatModel, ...BaseChatModel[]]) {
    return (pdfBase64: string): Promise<VisionExtraction> =>
        invokeStructured(
            models,
            VisionExtractionSchema,
            "business_model_vision_extraction",
            [
                { type: "file", mimeType: "application/pdf", data: pdfBase64 },
                { type: "text", text: VISION_PROMPT },
            ],
            // Reading a whole deck takes longer, and each retry re-sends the PDF, so keep retries low.
            // The timeout covers the fallback model too, hence the extra headroom.
            { timeoutMs: 300_000, attempts: 2 },
        );
}

/**
 * Splits a raw text deck into sections on "Slide N" / "Page N" headings so citations keep
 * their slide numbers; text with no headings becomes a single unnumbered block.
 */
export function parseTextBlob(text: string): SourcedText[] {
    const sections: { page: number | null; lines: string[] }[] = [{ page: null, lines: [] }];
    for (const line of text.split(/\r?\n/)) {
        const heading = line.match(/^\s*(?:slide|page)\s+(\d+)\b/i);
        if (heading?.[1]) sections.push({ page: Number(heading[1]), lines: [] });
        sections[sections.length - 1]!.lines.push(line);
    }

    return sections
        .map((s) => ({ page: s.page, text: s.lines.join("\n").trim() }))
        .filter((s) => s.text.length > 0)
        .map((s, i) => ({ id: `tb${i + 1}`, page: s.page, text: s.text, source: "text-blob" as const }));
}

async function extractPdfText(buffer: Buffer): Promise<SourcedText[]> {
    const pages: { page: number; text: string }[] = [];
    // Small Buffers can be views into Node's shared pool; pdf.js reads the underlying ArrayBuffer and
    // ignores the view offset ("bad XRef entry"), so it gets a standalone copy of the bytes.
    await pdfParse(new Uint8Array(buffer), {
        pagerender: async (pageData) => {
            const content = await pageData.getTextContent({ normalizeWhitespace: true });
            const text = content.items.map((item) => item.str).join(" ").replace(/\s+/g, " ").trim();
            pages.push({ page: pageData.pageNumber, text });
            return text;
        },
    });

    const texts = pages
        .filter((p) => p.text.length > 0)
        .map((p) => ({ id: `pt${p.page}`, page: p.page, text: p.text, source: "pdf-text" as const }));
    const totalChars = texts.reduce((n, t) => n + t.text.length, 0);
    // Image-only decks often yield a few stray characters; treat that as no text layer.
    return totalChars >= MIN_TEXT_LAYER_CHARS ? texts : [];
}

export function normalizeVision(vision: VisionExtraction): Pick<NormalizedDoc, "texts" | "tables" | "metrics"> {
    const texts: SourcedText[] = vision.slides
        .filter((s) => s.text.trim().length > 0)
        .map((s, i) => ({ id: `vt${i + 1}`, page: s.slide, text: s.text.trim(), source: "vision" }));

    const tables: SourcedTable[] = vision.tables.map((t, i) => ({
        id: `tbl${i + 1}`,
        page: t.slide,
        title: t.title,
        headers: t.headers,
        rows: t.rows,
    }));

    const metrics: SourcedMetric[] = vision.metrics.map((m, i) => ({
        id: `m${i + 1}`,
        label: m.label,
        value: m.value,
        // Only chart reads are estimates; text and table values are exact as written.
        range: m.read_from === "chart" && m.low !== null && m.high !== null ? { low: m.low, high: m.high } : null,
        unit: m.unit,
        page: m.slide,
        readFrom: m.read_from,
        context: m.context,
    }));

    return { texts, tables, metrics };
}

async function readCache(cacheFile: string): Promise<NormalizedDoc | null> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fs.readFile(cacheFile, "utf-8"));
    } catch {
        // Cache miss or unreadable entry: fall through to a fresh ingestion.
        return null;
    }
    // An entry from an older or corrupted write is ignored rather than fed into the pipeline.
    const doc = parsed as Partial<NormalizedDoc> | null;
    const valid = doc !== null && typeof doc === "object"
        && Array.isArray(doc.texts) && Array.isArray(doc.tables) && Array.isArray(doc.metrics)
        && Array.isArray(doc.sourcesUsed) && doc.visionSucceeded === true;
    return valid ? (doc as NormalizedDoc) : null;
}

/**
 * Document ingestion + normalization. A PDF path gets a text-layer pass and a vision pass
 * (slides, tables and chart values); anything else is treated as an already-extracted text blob.
 */
export async function ingestDocument(document: string, options: IngestionOptions): Promise<IngestionResult> {
    const events: TraceEvent[] = [];
    const looksLikePdf = document.trim().toLowerCase().endsWith(".pdf");

    if (!looksLikePdf) {
        // A bare path to a non-PDF file would otherwise be analysed as if the path itself were the deck.
        const candidate = document.trim();
        if (!/\s/.test(candidate) && (await isFile(path.resolve(candidate)))) {
            throw new Error(`Unsupported document type: ${path.basename(candidate)} (expected a PDF path or extracted text)`);
        }
        const texts = parseTextBlob(document);
        events.push(traceEvent("ingestion", "Input treated as a text blob; vision pass skipped", {
            sections: texts.length,
            chars: document.length,
        }));
        return {
            doc: { texts, tables: [], metrics: [], sourcesUsed: ["text-blob"], visionAttempted: false, visionSucceeded: false },
            events,
        };
    }

    const filePath = path.resolve(document.trim());
    if (!(await isFile(filePath))) throw new Error(`PDF file not found: ${path.basename(filePath)}`);

    const buffer = await fs.readFile(filePath);
    if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
        throw new Error(`File is not a valid PDF: ${path.basename(filePath)}`);
    }

    let cacheFile: string | null = null;
    if (options.cacheDir) {
        const hash = crypto.createHash("sha256").update(buffer).digest("hex");
        const tag = crypto.createHash("sha256").update(options.cacheTag).digest("hex").slice(0, 12);
        cacheFile = path.join(options.cacheDir, `${hash}.${CACHE_VERSION}.${tag}.json`);
        const cached = await readCache(cacheFile);
        if (cached) {
            events.push(traceEvent("ingestion", "Using cached ingestion result", { hash }));
            return { doc: cached, events };
        }
    }

    let pdfTexts: SourcedText[] = [];
    try {
        pdfTexts = await extractPdfText(buffer);
        events.push(traceEvent("ingestion", `Text layer: ${pdfTexts.length} pages with text`));
    } catch (err) {
        // A broken text layer is recoverable: the vision pass can still read the slides.
        events.push(traceEvent("ingestion", "Text layer extraction failed", { error: errorMessage(err) }));
    }

    let vision: Pick<NormalizedDoc, "texts" | "tables" | "metrics"> = { texts: [], tables: [], metrics: [] };
    let visionSucceeded = false;
    const base64Bytes = Math.ceil(buffer.length / 3) * 4;
    if (base64Bytes > MAX_INLINE_BASE64_BYTES) {
        events.push(traceEvent("ingestion", "Vision pass skipped: PDF exceeds the inline request size limit", {
            bytes: buffer.length,
            base64_bytes: base64Bytes,
        }));
    } else {
        try {
            vision = normalizeVision(VisionExtractionSchema.parse(await options.extractVision(buffer.toString("base64"))));
            visionSucceeded = true;
            events.push(traceEvent("ingestion", "Vision pass complete", {
                slides: vision.texts.length,
                tables: vision.tables.length,
                metrics: vision.metrics.length,
                chart_reads: vision.metrics.filter((m) => m.readFrom === "chart").length,
            }));
        } catch (err) {
            events.push(traceEvent("ingestion", "Vision pass failed", { error: errorMessage(err) }));
        }
    }

    if (pdfTexts.length === 0 && !visionSucceeded) {
        throw new IngestionError("No content could be extracted: the PDF has no text layer and the vision pass did not succeed.", events);
    }

    const doc: NormalizedDoc = {
        texts: [...pdfTexts, ...vision.texts],
        tables: vision.tables,
        metrics: vision.metrics,
        sourcesUsed: [
            ...(pdfTexts.length ? ["pdf-parse-fork"] : []),
            ...(visionSucceeded ? ["gemini-vision-extraction"] : []),
        ],
        visionAttempted: true,
        visionSucceeded,
    };

    // Only complete results are cached; a degraded run should be retried, not replayed.
    if (cacheFile && visionSucceeded) {
        await fs.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.writeFile(cacheFile, JSON.stringify(doc), "utf-8");
    }
    return { doc, events };
}

/** Renders the normalized doc as labelled text for the LLM steps, keeping slide numbers visible. */
export function renderNormalizedDoc(doc: NormalizedDoc, maxChars = 120_000): string {
    const parts: string[] = ["=== TEXT (labelled by source and slide) ==="];
    for (const t of doc.texts) {
        parts.push(`[${t.source}${t.page !== null ? ` slide ${t.page}` : ""}] ${t.text}`);
    }

    if (doc.tables.length) {
        parts.push("\n=== TABLES ===");
        for (const tb of doc.tables) {
            parts.push(`[table slide ${tb.page ?? "?"}] ${tb.title}`, tb.headers.join(" | "), ...tb.rows);
        }
    }

    if (doc.metrics.length) {
        parts.push("\n=== FIGURES SEEN BY THE VISION PASS (read-from tagged) ===");
        for (const m of doc.metrics) {
            const range = m.range ? ` (estimated range ${m.range.low} to ${m.range.high})` : "";
            parts.push(`[slide ${m.page ?? "?"}, read from ${m.readFrom}] ${m.label} = ${m.value ?? "n/a"} ${m.unit ?? ""}${range}. ${m.context}`);
        }
    }

    const out = parts.join("\n");
    return out.length > maxChars ? `${out.slice(0, maxChars)}\n[truncated]` : out;
}
