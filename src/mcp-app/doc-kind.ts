// What a cited record is and how the viewer asks for it: no DOM, so tests can check it.

import { isPresentation } from "../mcp-server/cite.js";

export { isPresentation };

/** The parts of a citation that say what its record is. */
export type Typed = {
  recordId?: string | undefined;
  mimeType?: string | undefined;
  extension?: string | undefined;
  pageNum?: number[] | undefined;
};

/** How the open record is shown: drawn pages, a spreadsheet, a Word document, or the cited text. */
export type DocKind = "pdf" | "sheet" | "docx" | "text";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SHEET_EXTENSIONS = new Set(["xlsx", "xlsm", "xls", "xlsb", "ods", "csv", "tsv"]);

export const isCsv = (c: Typed) =>
  c.extension === "csv" || c.mimeType === "text/csv" || c.mimeType === "application/csv";

export function kindOf(c: Typed): DocKind {
  // A presentation is shown as the PDF PipesHub converts it to.
  if (c.mimeType === "application/pdf" || c.extension === "pdf" || isPresentation(c)) return "pdf";
  if (c.extension === "docx" || c.mimeType === DOCX_MIME) return "docx";
  const mime = c.mimeType ?? "";
  if (SHEET_EXTENSIONS.has(c.extension ?? "") || isCsv(c)
    || mime.includes("spreadsheet") || mime.includes("ms-excel")) return "sheet";
  return "text";
}

/** The arguments of one `pipeshub_preview_record` call for the citation's record. */
export function previewArguments(c: Typed, offset: number) {
  return { recordId: c.recordId, offset, ...(isPresentation(c) ? { as: "pdf" as const } : {}) };
}

/** The cited page, as the chip names it: a presentation's page is its slide. */
export function pageLabel(c: Typed): string {
  return `${isPresentation(c) ? "Slide" : "Page"} ${c.pageNum?.[0]}`;
}

/**
 * The pages a citation's quote is looked for on. A slide is where PipesHub says it is, so a
 * presentation's cited slide is the only page, even past `limit`; other records search the first `limit` pages.
 */
export function quotePages(c: Typed, numPages: number, limit: number): number[] {
  const slide = isPresentation(c) ? c.pageNum?.[0] : undefined;
  if (slide !== undefined) return slide >= 1 && slide <= numPages ? [slide] : [];
  return Array.from({ length: Math.min(numPages, limit) }, (_, i) => i + 1);
}
