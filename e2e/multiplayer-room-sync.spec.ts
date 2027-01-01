import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { markHowToPlaySeen } from "./helpers";

interface RelayCallRecord {
  readonly action: string;
  readonly status: number;
  readonly roomCode: string | null;
}

function attachRelayObserver(page: Page): RelayCallRecord[] {
  const calls: RelayCallRecord[] = [];
  page.on("response", (response) => {
    const req = response.request();
    if (req.method() !== "POST") return;
    let pathname = "";
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      // benign-catch: ignore unparseable response URLs in test observer
      return;
    }
    if (pathname !== "/api/room") return;

    let action = "unknown";
    let roomCode: string | null = null;
    const rawBody = req.postData();
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { action?: unknown; code?: unknown };
        if (typeof parsed.action === "string") {
          action = parsed.action;
        }
        if (typeof parsed.code === "string") {
          roomCode = parsed.code;
        }
      } catch {
        // benign-catch: non-JSON POST body is recorded with action "unknown"
      }
    }

    calls.push({
      action,
      status: response.status(),
      roomCode,
    });
  });
  return calls;
}

function attachPageErrorCollector(page: Page, label: string, errors: string[]): void {
  page.on("pageerror", (error) => {
    errors.push(`[${label}] ${error.message}`);
  });
}

async function readResultCardEntries(page: Page): Promise<string[]> {
  return await page
    .locator("[data-result-player-id]")
    .evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()).sort(),
    );
}

