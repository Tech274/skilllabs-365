import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contentSecurityPolicy } from "../../../scripts/security-headers";
import {
  checkPolicyFonts,
  checkFontFallback,
  directiveSources,
  collectIssues,
} from "../../../scripts/check-csp-fonts";

describe("CSP font sources", () => {
  it("keeps Google Fonts allowed in the production and dev policies", () => {
    expect(checkPolicyFonts(contentSecurityPolicy(), "prod")).toEqual([]);
    expect(checkPolicyFonts(contentSecurityPolicy({ dev: true }), "dev")).toEqual([]);
  });

  it("flags a policy that drops the font origins", () => {
    const broken = "default-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'";
    const issues = checkPolicyFonts(broken, "broken");
    expect(issues).toHaveLength(3);
    expect(issues[0].message).toContain("fonts.googleapis.com");
  });

  it("reads directive sources", () => {
    expect(directiveSources("font-src 'self' https://fonts.gstatic.com", "font-src"))
      .toEqual(["'self'", "https://fonts.gstatic.com"]);
    expect(directiveSources("font-src 'self'", "img-src")).toEqual([]);
  });

  it("requires a local fallback after the webfont family", () => {
    expect(checkFontFallback("body{font-family: Inter, system-ui, sans-serif;}")).toEqual([]);
    expect(checkFontFallback("body{font-family: Inter;}")).toHaveLength(1);
  });

  it("the committed _headers file still allows fonts", () => {
    const headers = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");
    const line = headers.split("\n").find((l) => l.trim().startsWith("Content-Security-Policy:"));
    expect(line).toBeTruthy();
    expect(checkPolicyFonts(line!, "_headers")).toEqual([]);
  });

  it("the repository currently has no CSP font regressions", () => {
    expect(collectIssues()).toEqual([]);
  });
});
