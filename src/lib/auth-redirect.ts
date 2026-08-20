/**
 * Safe handling of the `?next=` redirect used by the OAuth consent flow.
 * Only same-origin relative paths are ever honoured.
 */
export function safeNextPath(search: string, fallback = "/"): string {
  const raw = new URLSearchParams(search).get("next");
  if (!raw) return fallback;
  // Reject absolute URLs, protocol-relative URLs and anything not rooted at "/".
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;
  return raw;
}

export function currentNextParam(): string {
  return safeNextPath(window.location.search);
}
