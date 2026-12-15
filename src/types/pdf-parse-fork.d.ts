// Minimal typings for the subset of pdf-parse-fork the ingestion step uses (the package ships none).
declare module "pdf-parse-fork" {
    interface PdfTextItem {
        str: string;
    }

    interface PdfPageData {
        pageNumber: number;
        getTextContent(options?: { normalizeWhitespace?: boolean }): Promise<{ items: PdfTextItem[] }>;
    }

    interface PdfParseOptions {
        pagerender?: (pageData: PdfPageData) => Promise<string>;
        max?: number;
    }

    interface PdfParseResult {
        numpages: number;
        text: string;
    }

    function pdfParse(dataBuffer: Uint8Array, options?: PdfParseOptions): Promise<PdfParseResult>;
    export = pdfParse;
}
