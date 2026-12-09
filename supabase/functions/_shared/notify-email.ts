/**
 * Branded transactional email delivery for credential grant / revocation.
 *
 * Delivery uses Resend when RESEND_API_KEY is configured. When it is not,
 * the message is still rendered and recorded as "skipped" so the audit trail
 * shows exactly what would have been sent — no silent failures.
 */
import { BRAND, brandedSubject, renderBrandedEmail, renderBrandedText, type BrandedEmailSection } from "./brand.ts";

export type EmailOutcome = "sent" | "failed" | "skipped";

export interface BrandedEmailInput {
  to: string;
  subject: string;
  title: string;
  intro: string;
  rows?: BrandedEmailSection[];
  cta?: { label: string; url: string } | null;
  footerNote?: string | null;
}

export interface EmailResult {
  outcome: EmailOutcome;
  detail?: string;
}

export async function sendBrandedEmail(input: BrandedEmailInput): Promise<EmailResult> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const subject = brandedSubject(input.subject);
  const html = renderBrandedEmail(input);
  const text = renderBrandedText(input);

  if (!input.to) return { outcome: "skipped", detail: "no recipient address" };
  if (!apiKey) {
    console.log(`[email:skipped] "${subject}" -> ${input.to} (RESEND_API_KEY not configured)`);
    return { outcome: "skipped", detail: "email sending is not configured" };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: BRAND.fromAddress,
        to: [input.to],
        subject,
        html,
        text,
        reply_to: BRAND.supportEmail,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[email:failed ${res.status}] ${body}`);
      return { outcome: "failed", detail: `[${res.status}] ${body}`.slice(0, 500) };
    }
    return { outcome: "sent" };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("[email:failed]", detail);
    return { outcome: "failed", detail };
  }
}

/** Look up the recipient address for a platform user. */
// deno-lint-ignore no-explicit-any
export async function recipientForUser(admin: any, userId: string): Promise<string | null> {
  try {
    const { data } = await admin.from("profiles").select("email").eq("user_id", userId).maybeSingle();
    if (data?.email) return data.email as string;
    const { data: authUser } = await admin.auth.admin.getUserById(userId);
    return authUser?.user?.email ?? null;
  } catch {
    return null;
  }
}

function fmt(ts?: string | null): string {
  if (!ts) return "—";
  try { return new Date(ts).toUTCString(); } catch { return ts; }
}

/** Credential grant notification. */
export async function sendAccessGrantedEmail(
  // deno-lint-ignore no-explicit-any
  admin: any,
  opts: {
    userId: string;
    templateName: string;
    provider: string;
    region?: string | null;
    expiresAt: string;
    sessionUrl?: string | null;
    remint?: boolean;
  },
): Promise<EmailResult> {
  const to = await recipientForUser(admin, opts.userId);
  if (!to) return { outcome: "skipped", detail: "no recipient address" };
  const action = opts.remint ? "refreshed" : "issued";
  return sendBrandedEmail({
    to,
    subject: `Cloud access ${action}: ${opts.templateName}`,
    title: `Your ${opts.provider.toUpperCase()} lab access is ${action}`,
    intro:
      `${BRAND.name} has ${action} temporary, least-privilege credentials for "${opts.templateName}". ` +
      `They are time-boxed and revoked automatically when the session timer ends.`,
    rows: [
      { label: "Cloud provider", value: opts.provider.toUpperCase() },
      { label: "Access template", value: opts.templateName },
      { label: "Region", value: opts.region || "provider default" },
      { label: "Valid until (UTC)", value: fmt(opts.expiresAt) },
    ],
    cta: opts.sessionUrl ? { label: "Open your session", url: opts.sessionUrl } : { label: `Open ${BRAND.name}`, url: `${BRAND.site}/cloud-access` },
    footerNote:
      "Never share these credentials. If you did not request this access, contact your administrator immediately.",
  });
}

/** Credential revocation notification. */
export async function sendAccessRevokedEmail(
  // deno-lint-ignore no-explicit-any
  admin: any,
  opts: {
    userId: string;
    templateName: string;
    provider: string;
    reason: string;
    endedAt?: string | null;
  },
): Promise<EmailResult> {
  const to = await recipientForUser(admin, opts.userId);
  if (!to) return { outcome: "skipped", detail: "no recipient address" };
  const readable: Record<string, string> = {
    timer_expired: "the session timer expired",
    sweeper: "the session timer expired",
    user_ended: "you ended the session",
    admin_revoked: "an administrator revoked the session",
    vm_stopped: "the lab machine was stopped",
    webhook: "a lifecycle event ended the session",
  };
  return sendBrandedEmail({
    to,
    subject: `Cloud access revoked: ${opts.templateName}`,
    title: `Your ${opts.provider.toUpperCase()} lab credentials were revoked`,
    intro:
      `${BRAND.name} withdrew the temporary credentials for "${opts.templateName}" because ` +
      `${readable[opts.reason] ?? opts.reason}. Any console links or CLI keys from this session no longer work.`,
    rows: [
      { label: "Cloud provider", value: opts.provider.toUpperCase() },
      { label: "Access template", value: opts.templateName },
      { label: "Reason", value: readable[opts.reason] ?? opts.reason },
      { label: "Revoked at (UTC)", value: fmt(opts.endedAt ?? new Date().toISOString()) },
    ],
    cta: { label: "Start a new session", url: `${BRAND.site}/cloud-access` },
    footerNote: "You can request a fresh session at any time if you are still entitled to this lab.",
  });
}
