import PDFDocument from "pdfkit";
import { PassThrough } from "stream";
import { resolveReportBranding, PDF_DARK, PDF_GRAY, PDF_WHITE } from "./reportBranding.js";
import { resolveReportLogoUrl } from "./reportLogo.js";
import type { ReportBranding } from "./reportBranding.js";

export const PDF_W = 595 - 120; // usable width at 60px margins
export const PDF_MARGIN = 60;

/** Resolve a fetchable image source. A data:/http(s): URL is used directly;
 *  anything else (an object-storage path) is fetched through the caller's
 *  resolver. The resolver is supplied by the route that owns object storage. */
export type LogoResolver = (logoRef: string) => Promise<string | null>;

export async function resolveLogoBytes(logoRef: string, resolveSigned?: LogoResolver): Promise<Buffer | null> {
  try {
    let src = logoRef;
    if (!/^(https?:\/\/|data:)/i.test(logoRef) && resolveSigned) {
      const resolved = await resolveSigned(logoRef);
      if (!resolved) return null;
      src = resolved;
    } else if (!/^(https?:\/\/|data:)/i.test(logoRef)) {
      const resolved = await resolveReportLogoUrl(logoRef);
      if (!resolved) return null;
      src = resolved;
    }
    if (/^data:/i.test(src)) {
      const b64 = src.split(",")[1];
      return b64 ? Buffer.from(b64, "base64") : null;
    }
    const res = await fetch(src, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export function buildPdfBuffer(builder: (doc: InstanceType<typeof PDFDocument>) => void | Promise<void>): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ margin: PDF_MARGIN, size: "A4" });
    const fillBackground = () => {
      doc.save();
      doc.rect(0, 0, doc.page.width, doc.page.height).fill(PDF_DARK);
      doc.restore();
    };
    fillBackground();
    doc.on("pageAdded", fillBackground);

    const chunks: Buffer[] = [];
    const stream = new PassThrough();
    stream.on("data", (c) => chunks.push(c as Buffer));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
    doc.on("error", reject);
    doc.pipe(stream);
    Promise.resolve(builder(doc))
      .then(() => doc.end())
      .catch(reject);
  });
}

/** Render the branded header bar (logo + company + contact + title). Returns the
 *  y-cursor after the subtitle. */
export async function pdfHeader(
  doc: InstanceType<typeof PDFDocument>,
  title: string,
  subtitle: string,
  branding: ReportBranding,
  resolveSigned?: LogoResolver,
): Promise<number> {
  doc.rect(0, 0, 595, 82).fill(PDF_DARK);

  let textX = 60;
  // Logo on the left when available
  if (branding.logoUrl) {
    const bytes = await resolveLogoBytes(branding.logoUrl, resolveSigned);
    if (bytes) {
      try {
        doc.image(bytes, 60, 14, { height: 40 });
        textX = 116;
      } catch {
        /* skip invalid logo */
      }
    }
  }

  doc.font("Helvetica-Bold").fontSize(16).fillColor(branding.primary).text(branding.companyName, textX, 18);
  if (branding.tagline) doc.font("Helvetica").fontSize(8).fillColor(PDF_GRAY).text(branding.tagline, textX, 40);
  doc.font("Helvetica-Bold").fontSize(11).fillColor(PDF_WHITE).text(title.toUpperCase(), 60, 62);

  let y = 98;
  doc.font("Helvetica").fontSize(9).fillColor(PDF_GRAY).text(subtitle, 60, y);
  return y + 22;
}

/** Section title with brand-coloured underline. */
export function pdfSection(
  doc: InstanceType<typeof PDFDocument>,
  label: string,
  y: number,
  accentColor: string,
): number {
  if (y > 110) y += 16;
  if (y + 40 > doc.page.height - 55) { doc.addPage(); y = 55; }
  doc.font("Helvetica-Bold").fontSize(11).fillColor(accentColor).text(label, 60, y, { width: PDF_W });
  y = doc.y + 3;
  doc.moveTo(60, y).lineTo(535, y).strokeColor(accentColor).lineWidth(0.7).stroke();
  return y + 10;
}

/** Labeled sub-section with accent bar. */
export function pdfSubBlock(
  doc: InstanceType<typeof PDFDocument>,
  label: string,
  body: string,
  y: number,
  accentColor: string,
): number {
  if (y + 50 > doc.page.height - 55) { doc.addPage(); y = 55; }
  if (label) {
    doc.rect(60, y + 1, 3, 10).fill(accentColor);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(accentColor).text(label, 68, y, { width: PDF_W - 8 });
    y = doc.y + 3;
    doc.font("Helvetica").fontSize(9).fillColor("#b0c4d8").text(body, 68, y, { width: PDF_W - 8 });
  } else {
    doc.font("Helvetica").fontSize(9).fillColor(PDF_WHITE).text(body, 60, y, { width: PDF_W });
  }
  return doc.y + 12;
}

/** Plain body text. */
export function pdfBody(doc: InstanceType<typeof PDFDocument>, text: string, y: number): number {
  doc.font("Helvetica").fontSize(9).fillColor(PDF_WHITE).text(text, 60, y, { width: PDF_W });
  return doc.y + 12;
}

/** Split AI text on ALL-CAPS section labels. */
export function pdfParseSubsections(text: string): Array<{ label: string; body: string }> {
  const re = /\b([A-Z]{2,}(?:\s+[A-Z]{2,})*(?:\s+\d+)?(?:\s*\([^)]{1,100}\))?)\s*(?:-|:)\s*/g;
  const candidates: Array<{ index: number; end: number; label: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(0, m.index).trim();
    if (m.index === 0 || /\.\s*$/.test(before)) {
      candidates.push({ index: m.index, end: m.index + m[0].length, label: m[1].trim() });
    }
  }
  if (candidates.length < 2) return [{ label: "", body: text.trim() }];
  const results: Array<{ label: string; body: string }> = [];
  if (candidates[0].index > 0) {
    const pre = text.slice(0, candidates[0].index).trim();
    if (pre) results.push({ label: "", body: pre });
  }
  for (let i = 0; i < candidates.length; i++) {
    const bodyEnd = candidates[i + 1]?.index ?? text.length;
    const body = text.slice(candidates[i].end, bodyEnd).trim();
    if (body) results.push({ label: candidates[i].label, body });
  }
  return results;
}

/** Draw the footer (custom footer text + page number) on the current page. */
export function pdfFooter(doc: InstanceType<typeof PDFDocument>, branding: ReportBranding, generated: string): void {
  const y = doc.page.height - 28;
  doc.moveTo(60, y - 4).lineTo(535, y - 4).strokeColor("#1e2e40").lineWidth(0.5).stroke();
  doc.font("Helvetica").fontSize(7).fillColor(PDF_GRAY)
    .text(`${branding.footer} · ${generated}`, 60, y, { width: PDF_W, align: "left", continued: false });
  doc.font("Helvetica").fontSize(7).fillColor(PDF_GRAY)
    .text(`Page ${doc.bufferedPageRange().start + 1}`, 495, y, { width: 40, align: "right" });
}
