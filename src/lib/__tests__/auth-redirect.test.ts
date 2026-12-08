import { describe, expect, it } from "vitest";
import { loginPathFor, pickRole, roleHome, safeNext } from "@/lib/auth-redirect";

describe("roleHome", () => {
  it("routes admins, instructors and everyone else", () => {
    expect(roleHome("admin")).toBe("/");
    expect(roleHome("super_admin")).toBe("/");
    expect(roleHome("instructor")).toBe("/instructor");
    expect(roleHome("student")).toBe("/student");
    expect(roleHome("content_admin")).toBe("/student");
    expect(roleHome("org_exec")).toBe("/student");
    expect(roleHome(null)).toBe("/student");
  });
});

describe("pickRole", () => {
  it("defaults to student when there are no rows", () => {
    expect(pickRole([])).toBe("student");
    expect(pickRole(["something_else"])).toBe("student");
  });
  it("returns the highest-privilege role when a user has several", () => {
    expect(pickRole(["student", "instructor"])).toBe("instructor");
    expect(pickRole(["student", "admin", "instructor"])).toBe("admin");
    expect(pickRole(["admin", "super_admin"])).toBe("super_admin");
  });
});

describe("safeNext", () => {
  it("accepts same-origin paths with query strings", () => {
    expect(safeNext("/labs/session/abc")).toBe("/labs/session/abc");
    expect(safeNext("/.lovable/oauth/consent?authorization_id=1")).toBe("/.lovable/oauth/consent?authorization_id=1");
  });
  it("rejects external, protocol-relative and malformed values", () => {
    expect(safeNext(null)).toBeNull();
    expect(safeNext("")).toBeNull();
    expect(safeNext("https://evil.example/")).toBeNull();
    expect(safeNext("//evil.example")).toBeNull();
    expect(safeNext("/\\evil.example")).toBeNull();
    expect(safeNext("javascript:alert(1)")).toBeNull();
    expect(safeNext("/a\nb")).toBeNull();
  });
  it("never targets the auth pages (loop guard)", () => {
    expect(safeNext("/login")).toBeNull();
    expect(safeNext("/login?next=/x")).toBeNull();
    expect(safeNext("/signup")).toBeNull();
  });
});

describe("loginPathFor", () => {
  it("remembers the requested page", () => {
    expect(loginPathFor("/labs/session/1", "?a=b")).toBe("/login?next=%2Flabs%2Fsession%2F1%3Fa%3Db");
  });
  it("keeps a plain /login for the root and for auth pages", () => {
    expect(loginPathFor("/")).toBe("/login");
    expect(loginPathFor("/login")).toBe("/login");
  });
});

import { readAuthLinkError } from "@/lib/auth-redirect";

describe("readAuthLinkError", () => {
  it("returns null for a normal recovery link", () => {
    expect(readAuthLinkError("#access_token=x&type=recovery", "")).toBeNull();
    expect(readAuthLinkError("", "")).toBeNull();
  });
  it("maps an expired link", () => {
    expect(readAuthLinkError("#error=access_denied&error_code=otp_expired", "")).toMatch(/expired/);
  });
  it("falls back to the description from the fragment or query", () => {
    expect(readAuthLinkError("#error_description=Bad+thing+happened", "")).toBe("Bad thing happened");
    expect(readAuthLinkError("", "?error_description=Nope")).toBe("Nope");
  });
});
