import { expect, test } from "@playwright/test";

test.describe("Namesis production smoke", () => {
  test("GET /api/ready reports a ready server and store", async ({ request }) => {
    const response = await request.get("/api/ready");
    expect(response.status()).toBe(200);

    const payload: unknown = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      status: "ok",
      store: {
        ready: true,
      },
    });
  });

  test("landing page renders cleanly with zero uncaught page errors", async ({ page }) => {
    const pageErrors: Error[] = [];
    page.on("pageerror", (error) => {
      pageErrors.push(error);
    });

    const response = await page.goto("/", { waitUntil: "domcontentloaded" });
    expect(response).not.toBeNull();
    expect(response?.status()).toBe(200);

    await expect(page).toHaveTitle(/Namesis/);
    await expect(page.locator("body")).toBeVisible();
    await expect(page.getByRole("heading").first()).toBeVisible();
    await expect(page.getByRole("button").first()).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("POST /api/room responds cleanly to host_open", async ({ request }) => {
    const response = await request.post("/api/room", {
      data: {
        action: "host_open",
        code: "E2E01",
        hostToken: "e2e-smoke-host-token",
      },
    });
    expect(response.status()).toBe(200);

    const payload: unknown = await response.json();
    expect(payload).toEqual({ ok: true });
  });
});
