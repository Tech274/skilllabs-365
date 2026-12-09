import { test, expect } from "../playwright-fixture";

const BASE = "http://localhost:8080";

const SESSION_JSON = process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON;
const STORAGE_KEY = process.env.LOVABLE_BROWSER_SUPABASE_STORAGE_KEY;

const TEMPLATE_ID = "11111111-2222-3333-4444-555555555555";

const BLOCKED_READINESS = {
  ready: false,
  provider: "gcp",
  template_id: TEMPLATE_ID,
  template_name: "GCP Data Lab",
  provider_account_linked: true,
  blockers: [{
    field: "gcp_access_method",
    message: "No lab service account or learner IAM role is configured for this GCP template.",
  }],
  warnings: [],
};

const READY_READINESS = { ...BLOCKED_READINESS, ready: true, blockers: [] };

/**
 * The learner opens a GCP template that is not bound yet, the request is saved
 * as pending, and as soon as `gcp_access_method` becomes valid the page must
 * resume that same request automatically — no extra click.
 */
test.describe("GCP readiness auto-resume", () => {
  test.skip(!SESSION_JSON || !STORAGE_KEY, "No preview auth session available");

  test("resumes the pending credential request when gcp_access_method becomes valid", async ({ page }) => {
    let ready = false;
    let createCalls = 0;

    // Stub the edge functions so the test does not depend on live GCP bindings.
    await page.route("**/functions/v1/template-readiness", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(ready ? READY_READINESS : BLOCKED_READINESS),
      });
    });

    await page.route("**/functions/v1/cloud-access-session", async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      if (body.action === "readiness") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(ready ? READY_READINESS : BLOCKED_READINESS),
        });
        return;
      }
      if (body.action === "create") {
        createCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            session: {
              id: "session-1",
              template_id: TEMPLATE_ID,
              status: "active",
              provider: "gcp",
              started_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              federated_url: "https://console.cloud.google.com/",
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
    });

    await page.goto(BASE);
    await page.evaluate(
      ([key, value]) => window.localStorage.setItem(key as string, value as string),
      [STORAGE_KEY!, SESSION_JSON!],
    );

    await page.goto(`${BASE}/cloud-access/${TEMPLATE_ID}`, { waitUntil: "domcontentloaded" });

    // 1. Blocked state: the GCP access method blocker is shown and no session minted.
    await expect(page.getByText(/gcp_access_method|service account|IAM role/i).first()).toBeVisible({ timeout: 15_000 });
    expect(createCalls).toBe(0);

    // 2. The pending request is persisted so it can be resumed later.
    const pendingStored = await page.evaluate((id) =>
      Object.keys(window.localStorage).some(
        (k) => k.includes("pending") && (window.localStorage.getItem(k) || "").includes(id as string),
      ), TEMPLATE_ID);
    expect(pendingStored).toBe(true);

    // 3. Admin fixes the binding -> readiness flips to ready.
    ready = true;

    // The page re-checks on its own (20s poll / push). Nudge with a focus event
    // to keep the test fast, then assert the request resumed without a click.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => createCalls, { timeout: 45_000, intervals: [1000] }).toBeGreaterThan(0);

    // 4. The learner ends up with live credentials, not another blocked panel.
    await expect(page.getByText(/active|credentials|open console/i).first()).toBeVisible({ timeout: 15_000 });
  });
});
