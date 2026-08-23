// Shared GCP learner-identity rules.
//
// A GCP template can hand out access two ways: by impersonating a lab service
// account (no learner identity needed) or by granting the learner's own Google
// principal an IAM role (learner identity required). Both the credential minting
// path and the readiness endpoint must agree on which mode is in play.

export const GCP_PRINCIPAL_EMAIL_MESSAGE =
  "This user is missing gcp_principal_email on their profile. An admin must set it before granting GCP IAM role access.";

/** True when the template (or its account defaults) grants the learner an IAM role directly. */
export function gcpGrantsUserRole(
  templateConfig: Record<string, unknown> | null | undefined,
  accountConfig: Record<string, unknown> | null | undefined,
): boolean {
  const pick = (k: string) => String((templateConfig ?? {})[k] ?? (accountConfig ?? {})[k] ?? "").trim();
  return pick("user_role").length > 0;
}
