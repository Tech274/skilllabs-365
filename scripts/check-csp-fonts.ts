/**
 * Guard: the Content-Security-Policy must keep allowing the webfont sources the
 * app loads (Google Fonts), otherwise typography silently falls back to the
 * browser default after a security-header change.
 *
 * Checks both the generated policy (scripts/security-headers.ts) and the
 * committed `public/_headers` file, and verifies index.css declares a local
 * fallback stack so a blocked webfont can never leave text unstyled.
 *
 * Run via `npm run headers:check` and as part of `prebuild` / CI.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { contentSecurityPolicy } from "./security-headers";

export interface CspFontIssue {
  where: string;
  message: string;
}

const REQUIRED = [
  { directive: "style-src", origin: "https://fonts.googleapis.com" },
  { directive: "font-src", origin: "https://fonts.gstatic.com" },
  { directive: "connect-src", origin: "https://fonts.gstatic.com" },
];

/** Extract one directive's source list from a CSP string. */
export function directiveSources(policy: string, directive: string): string[] {
  const found = policy
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === directive || part.startsWith(`${directive} `));
  if (!found) return [];
  return found.split(/\s+/).slice(1);
}

/** Returns every missing font source for a given CSP string. */
export function checkPolicyFonts(policy: string, where: string): CspFontIssue[] {
  return REQUIRED.filter(({ directive, origin }) => {
    const sources = directiveSources(policy, directive);
    return !sources.includes(origin) && !sources.includes("*") && !sources.includes("https:");
  }).map(({ directive, origin }) => ({
    where,
    message: `${directive} does not allow ${origin} — webfonts will be blocked.`,
  }));
}

/** Verifies the CSS declares a system fallback after the webfont family. */
export function checkFontFallback(css: string): CspFontIssue[] {
  const stacks = [...css.matchAll(/font-family:\s*([^;]+);/gi)].map((m) => m[1]);
  const webfontStacks = stacks.filter((s) => /Inter|JetBrains/i.test(s));
  if (webfontStacks.length === 0) return [];
  const missing = webfontStacks.filter((s) => !/(sans-serif|monospace|serif|system-ui)/i.test(s));
  return missing.map((s) => ({
    where: "src/index.css",
    message: `font-family "${s.trim()}" has no local fallback (add system-ui / sans-serif / monospace).`,
  }));
}

export function collectIssues(root = process.cwd()): CspFontIssue[] {
  const issues: CspFontIssue[] = [
    ...checkPolicyFonts(contentSecurityPolicy(), "generated production CSP"),
    ...checkPolicyFonts(contentSecurityPolicy({ dev: true }), "generated dev CSP"),
  ];

  const headersPath = resolve(root, "public/_headers");
  if (existsSync(headersPath)) {
    const line = readFileSync(headersPath, "utf8")
      .split("\n")
      .find((l) => l.trim().startsWith("Content-Security-Policy:"));
    if (!line) {
      issues.push({ where: "public/_headers", message: "no Content-Security-Policy line found." });
    } else {
      issues.push(...checkPolicyFonts(line.split("Content-Security-Policy:")[1], "public/_headers"));
    }
  }

  const cssPath = resolve(root, "src/index.css");
  if (existsSync(cssPath)) issues.push(...checkFontFallback(readFileSync(cssPath, "utf8")));

  return issues;
}

// Only run the CLI when executed directly (the checks are unit-tested too).
if (process.argv[1] && process.argv[1].includes("check-csp-fonts")) {
  const issues = collectIssues();
  if (issues.length) {
    for (const i of issues) console.error(`[csp-fonts] ${i.where}: ${i.message}`);
    console.error(`[csp-fonts] ${issues.length} issue(s) — fix scripts/security-headers.ts and re-run headers:generate.`);
    process.exit(1);
  }
  console.log("[csp-fonts] CSP allows all required font sources and CSS declares local fallbacks.");
}
