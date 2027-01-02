import { createMonitoredContext, expect, test } from "./helpers";
import {
  assertRelayGuardrails,
  attachRelayObserver,
  expectSseStreamOpen,
  pauseAutoAdvanceIfVisible,
  readResultCardEntries,
  skipRevealIfVisible,
} from "./multiplayer-relay-helpers";

test.describe("Multiplayer resilience, host failover, moderation, and spectator flows", () => {
  test("SSE push, stream-drop polling fallback, kick/block/unblock, spectator shadow play & seat claim, two-tap host transfer, and host_leave failover", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    expect(baseURL).toBeTruthy();

    const { context: hostContext, telemetry: hostTelemetry } = await createMonitoredContext(
      browser,
      { permissions: ["clipboard-read", "clipboard-write"] },
      "host-avi",
    );
    const { context: danaContext, telemetry: danaTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "player-dana",
    );
    const { context: noamContext, telemetry: noamTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "player-noam",
    );
    const { context: specContext, telemetry: specTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "spectator-maya",
    );

    try {
      const hostPage = await hostContext.newPage();
      const danaPage = await danaContext.newPage();
      const noamPage = await noamContext.newPage();
      const specPage = await specContext.newPage();

      const hostRelay = attachRelayObserver(hostPage);
      const danaRelay = attachRelayObserver(danaPage);
      const noamRelay = attachRelayObserver(noamPage);
      const specRelay = attachRelayObserver(specPage);

      const hostNickname = "HostAvi";
      const danaNickname = "PlayerDana";
      const noamNickname = "PlayerNoam";
      const specNickname = "SpecMaya";

      // Step 1: Host opens one shared room and configures unconstrained mode.
      await hostPage.goto("/?lang=en");
      await expect(hostPage.locator("#btn-create-room")).toBeVisible();
      await hostPage.locator("#btn-create-room").click();
      await expect(hostPage.locator("#lobby-room-code")).toBeVisible();

      const roomCode = ((await hostPage.locator("#lobby-room-code").textContent()) ?? "").trim();
      expect(roomCode).toMatch(/^[A-Z0-9]{4,6}$/);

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

      const hostPlaysToggle = hostPage.locator("#btn-toggle-host-plays");
      await expect(hostPlaysToggle).toBeVisible();
      if ((await hostPlaysToggle.getAttribute("aria-checked")) !== "true") {
        await hostPlaysToggle.click();
      }
      await expect(hostPlaysToggle).toHaveAttribute("aria-checked", "true");

      const hostNickInput = hostPage.locator("#inp-host-nick");
      await hostNickInput.fill(hostNickname);
      await hostNickInput.blur();

      await hostPage.locator("#btn-mode-none").click();
      await expect(hostPage.locator("#btn-mode-none")).toHaveAttribute("aria-pressed", "true");

      await hostPage.locator("#btn-copy-invite").click();
      const inviteUrl = await hostPage.evaluate(() => navigator.clipboard.readText());
      expect(new URL(inviteUrl).searchParams.get("room")).toBe(roomCode);

      // Step 2: Two players join as active seats and one latecomer joins as a spectator.
      await Promise.all([
        danaPage.goto(inviteUrl),
        noamPage.goto(inviteUrl),
        specPage.goto(inviteUrl),
      ]);

      await danaPage.locator("#inp-nick").fill(danaNickname);
      await danaPage.locator("#btn-join-room").click();

      await noamPage.locator("#inp-nick").fill(noamNickname);
      await noamPage.locator("#btn-join-room").click();

      await specPage.locator("#inp-nick").fill(specNickname);
      await specPage.locator("#btn-join-spectator").click();

      await Promise.all([
        expect(hostPage.locator("#player-list")).toContainText(danaNickname),
        expect(hostPage.locator("#player-list")).toContainText(noamNickname),
        expect(danaPage.locator("#player-list")).toContainText(hostNickname),
        expect(noamPage.locator("#player-list")).toContainText(hostNickname),
        expect(specPage.locator("#spectator-seat-claim-card")).toBeVisible(),
        expect(specPage.locator("#btn-claim-seat")).toBeVisible(),
      ]);

      // Verify HTTP 200 SSE stream establishment across all participants.
      await Promise.all([
        expectSseStreamOpen(danaRelay, roomCode, "client", "PlayerDana"),
        expectSseStreamOpen(noamRelay, roomCode, "client", "PlayerNoam"),
        expectSseStreamOpen(specRelay, roomCode, "client", "SpecMaya"),
      ]);

      // Step 3: Two-tap kick & block PlayerNoam in Lobby, then verify rejoin is rejected while blocked.
      const noamLobbyRow = hostPage.locator("#player-list li", { hasText: noamNickname });
      await expect(noamLobbyRow).toBeVisible();
      await noamLobbyRow.locator('[data-kick-btn="true"]').click();
      await noamLobbyRow.locator("[data-confirm-kick-player-id]").click();

      await expect(hostPage.locator("#player-list")).not.toContainText(noamNickname);
      await expect(danaPage.locator("#player-list")).not.toContainText(noamNickname);
      await expect(noamPage.locator("#btn-join-room")).toBeVisible({ timeout: 15_000 });

      // Blocked player attempts to rejoin -> rejected and never reappears in #player-list.
      await noamPage.locator("#inp-room").fill(roomCode);
      await noamPage.locator("#inp-nick").fill(noamNickname);
      await noamPage.locator("#btn-join-room").click();
      await expect(noamPage.locator("#btn-join-room")).toBeVisible();
      await expect(noamPage.locator("#player-list")).toHaveCount(0);
      await expect(hostPage.locator("#player-list")).not.toContainText(noamNickname);

      // Step 4: Start Round 1 -> Spectator plays shadow play-along -> Force SSE stream drop on PlayerDana.
      await hostPage.locator("#btn-start-game").click();

      await Promise.all([
        expect(hostPage.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
        expect(danaPage.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
        expect(specPage.locator("#spectator-watch-card")).toBeVisible({ timeout: 15_000 }),
      ]);

      // Spectator tries shadow play-along and locks a shadow guess.
      const shadowGuess = "תמר";
      await specPage.locator("#inp-shadow-guess").fill(shadowGuess);
      await specPage.locator("#btn-lock-shadow-guess").click();
      await expect(specPage.locator("#shadow-locked-guess-value")).toContainText(shadowGuess);

      // Force SSE stream drop on PlayerDana via page.route + reload (auto-rejoin into active Round 1)
      // so clientRelayChannel receives an aborted stream and steps polling up to active POST /api/room client_poll.
      const abortStreamHandler = async (route: { abort(errorCode?: string): Promise<void> }) => {
        await route.abort("failed");
      };
      await danaPage.route("**/api/room/stream", abortStreamHandler);

      const pollCountBeforeDrop = danaRelay.calls.filter(
        (call) =>
          call.action === "client_poll" && call.status === 200 && call.roomCode === roomCode,
      ).length;
      const streamDropCountBefore = danaRelay.streamEvents.filter(
        (ev) => ev.event === "failed" || ev.event === "close",
      ).length;

      await danaPage.reload();
      await expect(danaPage.locator("#inp-guess")).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(
          () =>
            danaRelay.streamEvents.filter((ev) => ev.event === "failed" || ev.event === "close")
              .length,
          { message: "Expected PlayerDana SSE stream to close/fail after forced stream drop" },
        )
        .toBeGreaterThan(streamDropCountBefore);

      await expect
        .poll(
          () =>
            danaRelay.calls.filter(
              (call) =>
                call.action === "client_poll" && call.status === 200 && call.roomCode === roomCode,
            ).length,
          {
            message:
              "Expected PlayerDana to step up to active POST /api/room client_poll after SSE drop",
          },
        )
        .toBeGreaterThan(pollCountBeforeDrop);

      // Both players submit guesses while PlayerDana is on active polling fallback.
      const hostGuess = "דניאל";
      const danaGuess = "נועה";
      await hostPage.locator("#inp-guess").fill(hostGuess);
      await hostPage.locator("#btn-submit-guess").click();
      await danaPage.locator("#inp-guess").fill(danaGuess);
      await danaPage.locator("#btn-submit-guess").click();

      await Promise.all([
        expect(hostPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
        expect(danaPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
        expect(specPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
      ]);

      await pauseAutoAdvanceIfVisible(hostPage);
      await skipRevealIfVisible([hostPage, danaPage, specPage]);

      const [hostResults, danaResults] = await Promise.all([
        readResultCardEntries(hostPage),
        readResultCardEntries(danaPage),
      ]);
      for (const expected of [hostNickname, danaNickname, hostGuess, danaGuess]) {
        expect(hostResults.join(" | ")).toContain(expected);
        expect(danaResults.join(" | ")).toContain(expected);
      }

      // Restore SSE route for PlayerDana before subsequent host transfer/failover steps.
      await danaPage.unroute("**/api/room/stream", abortStreamHandler);

      // Step 5: Open Blocked Players modal on Results, unblock PlayerNoam, and verify rejoin succeeds.
      const headerBlockedBtn = hostPage.locator("#btn-header-blocked-players");
      await expect(headerBlockedBtn).toBeVisible();
      await headerBlockedBtn.click();

      const blockedModal = hostPage.locator("#modal-blocked-players");
      await expect(blockedModal).toBeVisible();
      await expect(blockedModal).toContainText(noamNickname);
      await blockedModal.locator("[data-unblock-player-id]").first().click();
      await expect(blockedModal).toBeHidden();

      await noamPage.goto(inviteUrl);
      await noamPage.locator("#inp-nick").fill(noamNickname);
      await noamPage.locator("#btn-join-room").click();
      await expect(noamPage.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 });

      // Step 6: Spectator claims an open seat cleanly from Results.
      const claimSeatBtn = specPage.locator("#btn-spectator-claim-seat");
      await expect(claimSeatBtn).toBeVisible();
      await claimSeatBtn.click();
      await expect(specPage.locator("#spectator-open-seat-banner")).toHaveCount(0, {
        timeout: 15_000,
      });
      await expect(hostPage.locator("#leaderboard-card")).toContainText(specNickname, {
        timeout: 15_000,
      });

      // Step 7: Explicit two-tap host transfer from HostAvi to PlayerDana via host_transfer.
      const danaStandingsRow = hostPage.locator("#leaderboard-card li", { hasText: danaNickname });
      await expect(danaStandingsRow).toBeVisible();
      await danaStandingsRow.locator('[data-transfer-host-btn="true"]').click();
      await danaStandingsRow.locator("[data-confirm-transfer-host-id]").click();

      await expect
        .poll(
          () =>
            hostRelay.calls.some(
              (call) =>
                call.action === "host_transfer" &&
                call.status === 200 &&
                call.roomCode === roomCode,
            ),
          { message: "Expected HostAvi to send POST /api/room host_transfer (200)" },
        )
        .toBe(true);

      // PlayerDana should now hold host controls (#btn-next-round) and open a host SSE stream
      // while HostAvi demotes to a guest and opens a client SSE stream.
      await expect(danaPage.locator("#btn-next-round")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.locator("#btn-next-round")).toHaveCount(0, { timeout: 15_000 });
      await expectSseStreamOpen(danaRelay, roomCode, "host", "Transferred Host PlayerDana");
      await expectSseStreamOpen(hostRelay, roomCode, "client", "Demoted Guest HostAvi");

      // Step 8: Current host (PlayerDana) departs mid-match via exit -> host_leave failover.
      const hostBroadcastCountsBeforeLeave = new Map([
        [
          hostPage,
          hostRelay.calls.filter((c) => c.action === "host_broadcast" && c.status === 200).length,
        ],
        [
          noamPage,
          noamRelay.calls.filter((c) => c.action === "host_broadcast" && c.status === 200).length,
        ],
        [
          specPage,
          specRelay.calls.filter((c) => c.action === "host_broadcast" && c.status === 200).length,
        ],
      ]);

      await danaPage.locator("#btn-exit-room").click();
      await expect(danaPage.locator("#btn-confirm-exit")).toBeVisible();
      await danaPage.locator("#btn-confirm-exit").click();

      await expect
        .poll(
          () =>
            danaRelay.calls.some(
              (call) =>
                call.action === "host_leave" && call.status === 200 && call.roomCode === roomCode,
            ),
          { message: "Expected departing host PlayerDana to send POST /api/room host_leave (200)" },
        )
        .toBe(true);

      // One of the remaining human players (HostAvi, PlayerNoam, or SpecMaya) is promoted to Host
      // and can advance the match to Round 2 without closing the room.
      const remainingEntries = [
        { page: hostPage, relay: hostRelay },
        { page: noamPage, relay: noamRelay },
        { page: specPage, relay: specRelay },
      ];
      let promotedEntry = remainingEntries[0];
      await expect
        .poll(
          async () => {
            for (const candidate of remainingEntries) {
              const beforeCount = hostBroadcastCountsBeforeLeave.get(candidate.page) ?? 0;
              const hasNewHostBroadcast =
                candidate.relay.calls.filter(
                  (c) => c.action === "host_broadcast" && c.status === 200,
                ).length > beforeCount;
              if (
                hasNewHostBroadcast &&
                (await candidate.page.locator("#btn-next-round").isVisible())
              ) {
                promotedEntry = candidate;
                return true;
              }
            }
            return false;
          },
          {
            timeout: 20_000,
            message:
              "Expected a remaining human guest to be promoted to Host with #btn-next-round and broadcast state after host_leave",
          },
        )
        .toBe(true);

      if (!promotedEntry) {
        throw new Error("Expected promoted host entry to be resolved");
      }
      await promotedEntry.page.locator("#btn-next-round").click();
      await Promise.all(
        remainingEntries.map(({ page }) =>
          expect(page.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
        ),
      );

      // Verify zero HTTP 429 responses, single host_open call, and zero uncaught pageerror events.
      assertRelayGuardrails([hostRelay, danaRelay, noamRelay, specRelay], 1);
      hostTelemetry.expectNoPageErrors();
      danaTelemetry.expectNoPageErrors();
      noamTelemetry.expectNoPageErrors();
      specTelemetry.expectNoPageErrors();
    } finally {
      await specContext.close();
      await noamContext.close();
      await danaContext.close();
      await hostContext.close();
    }
  });
});
