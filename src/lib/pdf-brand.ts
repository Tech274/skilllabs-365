import type { jsPDF } from "jspdf";
import { BRAND } from "./brand";

let logoDataUrl: string | null = null;

/** Fetch the company logo once and cache it as a data URL for jsPDF. */
export async function brandLogoDataUrl(): Promise<string | null> {
  if (logoDataUrl) return logoDataUrl;
  try {
    let res = await fetch(BRAND.logoUrl);
    if (!res.ok) res = await fetch(BRAND.logoFallbackUrl);
    if (!res.ok) return null;
    const blob = await res.blob();
    logoDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return logoDataUrl;
  } catch {
    return null;
  }
}

/**
 * Draw the branded letterhead (logo + company name + document title) at the top
 * of the current page and return the Y offset where body content should start.
 */
export async function drawBrandHeader(doc: jsPDF, title: string, margin = 40): Promise<number> {
  const logo = await brandLogoDataUrl();
  const pageWidth = doc.internal.pageSize.getWidth();
  const logoSize = 34;
  let textX = margin;

  if (logo) {
    try {
      doc.addImage(logo, "PNG", margin, margin - 6, logoSize, logoSize);
      textX = margin + logoSize + 12;
    } catch {
      /* logo is decorative — never block the export */
    }
  }

  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(BRAND.name, textX, margin + 8);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(110);
  doc.text(BRAND.tagline, textX, margin + 21);
  doc.setTextColor(0);

  const ruleY = margin + logoSize + 6;
  doc.setDrawColor(200);
  doc.line(margin, ruleY, pageWidth - margin, ruleY);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text(title, margin, ruleY + 24);

  return ruleY + 38;
}

/** Stamp "<Brand> · site · page N of M" on every page. */
export function drawBrandFooter(doc: jsPDF, margin = 40): void {
  // deno-lint-ignore no-explicit-any
  const total = (doc as unknown as { getNumberOfPages: () => number }).getNumberOfPages();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  for (let i = 1; i <= total; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(130);
    doc.text(`${BRAND.name} · ${BRAND.site}`, margin, pageHeight - 20);
    doc.text(`Page ${i} of ${total}`, pageWidth - margin, pageHeight - 20, { align: "right" });
    doc.setTextColor(0);
  }
}