test.describe("HTTP relay multiplayer room synchronization", () => {
  test("Host creates room, Player joins via invite URL, plays synchronized round, and rejoins after disconnect", async ({
    browser,
    baseURL,
  }) => {
    expect(baseURL).toBeTruthy();

    const hostContext: BrowserContext = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const playerContext: BrowserContext = await browser.newContext();
    await Promise.all([markHowToPlaySeen(hostContext), markHowToPlaySeen(playerContext)]);

    const pageErrors: string[] = [];

    try {
      const hostPage = await hostContext.newPage();
      const playerPage = await playerContext.newPage();

      attachPageErrorCollector(hostPage, "host", pageErrors);
      attachPageErrorCollector(playerPage, "player", pageErrors);

      const hostRelayCalls = attachRelayObserver(hostPage);
      const playerRelayCalls = attachRelayObserver(playerPage);

      // Step 1: Load both isolated contexts and verify localStorage + BroadcastChannel isolation.
      await Promise.all([hostPage.goto("/?lang=en"), playerPage.goto("/?lang=en")]);

      await expect(hostPage.locator("#btn-create-room")).toBeVisible();
      await expect(playerPage.locator("#inp-room")).toBeVisible();

      const isolationResult = await Promise.all([
        hostPage.evaluate(async () => {
          window.localStorage.setItem("e2e_isolation_probe", "host_only");
          const channel = new BroadcastChannel("namesis_e2e_isolation_probe");
          channel.postMessage("from_host");
          channel.close();
          return window.localStorage.getItem("e2e_isolation_probe");
        }),
        playerPage.evaluate(async () => {
          let receivedFromOtherContext = false;
          const channel = new BroadcastChannel("namesis_e2e_isolation_probe");
          channel.addEventListener("message", () => {
            receivedFromOtherContext = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 150));
          channel.close();
          return {
            leakedStorage: window.localStorage.getItem("e2e_isolation_probe"),
            receivedFromOtherContext,
          };
        }),
      ]);

      expect(isolationResult[0]).toBe("host_only");
      expect(isolationResult[1].leakedStorage).toBeNull();
      expect(isolationResult[1].receivedFromOtherContext).toBe(false);

      // Step 2: Host creates a room and generates an invite URL via buildInviteUrl.
      const playerNickname = "PlayerDana";

      await hostPage.locator("#btn-create-room").click();
      await expect(hostPage.locator("#lobby-room-code")).toBeVisible();

      const roomCode = ((await hostPage.locator("#lobby-room-code").textContent()) ?? "").trim();
      expect(roomCode).toMatch(/^[A-Z0-9]{4,6}$/);

      // Wait for real POST /api/room host_open with HTTP 200.
      await expect
        .poll(
          () =>
            hostRelayCalls.some(
              (call) =>
                call.action === "host_open" && call.status === 200 && call.roomCode === roomCode,
            ),
          { message: "Expected Host to open room via POST /api/room (host_open -> 200)" },
        )
        .toBe(true);

      // Enable Host-as-player mode so both Host and Player appear in the roster and submit guesses.
      const hostNickname = "HostAvi";
      const hostPlaysToggle = hostPage.locator("#btn-toggle-host-plays");
      await expect(hostPlaysToggle).toBeVisible();
      if ((await hostPlaysToggle.getAttribute("aria-checked")) !== "true") {
        await hostPlaysToggle.click();
      }
      await expect(hostPlaysToggle).toHaveAttribute("aria-checked", "true");

      const hostNickInput = hostPage.locator("#inp-host-nick");
      await expect(hostNickInput).toBeVisible();
      await hostNickInput.fill(hostNickname);
      await hostNickInput.blur();

      // Verify invite link generation via #btn-copy-invite (backed by buildInviteUrl).
      await hostPage.locator("#btn-copy-invite").click();
      const copiedInviteUrl = await hostPage.evaluate(() => navigator.clipboard.readText());
      const parsedInviteUrl = new URL(copiedInviteUrl);
      expect(parsedInviteUrl.origin).toBe(new URL(baseURL ?? "").origin);
      expect(parsedInviteUrl.searchParams.get("room")).toBe(roomCode);

      // Step 3: Player joins via /?room=CODE invite URL and verifies lobby roster sync.
      await playerPage.goto(copiedInviteUrl);
      await expect(playerPage.locator("#inp-room")).toHaveValue(roomCode);
      await playerPage.locator("#inp-nick").fill(playerNickname);
      await playerPage.locator("#btn-join-room").click();

      // Both browsers should enter the lobby and show both participants in #player-list.
      await expect(playerPage.locator("#player-list")).toBeVisible();
      await expect(playerPage.locator("#player-list")).toContainText(hostNickname);
      await expect(playerPage.locator("#player-list")).toContainText(playerNickname);

      await expect(hostPage.locator("#player-list")).toContainText(hostNickname);
      await expect(hostPage.locator("#player-list")).toContainText(playerNickname);

      // Confirm Player also exchanged HTTP 200 POST /api/room traffic over the relay.
      await expect
        .poll(
          () => playerRelayCalls.some((call) => call.status === 200 && call.roomCode === roomCode),
          { message: "Expected Player to communicate via POST /api/room (200)" },
        )
        .toBe(true);

      if (process.env["E2E_SCREENSHOT_DIR"]) {
        const dir = process.env["E2E_SCREENSHOT_DIR"];
        await Promise.all([
          hostPage.screenshot({ path: `${dir}/e2e-lobby-host.png`, fullPage: true }),
          playerPage.screenshot({ path: `${dir}/e2e-lobby-player.png`, fullPage: true }),
        ]);
      }

      // Step 4: Host selects unconstrained mode and starts a synchronized round.
      await hostPage.locator("#btn-mode-none").click();
      await expect(hostPage.locator("#btn-mode-none")).toHaveAttribute("aria-pressed", "true");
      await hostPage.locator("#btn-start-game").click();

      // Both contexts should transition through countdown into the input screen.
      await Promise.all([
        expect(hostPage.locator("#countdown-number")).toBeVisible(),
        expect(playerPage.locator("#countdown-number")).toBeVisible(),
      ]);

      await Promise.all([
        expect(hostPage.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
        expect(playerPage.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
      ]);

      // Submit valid Israeli first names from both isolated contexts.
      const hostGuess = "דניאל";
      const playerGuess = "נועה";

      await hostPage.locator("#inp-guess").fill(hostGuess);
      await hostPage.locator("#btn-submit-guess").click();

      await playerPage.locator("#inp-guess").fill(playerGuess);
      await playerPage.locator("#btn-submit-guess").click();

      // Wait for synchronized results reveal on both Host and Player pages.
      await Promise.all([
        expect(hostPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
        expect(playerPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
      ]);

      // Pause auto-advance on Host if visible so the room stays in results during rejoin verification.
      const pauseAutoAdvanceBtn = hostPage.locator("#btn-results-pause-auto-advance");
      if (await pauseAutoAdvanceBtn.isVisible()) {
        await pauseAutoAdvanceBtn.click();
      }

      // Skip reveal animation if still active so all result cards are immediately visible.
      for (const page of [hostPage, playerPage]) {
        const skipRevealBtn = page.locator("#btn-skip-reveal");
        if (await skipRevealBtn.isVisible()) {
          await skipRevealBtn.click();
        }
      }

      await Promise.all([
        expect(hostPage.locator("[data-result-player-id]")).toHaveCount(2),
        expect(playerPage.locator("[data-result-player-id]")).toHaveCount(2),
      ]);

      const [hostResultsText, playerResultsText] = await Promise.all([
        readResultCardEntries(hostPage),
        readResultCardEntries(playerPage),
      ]);

      const combinedHostResults = hostResultsText.join(" | ");
      const combinedPlayerResults = playerResultsText.join(" | ");
      for (const expectedText of [hostNickname, playerNickname, hostGuess, playerGuess]) {
        expect(combinedHostResults).toContain(expectedText);
        expect(combinedPlayerResults).toContain(expectedText);
      }

      if (process.env["E2E_SCREENSHOT_DIR"]) {
        const dir = process.env["E2E_SCREENSHOT_DIR"];
        await Promise.all([
          hostPage.screenshot({ path: `${dir}/e2e-results-host.png`, fullPage: true }),
          playerPage.screenshot({ path: `${dir}/e2e-results-player.png`, fullPage: true }),
        ]);
      }

      // Step 5: Player disconnects (closes tab) and rejoins via /?room=CODE using saved session.
      const savedPlayerSession = await playerPage.evaluate(() =>
        window.localStorage.getItem("namesis_player_session_v1"),
      );
      expect(savedPlayerSession).toBeTruthy();

      await playerPage.close();

      const rejoinedPlayerPage = await playerContext.newPage();
      attachPageErrorCollector(rejoinedPlayerPage, "player-rejoin", pageErrors);
      const rejoinRelayCalls = attachRelayObserver(rejoinedPlayerPage);

      await rejoinedPlayerPage.goto(copiedInviteUrl);

      // Player should auto-rejoin and recover the current results screen without duplicating seats.
      await expect(rejoinedPlayerPage.locator("#leaderboard-card")).toBeVisible({
        timeout: 20_000,
      });
      await expect(rejoinedPlayerPage.locator("[data-result-player-id]")).toHaveCount(2);

      const rejoinedResultsText = (await readResultCardEntries(rejoinedPlayerPage)).join(" | ");
      for (const expectedText of [hostNickname, playerNickname, hostGuess, playerGuess]) {
        expect(rejoinedResultsText).toContain(expectedText);
      }

      await expect
        .poll(
          () => rejoinRelayCalls.some((call) => call.status === 200 && call.roomCode === roomCode),
          { message: "Expected rejoined Player to sync via POST /api/room (200)" },
        )
        .toBe(true);

      // Verify zero rate-limit (429) responses and bounded host_open calls.
      const allRelayCalls = [...hostRelayCalls, ...playerRelayCalls, ...rejoinRelayCalls];
      expect(allRelayCalls.filter((call) => call.status === 429)).toHaveLength(0);
      expect(
        allRelayCalls.filter((call) => call.action === "host_open").length,
      ).toBeLessThanOrEqual(2);
      expect(allRelayCalls.some((call) => call.action === "host_poll" && call.status === 200)).toBe(
        true,
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await playerContext.close();
      await hostContext.close();
    }
  });
});
