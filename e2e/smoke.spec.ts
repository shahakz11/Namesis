import { expect, test } from "@playwright/test";

test.describe("Namesis smoke checks", () => {
  test("GET /api/ready reports ready status", async ({ request }) => {
    const response = await request.get("/api/ready");
    expect(response.status()).toBe(200);

    const payload = (await response.json()) as {
      ok?: unknown;
      status?: unknown;
      store?: { ready?: unknown };
    };
    expect(payload.ok).toBe(true);
    expect(payload.status).toBe("ok");
    expect(payload.store?.ready).toBe(true);
  });

  test("home page renders core UI with zero uncaught page errors", async ({ page }) => {
    const pageErrors: Error[] = [];
    page.on("pageerror", (error) => {
      pageErrors.push(error);
    });

    const response = await page.goto("/", { waitUntil: "domcontentloaded" });
    expect(response?.status()).toBe(200);

    await expect(page).toHaveTitle(/Namesis/i);
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#namesis-boot-shell")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Namesis");
    await expect(page.locator("#inp-room")).toBeVisible();
    await expect(page.locator("#inp-nick")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("POST /api/room opens and closes a room cleanly", async ({ request }) => {
    const roomCode = `E2E${String(Date.now()).slice(-4)}`;
    const hostToken = `e2e-host-token-${Date.now()}`;

    const openResponse = await request.post("/api/room", {
      data: {
        action: "host_open",
        code: roomCode,
        hostToken,
      },
    });
    expect(openResponse.status()).toBe(200);
    const openPayload = (await openResponse.json()) as { ok?: unknown };
    expect(openPayload.ok).toBe(true);

    const closeResponse = await request.post("/api/room", {
      data: {
        action: "host_close",
        code: roomCode,
        hostToken,
      },
    });
    expect(closeResponse.status()).toBe(200);
    const closePayload = (await closeResponse.json()) as { ok?: unknown };
    expect(closePayload.ok).toBe(true);
  });
});
