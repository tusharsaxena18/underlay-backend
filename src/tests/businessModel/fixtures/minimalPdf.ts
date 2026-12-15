// Builds a tiny one-page PDF with a real text layer, so the PDF ingestion path can be tested without new dependencies.
import fs from "fs";
import os from "os";
import path from "path";

/** paddingBytes adds a PDF comment so size-limit behaviour can be tested with a still-valid file. */
export function writeMinimalPdf(text: string, paddingBytes = 0): string {
    const escaped = text.replace(/[\\()]/g, (c) => `\\${c}`);
    const content = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];

    let pdf = "%PDF-1.4\n";
    if (paddingBytes > 0) pdf += `%${"x".repeat(paddingBytes)}\n`;
    const offsets: number[] = [];
    objects.forEach((body, i) => {
        offsets.push(Buffer.byteLength(pdf, "latin1"));
        pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xrefOffset = Buffer.byteLength(pdf, "latin1");
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bm-pdf-")), "deck.pdf");
    fs.writeFileSync(file, pdf, "latin1");
    return file;
}
