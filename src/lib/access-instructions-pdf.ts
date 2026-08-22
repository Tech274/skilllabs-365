import { drawBrandHeader, drawBrandFooter } from "./pdf-brand";
import { BRAND } from "./brand";
import type { AccessSession, AccessTemplate } from "./cloud-access";

/** Credential material is never printed into a downloadable document. */
const SECRET_KEYS = [
  "secret_access_key",
  "session_token",
  "access_token",
  "password",
  "access_key_id",
];

/**
 * Build a branded "session access instructions" PDF the learner can keep:
 * company letterhead, what was granted, how to connect and when it expires.
 */
export async function downloadAccessInstructions(opts: {
  template: AccessTemplate;
  session: AccessSession;
  providerLabel: string;
}): Promise<void> {
  const { template, session, providerLabel } = opts;
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const margin = 40;
  const width = doc.internal.pageSize.getWidth() - margin * 2;
  let y = await drawBrandHeader(doc, "Lab Access Instructions", margin);

  const line = (text: string, size = 10, bold = false) => {
    doc.setFontSize(size);
    doc.setFont("helvetica", bold ? "bold" : "normal");
    for (const chunk of doc.splitTextToSize(text, width) as string[]) {
      if (y > doc.internal.pageSize.getHeight() - margin - 30) { doc.addPage(); y = margin; }
      doc.text(chunk, margin, y);
      y += size + 4;
    }
  };

  line(`${BRAND.name} · Generated ${new Date().toLocaleString()}`);
  y += 8;

  line("Session summary", 12, true);
  line(
    `Access template: ${template.name}\n` +
    `Cloud provider: ${providerLabel}\n` +
    `Region: ${template.region || "provider default"}\n` +
    `Session id: ${session.id}\n` +
    `Status: ${session.status}\n` +
    `Started: ${new Date(session.started_at).toLocaleString()}\n` +
    `Expires: ${new Date(session.expires_at).toLocaleString()}\n` +
    `Re-mints so far: ${session.refresh_count}`,
  );
  y += 6;

  if (template.description) {
    line("About this lab", 12, true);
    line(template.description);
    y += 6;
  }

  line("How to connect", 12, true);
  line(
    "1. Open your session in the Cloud Access page and select \"Connect to console\".\n" +
    "2. Reveal and copy the credentials shown on screen — they are never printed in this document.\n" +
    "3. Work inside the granted scope only; permissions are least-privilege for this session.\n" +
    "4. Finish before the timer reaches zero. Credentials are revoked automatically at expiry.",
  );
  y += 6;

  line("Granted scope", 12, true);
  const scope = (session.scope ?? {}) as Record<string, unknown>;
  const rows = Object.entries(scope)
    .filter(([k, v]) => !SECRET_KEYS.includes(k) && (typeof v === "string" || typeof v === "number"))
    .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`);
  const hidden = Object.keys(scope).filter((k) => SECRET_KEYS.includes(k));
  line(rows.length ? rows.join("\n") : "No non-sensitive scope details recorded.");
  if (hidden.length) line(`Withheld for security: ${hidden.map((k) => k.replace(/_/g, " ")).join(", ")}`);
  y += 6;

  line("Support", 12, true);
  line(`${BRAND.name} · ${BRAND.site} · ${BRAND.supportEmail}`);

  drawBrandFooter(doc, margin);

  const blob = doc.output("blob");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `skilltrack-365-access-instructions-${session.id.slice(0, 8)}.pdf`;
  a.click();
  URL.revokeObjectURL(url);
}
