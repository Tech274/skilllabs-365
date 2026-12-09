import { test, expect } from "../playwright-fixture";

const BASE = "http://localhost:8080";

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;
const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;

test.describe("student lab assignment gating", () => {
  test.skip(!SESSION_JSON || !STORAGE_KEY, "No preview auth session available");

  test.beforeEach(async ({ page }) => {
    await page.goto(BASE);
    await page.evaluate(
      ([key, value]) => window.localStorage.setItem(key as string, value as string),
      [STORAGE_KEY!, SESSION_JSON!],
    );
  });

  test("an unassigned student sees zero labs in Available Labs", async ({ page }) => {
    await page.goto(`${BASE}/student`, { waitUntil: "domcontentloaded" });

    const section = page.locator("#available-labs");
    await expect(section).toBeVisible();

    const launchButtons = section.getByRole("button", { name: /launch/i });
    const count = await launchButtons.count();

    if (count === 0) {
      // Empty state must make the permission model explicit.
      await expect(section).toContainText(/assigned/i);
    } else {
      // If labs are visible, every one of them must be an active assignment for this user.
      const assignedCount = await page.evaluate(
        async ([url, key, storageKey]) => {
          const session = JSON.parse(window.localStorage.getItem(storageKey as string) || "{}");
          const res = await fetch(
            `${url}/rest/v1/student_lab_assignments?select=lab_template_id&revoked_at=is.null`,
            { headers: { apikey: key as string, Authorization: `Bearer ${session.access_token}` } },
          );
          const rows = await res.json();
          return Array.isArray(rows) ? rows.length : 0;
        },
        [SUPABASE_URL!, SUPABASE_KEY!, STORAGE_KEY!],
      );
      expect(count).toBeLessThanOrEqual(assignedCount);
    }
  });

  test("launching an unassigned lab by ID returns 403", async ({ page }) => {
    test.skip(!SUPABASE_URL || !SUPABASE_KEY, "Backend env vars unavailable");
    await page.goto(BASE, { waitUntil: "domcontentloaded" });

    // Admins/instructors bypass assignment gating by design.
    const roles = await page.evaluate(
      async ([url, key, storageKey]) => {
        const session = JSON.parse(window.localStorage.getItem(storageKey as string) || "{}");
        const res = await fetch(`${url}/rest/v1/user_roles?select=role`, {
          headers: { apikey: key as string, Authorization: `Bearer ${session.access_token}` },
        });
        const rows = await res.json().catch(() => []);
        return Array.isArray(rows) ? rows.map((r: { role: string }) => r.role) : [];
      },
      [SUPABASE_URL!, SUPABASE_KEY!, STORAGE_KEY!],
    );
    test.skip(
      roles.some(r => ["admin", "super_admin", "content_admin", "instructor"].includes(r)),
      "Signed-in user is privileged; assignment gating does not apply",
    );


    const result = await page.evaluate(
      async ([url, key, storageKey]) => {
        const session = JSON.parse(window.localStorage.getItem(storageKey as string) || "{}");
        const headers = {
          apikey: key as string,
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        };

        // Find a published lab that is NOT assigned to this user.
        const assignedRes = await fetch(
          `${url}/rest/v1/student_lab_assignments?select=lab_template_id&revoked_at=is.null`,
          { headers },
        );
        const assigned: { lab_template_id: string }[] = await assignedRes.json().catch(() => []);
        const assignedIds = new Set((assigned || []).map(a => a.lab_template_id));

        // A guessed / copied lab ID the student has no assignment for.
        const guessedId = "00000000-0000-4000-8000-000000000000";
        const labId = assignedIds.has(guessedId) ? crypto.randomUUID() : guessedId;

        const res = await fetch(`${url}/functions/v1/provision-lab`, {
          method: "POST",
          headers,
          body: JSON.stringify({ lab_template_id: labId }),
        });
        return { status: res.status, body: await res.text() };
      },
      [SUPABASE_URL!, SUPABASE_KEY!, STORAGE_KEY!],
    );

    expect(result.status).toBe(403);
    expect(result.body).toContain("not assigned to you");
  });
});
