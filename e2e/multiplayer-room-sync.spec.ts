import { PLAYER_SESSION_STORAGE_KEY } from "../src/network/storageKeys";
import { createMonitoredContext, expect, test } from "./helpers";
import {
  assertRelayGuardrails,
  attachRelayObserver,
  expectSseStreamOpen,
  pauseAutoAdvanceIfVisible,
  readResultCardEntries,
  skipRevealIfVisible,
} from "./multiplayer-relay-helpers";

test.describe("HTTP relay multiplayer room synchronization", () => {
  test("Host creates room, Player joins via invite URL, plays synchronized round, and rejoins after disconnect", async ({
    browser,
    baseURL,
  }) => {
    expect(baseURL).toBeTruthy();

    const { context: hostContext, telemetry: hostTelemetry } = await createMonitoredContext(
      browser,
      {
        permissions: ["clipboard-read", "clipboard-write"],
      },
      "host",
    );
    const { context: playerContext, telemetry: playerTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "player",
    );

    try {
      const hostPage = await hostContext.newPage();
      const playerPage = await playerContext.newPage();

      const hostRelay = attachRelayObserver(hostPage);
      const playerRelay = attachRelayObserver(playerPage);

      // Step 1: Load both isolated contexts and verify localStorage + BroadcastChannel isolation
      // without wall-clock sleeps (using a deterministic same-context sentinel message).
      await Promise.all([hostPage.goto("/?lang=en"), playerPage.goto("/?lang=en")]);

      await expect(hostPage.locator("#btn-create-room")).toBeVisible();
      await expect(playerPage.locator("#inp-room")).toBeVisible();

      const hostIsolationValue = await hostPage.evaluate(() => {
        window.localStorage.setItem("e2e_isolation_probe", "host_only");
        const channel = new BroadcastChannel("namesis_e2e_isolation_probe");
        channel.postMessage("from_host");
        channel.close();
        return window.localStorage.getItem("e2e_isolation_probe");
      });

      const playerIsolationResult = await playerPage.evaluate(async () => {
        let receivedFromOtherContext = false;
        const receiver = new BroadcastChannel("namesis_e2e_isolation_probe");
        const sender = new BroadcastChannel("namesis_e2e_isolation_probe");
        await new Promise<void>((resolve) => {
          receiver.addEventListener("message", (event) => {
            if (event.data === "from_host") {
              receivedFromOtherContext = true;
            }
            if (event.data === "self_sentinel") {
              resolve();
            }
          });
          sender.postMessage("self_sentinel");
        });
        sender.close();
        receiver.close();
        return {
          leakedStorage: window.localStorage.getItem("e2e_isolation_probe"),
          receivedFromOtherContext,
        };
      });

      expect(hostIsolationValue).toBe("host_only");
      expect(playerIsolationResult.leakedStorage).toBeNull();
      expect(playerIsolationResult.receivedFromOtherContext).toBe(false);

      // Step 2: Host creates a room and generates an invite URL via buildInviteUrl.
      const playerNickname = "PlayerDana";

      await hostPage.locator("#btn-create-room").click();
      await expect(hostPage.locator("#lobby-room-code")).toBeVisible();

      const roomCode = ((await hostPage.locator("#lobby-room-code").textContent()) ?? "").trim();
      expect(roomCode).toMatch(/^[A-Z0-9]{4,6}$/);

      // Wait for real POST /api/room host_open with HTTP 200 and host SSE stream open.
      await expect
        .poll(
          () =>
            hostRelay.calls.some(
              (call) =>
                call.action === "host_open" && call.status === 200 && call.roomCode === roomCode,
            ),
          { message: "Expected Host to open room via POST /api/room (host_open -> 200)" },
        )
        .toBe(true);
      await expectSseStreamOpen(hostRelay, roomCode, "host", "Host");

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

      // Step 3: Player joins via /?room=CODE invite URL and verifies lobby roster sync + SSE stream.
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

      // Confirm Player exchanged HTTP 200 POST /api/room traffic and opened HTTP 200 SSE stream.
      await expect
        .poll(
          () => playerRelay.calls.some((call) => call.status === 200 && call.roomCode === roomCode),
          { message: "Expected Player to communicate via POST /api/room (200)" },
        )
        .toBe(true);
      await expectSseStreamOpen(playerRelay, roomCode, "client", "Player");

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

      await pauseAutoAdvanceIfVisible(hostPage);
      await skipRevealIfVisible([hostPage, playerPage]);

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
      const savedPlayerSession = await playerPage.evaluate(
        (storageKey: string) => window.localStorage.getItem(storageKey),
        PLAYER_SESSION_STORAGE_KEY,
      );
      expect(savedPlayerSession).toBeTruthy();

      await playerPage.close();

      const rejoinedPlayerPage = await playerContext.newPage();
      const rejoinRelay = attachRelayObserver(rejoinedPlayerPage);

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
          () => rejoinRelay.calls.some((call) => call.status === 200 && call.roomCode === roomCode),
          { message: "Expected rejoined Player to sync via POST /api/room (200)" },
        )
        .toBe(true);
      await expectSseStreamOpen(rejoinRelay, roomCode, "client", "Rejoined Player");

      // Verify zero rate-limit (429) responses and bounded host_open calls.
      assertRelayGuardrails([hostRelay, playerRelay, rejoinRelay], 1);
      hostTelemetry.expectNoPageErrors();
      playerTelemetry.expectNoPageErrors();
    } finally {
      await playerContext.close();
      await hostContext.close();
    }
  });
});
