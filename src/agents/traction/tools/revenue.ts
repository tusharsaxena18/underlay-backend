import fs from "fs/promises";
import type { RevenueResult } from "../../../types/traction";
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../../services/gemini";
import { invokeStructured } from "../../businessModel/tools/structuredLlm";
import { z } from "zod";

const REVENUE_PROMPT = `You are analyzing a pitch deck to extract the most recent annual revenue figure.

Looking at the revenue section, find the FY (fiscal year) revenue amount stated.

Return an object with:
- value: the numeric revenue amount
- currency: the ISO currency code (e.g., USD, EUR, INR)
- period: the fiscal year period (e.g., "FY25", "FY2024")
- page: the page number where this was found

If no revenue figure is found, return null. Do not guess or extrapolate.`;

const RevenueSchema = z.object({
    value: z.number().positive(),
    currency: z.string().length(3),
    period: z.string(),
    page: z.number().int().min(1),
}).nullable();

export interface RevenueInput {
    docs: string[];
}

export interface RevenueError {
    tool: "revenue";
    reason: string;
}

export async function extractRevenue(
    input: RevenueInput,
    model = createGeminiModel(DEFAULT_GEMINI_MODEL),
): Promise<RevenueResult | null> {
    if (!input.docs || input.docs.length === 0) {
        return null;
    }

    const docPath = input.docs[0];
    if (!docPath) {
        return null;
    }

    let pdfBuffer: Buffer;
    try {
        pdfBuffer = await fs.readFile(docPath);
    } catch (err) {
        throw new Error(`PDF file not found: ${docPath}`);
    }

    // Check if it's a valid PDF
    if (pdfBuffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
        throw new Error(`File is not a valid PDF: ${docPath}`);
    }

    const base64Pdf = pdfBuffer.toString("base64");

    try {
        const result = await invokeStructured(
            model,
            RevenueSchema,
            "extract_revenue",
            [
                { type: "file", mimeType: "application/pdf", data: base64Pdf },
                { type: "text", text: REVENUE_PROMPT },
            ],
            { timeoutMs: 300_000, attempts: 2 },
        );

        if (result === null) {
            return null;
        }

        return {
            value: result.value,
            currency: result.currency,
            period: result.period,
            source: `page ${result.page}`,
            trust: "claimed",
        };
    } catch (err) {
        throw new Error(`Revenue extraction failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}