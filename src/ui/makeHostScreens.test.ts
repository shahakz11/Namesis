// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/i18n";
import type { Player, RoomState } from "@/types";
import { createInputScreen } from "./screens/input";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "p-1",
    nickname: "Player",
    isHost: false,
    isBot: false,
    score: 100,
    streak: 0,
    bestRarityCount: null,
    firstPlaceCount: 0,
    connected: true,
    joinedMidRound: false,
    validRounds: 0,
    ...overrides,
  };
}

function makeRoom(phase: RoomState["phase"]): RoomState {
  return {
    code: "ABCD2",
    phase,
    round: 1,
    roundToken: 1,
    constraint: "none",
    usedConstraints: [],
    phaseStartedAt: Date.now() - 5_000,
    roundEndsAt: Date.now() + 25_000,
    roundRemainingMs: 25_000,
    roundTotalDurationMs: 30_000,
    isPaused: false,
    isFinalizingRound: false,
    settings: {
      country: "US",
      roundsCount: 3,
      roundDurationSec: 30,
      constraintMode: "none",
      customConstraintId: "none",
      botDifficulty: "medium",
      hostPlays: true,
      resultsAutoAdvanceSec: 10,
      countdownSec: 3,
    },
    players: {
      "host-1": makePlayer({ id: "host-1", nickname: "Alex", isHost: true, score: 200 }),
      "p-maya": makePlayer({ id: "p-maya", nickname: "Maya", score: 150 }),
      "p-bot": makePlayer({ id: "p-bot", nickname: "Bot", isBot: true, score: 120 }),
      "p-off": makePlayer({ id: "p-off", nickname: "Offline", connected: false, score: 80 }),
    },
    submissions: {},
    submittedPlayerIds: [],
    roundResults: {
      1: [
        {
          playerId: "host-1",
          nickname: "Alex",
          submittedName: "Liam",
          canonicalName: "Liam",
          count: 100,
          status: "valid",
          rank: 1,
          points: 100,
          basePoints: 100,
          rarityBonus: 0,
          rarityTier: "rare",
          rarityPct: 0.1,
          source: "local_db",
        },
        {
          playerId: "p-maya",
          nickname: "Maya",
          submittedName: "Emma",
          canonicalName: "Emma",
          count: 200,
          status: "valid",
          rank: 2,
          points: 70,
          basePoints: 70,
          rarityBonus: 0,
          rarityTier: "familiar",
          rarityPct: 0.2,
          source: "local_db",
        },
      ],
    },
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    version: 1,
    updatedAt: Date.now(),
  };
}

