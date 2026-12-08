/**
 * Shared sign-in redirect helpers (login, signup and the route guards).
 *
 * `app_role` in the database also contains content_admin, org_exec and
 * org_manager, which have no dedicated dashboard in this app. They land on the
 * learner dashboard rather than bouncing between guards.
 */

export type AppRole =
  | "admin"
  | "instructor"
  | "student"
  | "super_admin"
  | "content_admin"
  | "org_exec"
  | "org_manager";

/** Highest privilege first. Used when a user has more than one user_roles row. */
const ROLE_PRIORITY: AppRole[] = [
  "super_admin",
  "admin",
  "content_admin",
  "instructor",
  "org_exec",
  "org_manager",
  "student",
];

/** Pick one role from a user's user_roles rows. Unknown values are ignored. */
export function pickRole(values: ReadonlyArray<string | null | undefined>): AppRole {
  const found = new Set(values);
  return ROLE_PRIORITY.find((r) => found.has(r)) ?? "student";
}

/** Default landing page for a role. */
export function roleHome(role: AppRole | null | undefined): string {
  if (role === "admin" || role === "super_admin") return "/";
  if (role === "instructor") return "/instructor";
  return "/student";
}

/**
 * Validate a `next` value taken from the URL. Only same-origin absolute paths
 * are allowed, and never the auth pages themselves (avoids open redirects and
 * login <-> login loops).
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value.startsWith("/")) return null;
  if (value.startsWith("//") || value.includes("\\")) return null;
  if ([...value].some((ch) => ch.charCodeAt(0) < 0x20)) return null;
  const path = value.split(/[?#]/)[0];
  if (path === "/login" || path === "/signup") return null;
  return value;
}

/** Login URL that remembers where the user was heading. */
export function loginPathFor(pathname: string, search = ""): string {
  const target = `${pathname}${search}`;
  if (pathname === "/" || !safeNext(target)) return "/login";
  return `/login?next=${encodeURIComponent(target)}`;
}

export const RESET_PASSWORD_PATH = "/reset-password";
export const MIN_PASSWORD_LENGTH = 6;

/**
 * Supabase reports a bad or expired email link as `error_description` in the
 * URL fragment (or the query string). Returns a user-facing sentence, or null.
 */
export function readAuthLinkError(hash: string, search: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const query = new URLSearchParams(search);
  const code = params.get("error_code") ?? query.get("error_code");
  const description = params.get("error_description") ?? query.get("error_description");
  if (!code && !description) return null;
  if (code === "otp_expired") return "This reset link has expired or was already used.";
  return description ? description.replace(/\+/g, " ") : "This reset link is invalid.";
}
