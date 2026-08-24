import { describe, expect, it } from "vitest";
import {
  buildUsername, expiryFromNow, formatCountdown, generatePassword, isExpired, msRemaining,
} from "@/lib/workspace-credentials";

describe("workspace credentials", () => {
  it("builds a stable learner username", () => {
    expect(buildUsername("Mahesh.K@skillhub365.co.in", "vs-code-web")).toBe("maheshk.vscodeweb");
  });

  it("generates passwords of the requested length", () => {
    expect(generatePassword(20)).toHaveLength(20);
    expect(generatePassword()).not.toBe(generatePassword());
  });

  it("computes expiry and remaining time", () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const expires = expiryFromNow(30, now);
    expect(msRemaining(expires, now)).toBe(30 * 60_000);
    expect(isExpired(expires, now)).toBe(false);
    expect(isExpired(expires, now + 31 * 60_000)).toBe(true);
    expect(msRemaining(expires, now + 60 * 60_000)).toBe(0);
  });

  it("formats the countdown", () => {
    expect(formatCountdown(65_000)).toBe("01:05");
    expect(formatCountdown(3_725_000)).toBe("1:02:05");
    expect(formatCountdown(-5)).toBe("00:00");
  });
});