describe("Make Host controls across Input, Results, and Podium screens", () => {
  beforeEach(async () => {
    await setLocale("en");
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  describe("Input screen live player chips", () => {
    it("renders compact Make Host only for eligible connected human guests, preserves #inp-guess focus, and handles mutual exclusion & disconnect", () => {
      const room = makeRoom("input");
      const onTransferHost = vi.fn();
      const onKickPlayer = vi.fn();
      const view = createInputScreen(
        room,
        "host",
        "host-1",
        {
          onSubmitGuess: vi.fn(() => true),
          onFinishRoundEarly: vi.fn(),
          onKickPlayer,
          onTransferHost,
        },
        { soloMode: false, relayFailoverActive: true, locale: "en" },
      );
      document.body.appendChild(view.element);

      // Only Maya (connected human non-host) gets Make Host
      const transferBtns = view.element.querySelectorAll<HTMLButtonElement>(
        "[data-transfer-host-btn]",
      );
      expect(transferBtns).toHaveLength(1);
      expect(transferBtns[0]?.dataset.transferHostPlayerId).toBe("p-maya");

      // Focus #inp-guess and patch room -> focus stays intact
      const guessInput = view.element.querySelector<HTMLInputElement>("#inp-guess");
      expect(guessInput).not.toBeNull();
      guessInput?.focus();
      expect(document.activeElement).toBe(guessInput);
      view.patchRoom({ ...room, submittedPlayerIds: ["p-bot"] });
      expect(document.activeElement).toBe(guessInput);

      // Arm kick, then arm transfer -> kick disarms, transfer arms
      view.element.querySelector<HTMLButtonElement>('[data-kick-player-id="p-maya"]')?.click();
      expect(view.element.querySelector('[data-confirm-kick-player-id="p-maya"]')).not.toBeNull();
      // While kick is armed on Maya's row, transfer button is hidden on that row
      expect(view.element.querySelector('[data-transfer-host-player-id="p-maya"]')).toBeNull();
      // Cancel kick and arm transfer
      view.element
        .querySelector<HTMLButtonElement>('[data-cancel-kick-player-id="p-maya"]')
        ?.click();
      view.element
        .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')
        ?.click();
      expect(view.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).not.toBeNull();
      // Kick button is hidden while transfer is armed
      expect(view.element.querySelector('[data-kick-player-id="p-maya"]')).toBeNull();

      // Target disconnects while armed -> auto-cancels
      view.patchRoom({
        ...room,
        players: {
          ...room.players,
          "p-maya": { ...room.players["p-maya"]!, connected: false },
        },
      });
      expect(view.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).toBeNull();
      expect(view.element.querySelector('[data-transfer-host-player-id="p-maya"]')).toBeNull();

      // Reconnect Maya, arm, and confirm -> invokes onTransferHost("p-maya")
      view.patchRoom(room);
      view.element
        .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')
        ?.click();
      view.element
        .querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')
        ?.click();
      expect(onTransferHost).toHaveBeenCalledTimes(1);
      expect(onTransferHost).toHaveBeenCalledWith("p-maya");

      view.dispose();
    });

    it("hides Make Host on Input screen for solo, daily, spectator, guest, and non-relay rooms", () => {
      const room = makeRoom("input");
      const scenarios: Array<{
        role: "host" | "player" | "spectator";
        soloMode?: boolean;
        dailyChallenge?: boolean;
        relayFailoverActive?: boolean;
      }> = [
        { role: "host", soloMode: true, relayFailoverActive: true },
        { role: "host", dailyChallenge: true, relayFailoverActive: true },
        { role: "host", relayFailoverActive: false },
        { role: "player", relayFailoverActive: true },
        { role: "spectator", relayFailoverActive: true },
      ];

      for (const scenario of scenarios) {
        const view = createInputScreen(
          room,
          scenario.role,
          scenario.role === "spectator" ? null : "host-1",
          {
            onSubmitGuess: vi.fn(() => true),
            onFinishRoundEarly: vi.fn(),
            onKickPlayer: vi.fn(),
            onTransferHost: vi.fn(),
          },
          {
            soloMode: scenario.soloMode,
            dailyChallenge: scenario.dailyChallenge,
            relayFailoverActive: scenario.relayFailoverActive,
            locale: "en",
          },
        );
        expect(view.element.querySelectorAll("[data-transfer-host-btn]")).toHaveLength(0);
        view.dispose();
      }
    });
  });

  describe("Results screen cumulative standings", () => {
    it("renders Make Host, pauses auto-advance when armed, clears pause on cancel/disconnect, and confirms transfer", () => {
      const room = makeRoom("results");
      const onTransferHost = vi.fn();
      const onSmartPauseAutoAdvance = vi.fn();
      const onClearAutoAdvanceKickPause = vi.fn();

      const view = createResultsScreen(
        room,
        "host",
        "host-1",
        new Map(),
        {
          onNextRound: vi.fn(),
          onPlayCue: vi.fn(),
          onKickPlayer: vi.fn(),
          onTransferHost,
          onSmartPauseAutoAdvance,
          onClearAutoAdvanceKickPause,
        },
        {
          soloMode: false,
          dailyChallenge: false,
          relayFailoverActive: true,
          skipReveal: true,
          locale: "en",
        },
      );
      document.body.appendChild(view.element);

      // Only Maya has Make Host
      const transferBtns = view.element.querySelectorAll<HTMLButtonElement>(
        "[data-transfer-host-btn]",
      );
      expect(transferBtns).toHaveLength(1);
      expect(transferBtns[0]?.dataset.transferHostPlayerId).toBe("p-maya");

      // Arm Make Host -> pauses auto-advance with "transfer" reason & shows prompt
      transferBtns[0]?.click();
      expect(onSmartPauseAutoAdvance).toHaveBeenCalledWith("transfer");
      expect(
        view.element
          .querySelector('[data-leaderboard-player-id="p-maya"]')
          ?.getAttribute("data-transfer-armed"),
      ).toBe("true");
      expect(view.element.querySelector('[data-transfer-confirm-prompt="true"]')).not.toBeNull();
      expect(view.element.querySelector('[data-kick-player-id="p-maya"]')).toBeNull();

      // Cancel clears pause
      view.element
        .querySelector<HTMLButtonElement>('[data-cancel-transfer-host-id="p-maya"]')
        ?.click();
      expect(onClearAutoAdvanceKickPause).toHaveBeenCalledTimes(1);

      // Re-arm and disconnect Maya -> reconcile auto-cancels and clears pause
      view.element
        .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')
        ?.click();
      view.patch({
        ...room,
        players: {
          ...room.players,
          "p-maya": { ...room.players["p-maya"]!, connected: false },
        },
      });
      expect(view.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).toBeNull();
      expect(onClearAutoAdvanceKickPause).toHaveBeenCalledTimes(2);

      // Reconnect Maya, arm, and confirm -> calls onTransferHost and clears pause
      view.patch(room);
      view.element
        .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')
        ?.click();
      view.element
        .querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')
        ?.click();
      expect(onTransferHost).toHaveBeenCalledWith("p-maya");
      expect(onClearAutoAdvanceKickPause).toHaveBeenCalledTimes(3);

      view.dispose();
    });

    it("hides Make Host on Results screen for solo, daily, spectator, guest, and non-relay rooms", () => {
      const room = makeRoom("results");
      for (const scenario of [
        { role: "host" as const, soloMode: true, relayFailoverActive: true },
        { role: "host" as const, dailyChallenge: true, relayFailoverActive: true },
        { role: "host" as const, relayFailoverActive: false },
        { role: "player" as const, relayFailoverActive: true },
        { role: "spectator" as const, relayFailoverActive: true },
      ]) {
        const view = createResultsScreen(
          room,
          scenario.role,
          scenario.role === "spectator" ? null : "host-1",
          new Map(),
          {
            onNextRound: vi.fn(),
            onPlayCue: vi.fn(),
            onKickPlayer: vi.fn(),
            onTransferHost: vi.fn(),
          },
          {
            soloMode: scenario.soloMode,
            dailyChallenge: scenario.dailyChallenge,
            relayFailoverActive: scenario.relayFailoverActive,
            skipReveal: true,
            locale: "en",
          },
        );
        expect(view.element.querySelectorAll("[data-transfer-host-btn]")).toHaveLength(0);
        view.dispose();
      }
    });
  });

  describe("Podium screen standings", () => {
    it("shows standings card for <=3 players when transfer-eligible rows exist and confirms transfer", () => {
      const baseRoom = makeRoom("podium");
      // Only 2 players (host + Maya), and no onKickPlayer passed -> standings must still appear
      const twoPlayerRoom: RoomState = {
        ...baseRoom,
        players: {
          "host-1": baseRoom.players["host-1"]!,
          "p-maya": baseRoom.players["p-maya"]!,
        },
      };
      const onTransferHost = vi.fn();

      const view = createPodiumScreen(
        twoPlayerRoom,
        "host",
        "host-1",
        "https://namesis.netlify.app",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onTransferHost,
        },
        {
          soloMode: false,
          relayFailoverActive: true,
          suppressCelebration: true,
          locale: "en",
        },
      );
      document.body.appendChild(view.element);

      const standingsCard = view.element.querySelector<HTMLElement>("#podium-standings-card");
      expect(standingsCard?.hidden).toBe(false);

      const transferBtns = view.element.querySelectorAll<HTMLButtonElement>(
        "[data-transfer-host-btn]",
      );
      expect(transferBtns).toHaveLength(1);
      expect(transferBtns[0]?.dataset.transferHostPlayerId).toBe("p-maya");

      // Arm and auto-cancel on disconnect
      transferBtns[0]?.click();
      expect(view.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).not.toBeNull();
      view.patch({
        ...twoPlayerRoom,
        players: {
          ...twoPlayerRoom.players,
          "p-maya": { ...twoPlayerRoom.players["p-maya"]!, connected: false },
        },
      });
      expect(view.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).toBeNull();

      // Reconnect, arm, and confirm
      view.patch(twoPlayerRoom);
      view.element
        .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')
        ?.click();
      view.element
        .querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')
        ?.click();
      expect(onTransferHost).toHaveBeenCalledTimes(1);
      expect(onTransferHost).toHaveBeenCalledWith("p-maya");

      view.dispose?.();
    });

    it("hides Make Host on Podium screen for solo, daily, spectator, guest, and non-relay rooms", () => {
      const room = makeRoom("podium");
      for (const scenario of [
        { role: "host" as const, soloMode: true, relayFailoverActive: true },
        {
          role: "host" as const,
          dailyChallenge: {
            dateKey: "2026-01-01",
            puzzleNumber: 1,
            score: 200,
            streak: 1,
            bestStreak: 1,
            rounds: [],
          },
          relayFailoverActive: true,
        },
        { role: "host" as const, relayFailoverActive: false },
        { role: "player" as const, relayFailoverActive: true },
        { role: "spectator" as const, relayFailoverActive: true },
      ]) {
        const view = createPodiumScreen(
          room,
          scenario.role,
          scenario.role === "spectator" ? null : "host-1",
          "https://namesis.netlify.app",
          {
            onPlayAgain: vi.fn(),
            onReturnHome: vi.fn(),
            onNotify: vi.fn(),
            onPlayCue: vi.fn(),
            onKickPlayer: vi.fn(),
            onTransferHost: vi.fn(),
          },
          {
            soloMode: scenario.soloMode,
            dailyChallenge: scenario.dailyChallenge ?? null,
            relayFailoverActive: scenario.relayFailoverActive,
            suppressCelebration: true,
            locale: "en",
          },
        );
        expect(view.element.querySelectorAll("[data-transfer-host-btn]")).toHaveLength(0);
        view.dispose?.();
      }
    });
  });
});
