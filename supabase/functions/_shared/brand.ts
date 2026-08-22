/**
 * Company branding for anything the platform sends outward
 * (emails, notifications, generated documents).
 */
export const BRAND = {
  name: "Skilltrack-365",
  tagline: "Cloud Labs & Certification Training",
  site: "https://skillhub365.co.in",
  supportEmail: "support@skillhub365.co.in",
  fromAddress: "Skilltrack-365 <no-reply@skillhub365.co.in>",
  logoUrl:
    "https://skillhub365.co.in/__l5e/assets-v1/2406f50e-9540-4ba5-821e-3da75276bd7f/skilltrack-365-logo.png",
  accent: "#18c8dd",
  ink: "#0e1116",
} as const;

export interface BrandedEmailSection {
  label: string;
  value: string;
}

/**
 * Render the standard branded email shell: logo + company name header,
 * message body, optional detail rows and CTA, branded footer.
 */
export function renderBrandedEmail(opts: {
  title: string;
  intro: string;
  rows?: BrandedEmailSection[];
  cta?: { label: string; url: string } | null;
  footerNote?: string | null;
}): string {
  const rows = (opts.rows ?? [])
    .map(
      (r) => `<tr>
        <td style="padding:6px 0;color:#64748b;font-size:13px;width:190px;">${escapeHtml(r.label)}</td>
        <td style="padding:6px 0;color:#0e1116;font-size:13px;font-weight:600;">${escapeHtml(r.value)}</td>
      </tr>`,
    )
    .join("");

  const cta = opts.cta
    ? `<p style="margin:26px 0 0;">
         <a href="${escapeAttr(opts.cta.url)}"
            style="background:${BRAND.accent};color:#04202a;text-decoration:none;font-weight:700;
                   padding:11px 20px;border-radius:8px;display:inline-block;font-size:14px;">
           ${escapeHtml(opts.cta.label)}
         </a>
       </p>`
    : "";

  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
        <tr>
          <td style="background:${BRAND.ink};padding:18px 24px;">
            <table role="presentation" cellpadding="0" cellspacing="0"><tr>
              <td style="padding-right:12px;">
                <img src="${BRAND.logoUrl}" width="36" height="36" alt="${BRAND.name} logo"
                     style="display:block;border:0;" />
              </td>
              <td>
                <div style="color:#ffffff;font-size:16px;font-weight:700;">${BRAND.name}</div>
                <div style="color:#94a3b8;font-size:11px;">${BRAND.tagline}</div>
              </td>
            </tr></table>
          </td>
        </tr>
        <tr><td style="padding:26px 24px 28px;">
          <h1 style="margin:0 0 10px;font-size:19px;color:#0e1116;">${escapeHtml(opts.title)}</h1>
          <p style="margin:0;color:#334155;font-size:14px;line-height:22px;">${escapeHtml(opts.intro)}</p>
          ${rows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:18px;width:100%;">${rows}</table>` : ""}
          ${cta}
          ${opts.footerNote ? `<p style="margin:22px 0 0;color:#64748b;font-size:12px;line-height:19px;">${escapeHtml(opts.footerNote)}</p>` : ""}
        </td></tr>
        <tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 24px;color:#64748b;font-size:11px;line-height:18px;">
          Sent by ${BRAND.name} — ${BRAND.tagline}.<br />
          <a href="${BRAND.site}" style="color:#0891b2;text-decoration:none;">${BRAND.site}</a>
          · <a href="mailto:${BRAND.supportEmail}" style="color:#0891b2;text-decoration:none;">${BRAND.supportEmail}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

/** Plain-text fallback with the same branding. */
export function renderBrandedText(opts: {
  title: string;
  intro: string;
  rows?: BrandedEmailSection[];
  cta?: { label: string; url: string } | null;
  footerNote?: string | null;
}): string {
  const lines = [
    `${BRAND.name} — ${BRAND.tagline}`,
    "",
    opts.title,
    "",
    opts.intro,
  ];
  for (const r of opts.rows ?? []) lines.push(`${r.label}: ${r.value}`);
  if (opts.cta) lines.push("", `${opts.cta.label}: ${opts.cta.url}`);
  if (opts.footerNote) lines.push("", opts.footerNote);
  lines.push("", `${BRAND.name} · ${BRAND.site} · ${BRAND.supportEmail}`);
  return lines.join("\n");
}

/** Subject line prefixed with the company name for inbox recognition. */
export function brandedSubject(subject: string): string {
  return `${BRAND.name} · ${subject}`;
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function escapeAttr(s: string): string {
  return escapeHtml(s);
}
