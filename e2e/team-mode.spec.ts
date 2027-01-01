import { createMonitoredContext, expect, test } from "./helpers";
import {
  assertRelayGuardrails,
  attachRelayObserver,
  expectSseStreamOpen,
  pauseAutoAdvanceIfVisible,
  skipRevealIfVisible,
} from "./multiplayer-relay-helpers";

test.describe("Multiplayer Team Mode lobby-to-podium synchronization", () => {
  test("Host enables Team Mode, squads sync across browsers, Results tabs toggle, and match finishes on Team Podium", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    expect(baseURL).toBeTruthy();

    const { context: hostContext, telemetry: hostTelemetry } = await createMonitoredContext(
      browser,
      { permissions: ["clipboard-read", "clipboard-write"] },
      "team-host",
    );
    const { context: oriContext, telemetry: oriTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "team-ori",
    );
    const { context: yaelContext, telemetry: yaelTelemetry } = await createMonitoredContext(
      browser,
      undefined,
      "team-yael",
    );

    try {
      const hostPage = await hostContext.newPage();
      const oriPage = await oriContext.newPage();
      const yaelPage = await yaelContext.newPage();

      const hostRelay = attachRelayObserver(hostPage);
      const oriRelay = attachRelayObserver(oriPage);
      const yaelRelay = attachRelayObserver(yaelPage);

      const hostNickname = "HostTamar";
      const oriNickname = "PlayerOri";
      const yaelNickname = "PlayerYael";

      // Step 1: Host opens room, enables host-plays, and enables Team Mode with 2 squads.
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
          { message: "Expected Host to open Team Mode room via POST /api/room (host_open -> 200)" },
        )
        .toBe(true);
      await expectSseStreamOpen(hostRelay, roomCode, "host", "Team Host");

      const hostPlaysToggle = hostPage.locator("#btn-toggle-host-plays");
      await expect(hostPlaysToggle).toBeVisible();
      if ((await hostPlaysToggle.getAttribute("aria-checked")) !== "true") {
        await hostPlaysToggle.click();
      }
      await expect(hostPlaysToggle).toHaveAttribute("aria-checked", "true");

      const hostNickInput = hostPage.locator("#inp-host-nick");
      await hostNickInput.fill(hostNickname);
      await hostNickInput.blur();

      const teamFormatBtn = hostPage.locator("#btn-play-format-team");
      await expect(teamFormatBtn).toBeVisible();
      await teamFormatBtn.click();
      await expect(teamFormatBtn).toHaveAttribute("aria-pressed", "true");

      const teamCountGroup = hostPage.locator("#team-count-group");
      await expect(teamCountGroup).toBeVisible();
      await hostPage.locator("#btn-team-count-2").click();
      await expect(hostPage.locator("#btn-team-count-2")).toHaveAttribute("aria-pressed", "true");

      // Select unconstrained mode and 3 rounds (minimum match length) for deterministic fast play.
      await hostPage.locator("#btn-mode-none").click();
      await expect(hostPage.locator("#btn-mode-none")).toHaveAttribute("aria-pressed", "true");
      await hostPage.locator('label:has(input[name="lobby-rounds"][value="3"])').click();
      await expect(hostPage.locator('input[name="lobby-rounds"][value="3"]')).toBeChecked();

      await hostPage.locator("#btn-copy-invite").click();
      const inviteUrl = await hostPage.evaluate(() => navigator.clipboard.readText());
      expect(new URL(inviteUrl).searchParams.get("room")).toBe(roomCode);

      // Step 2: Two guests join via invite URL and verify squad assignments sync across all browsers.
      await Promise.all([oriPage.goto(inviteUrl), yaelPage.goto(inviteUrl)]);

      await oriPage.locator("#inp-nick").fill(oriNickname);
      await oriPage.locator("#btn-join-room").click();

      await yaelPage.locator("#inp-nick").fill(yaelNickname);
      await yaelPage.locator("#btn-join-room").click();

      const allPages = [hostPage, oriPage, yaelPage];
      for (const page of allPages) {
        await expect(page.locator("#player-list")).toContainText(hostNickname);
        await expect(page.locator("#player-list")).toContainText(oriNickname);
        await expect(page.locator("#player-list")).toContainText(yaelNickname);
      }

      await Promise.all([
        expectSseStreamOpen(oriRelay, roomCode, "client", "PlayerOri"),
        expectSseStreamOpen(yaelRelay, roomCode, "client", "PlayerYael"),
      ]);

      // Step 3: Start match and play 3 synchronized rounds through Results to Team Podium.
      await hostPage.locator("#btn-start-game").click();

      const roundGuesses: ReadonlyArray<readonly [string, string, string]> = [
        ["דניאל", "נועה", "עמית"],
        ["תמר", "איתי", "מאיה"],
        ["שירה", "יונתן", "יעל"],
      ];

      for (let roundIdx = 0; roundIdx < roundGuesses.length; roundIdx += 1) {
        const guesses = roundGuesses[roundIdx];
        if (!guesses) continue;

        await Promise.all(
          allPages.map((page) =>
            expect(page.locator("#inp-guess")).toBeVisible({ timeout: 15_000 }),
          ),
        );

        await Promise.all(
          allPages.map(async (page, idx) => {
            const guess = guesses[idx];
            if (!guess) return;
            await page.locator("#inp-guess").fill(guess);
            await page.locator("#btn-submit-guess").click();
          }),
        );

        await Promise.all(
          allPages.map((page) =>
            expect(page.locator("#leaderboard-card")).toBeVisible({ timeout: 20_000 }),
          ),
        );

        await pauseAutoAdvanceIfVisible(hostPage);
        await skipRevealIfVisible(allPages);

        // On Round 1 Results, verify Team vs Individual standings tabs across Host and Guests.
        if (roundIdx === 0) {
          for (const page of allPages) {
            const standingsTabs = page.locator("#results-standings-tabs");
            await expect(standingsTabs).toBeVisible();
            const teamTab = page.locator("#btn-results-tab-team");
            const individualTab = page.locator("#btn-results-tab-individual");
            await expect(teamTab).toHaveAttribute("aria-selected", "true");
            await individualTab.click();
            await expect(individualTab).toHaveAttribute("aria-selected", "true");
            await expect(page.locator("#results-standings-panel")).toContainText(hostNickname);
            await teamTab.click();
            await expect(teamTab).toHaveAttribute("aria-selected", "true");
          }
        }

        await expect(hostPage.locator("#btn-next-round")).toBeVisible({ timeout: 15_000 });
        await hostPage.locator("#btn-next-round").click();
      }

      // Step 4: Verify Team Podium syncs across all 3 browsers with team columns and tab switching.
      for (const page of allPages) {
        await expect(page.locator("[data-podium-team-id]")).toHaveCount(2, { timeout: 20_000 });
        const podiumTeamTab = page.locator("#btn-podium-tab-team");
        const podiumIndividualTab = page.locator("#btn-podium-tab-individual");
        await expect(podiumTeamTab).toHaveAttribute("aria-selected", "true");
        await podiumIndividualTab.click();
        await expect(podiumIndividualTab).toHaveAttribute("aria-selected", "true");
        await podiumTeamTab.click();
        await expect(podiumTeamTab).toHaveAttribute("aria-selected", "true");
      }

      // Verify zero HTTP 429 responses, single host_open call, and zero uncaught pageerror events.
      assertRelayGuardrails([hostRelay, oriRelay, yaelRelay], 1);
      hostTelemetry.expectNoPageErrors();
      oriTelemetry.expectNoPageErrors();
      yaelTelemetry.expectNoPageErrors();
    } finally {
      await yaelContext.close();
      await oriContext.close();
      await hostContext.close();
    }
  });
});
