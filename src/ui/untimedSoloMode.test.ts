import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { ensureDeferredEnglishCatalog, setLocale } from "@/i18n";
import { saveSoloCheckpoint } from "@/network/matchRecorder";
import { clearSoloCheckpoint } from "@/network/storage/checkpoints";
import {
  clearHostSettings,
  loadHostSettings,
  saveHostSettings,
} from "@/network/storage/hostSettings";
import { markHowToPlaySeen, saveUiLanguage } from "@/network/storage/preferences";
import {
  DEFAULT_GAME_SETTINGS,
  isUntimedRound,
  type RoomState,
  resolveRoundDurationSec,
} from "@/types";
import { mountNamesisApp } from "./app";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

async function flushMicrotasks(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function makeUntimedSoloInputRoom(): RoomState {
  const room = createRoomState("UNT01", {
    country: "IL",
    hostPlays: true,
    roundsCount: 5,
    roundDurationSec: 0,
    constraintMode: "classic",
    botDifficulty: "medium",
  });
  room.phase = "input";
  room.round = 2;
  room.roundToken = 3;
  room.constraint = "none";
  room.roundRemainingMs = 0;
  room.roundTotalDurationMs = 0;
  room.roundEndsAt = null;
  room.isPaused = false;
  room.players = {
    "host-UNT01": {
      id: "host-UNT01",
      nickname: "Player",
      isHost: true,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      score: 100,
      streak: 1,
      validRounds: 1,
      firstPlaceCount: 1,
      bestRarityCount: 25,
      ready: false,
    },
    "bot-1": {
      id: "bot-1",
      nickname: "Bot Maya",
      isHost: false,
      isBot: true,
      connected: true,
      joinedMidRound: false,
      score: 70,
      streak: 0,
      validRounds: 1,
      firstPlaceCount: 0,
      bestRarityCount: 100,
      ready: false,
      botDifficulty: "medium",
    },
  };
  return room;
}

describe("Untimed Solo Mode", () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await ensureDeferredEnglishCatalog();
    saveUiLanguage("en");
    await setLocale("en");
    markHowToPlaySeen();
    document.body.innerHTML = '<div id="app"></div>';
  });

  afterEach(() => {
    vi.useRealTimers();
    clearHostSettings();
    clearSoloCheckpoint("IL");
    clearSoloCheckpoint("US");
    document.body.innerHTML = "";
  });

  describe("resolveRoundDurationSec and isUntimedRound", () => {
    it("allows 0 only for Solo non-Daily rounds and coerces 0 to 30 for Party and Daily", () => {
      expect(DEFAULT_GAME_SETTINGS.roundDurationSec).toBe(30);
      expect(resolveRoundDurationSec(0, { soloMode: true })).toBe(0);
      expect(resolveRoundDurationSec(0, { soloMode: true, dailyChallenge: false })).toBe(0);
      expect(resolveRoundDurationSec(0, { soloMode: false })).toBe(30);
      expect(resolveRoundDurationSec(0)).toBe(30);
      expect(resolveRoundDurationSec(0, { soloMode: true, dailyChallenge: true })).toBe(30);
      expect(resolveRoundDurationSec(20, { soloMode: false })).toBe(20);
      expect(resolveRoundDurationSec(45, { soloMode: true })).toBe(45);
      expect(resolveRoundDurationSec(99, { soloMode: true })).toBe(30);

      expect(isUntimedRound({ roundDurationSec: 0 }, { soloMode: true })).toBe(true);
      expect(isUntimedRound({ roundDurationSec: 0 }, { soloMode: false })).toBe(false);
      expect(
        isUntimedRound({ roundDurationSec: 0 }, { soloMode: true, dailyChallenge: true }),
      ).toBe(false);
      expect(isUntimedRound({ roundDurationSec: 30 }, { soloMode: true })).toBe(false);
    });
  });

  describe("Lobby timer selector and summary", () => {
    const makeLobbyCallbacks = (onUpdateSettings = vi.fn()) => ({
      onUpdateSettings,
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onUpdateAvatar: vi.fn(),
      onUpdateNickname: vi.fn(),
      onToggleReady: vi.fn(),
      onClaimSeat: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onUnblockPlayer: vi.fn(),
      onUnblockAllPlayers: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
      onReconnect: vi.fn(),
    });

    it("renders 4 pills including Untimed (0) in Solo lobby and only 3 timed pills in Party lobby", () => {
      const soloRoom = createRoomState("SOL01", { hostPlays: true, roundDurationSec: 0 });
      const onUpdateSolo = vi.fn();
      const soloView = createLobbyScreen(
        soloRoom,
        "host",
        "host-SOL01",
        "offline",
        "https://namesis.netlify.app",
        "Player",
        makeLobbyCallbacks(onUpdateSolo),
        { soloMode: true, locale: "en" },
      );

      const soloInputs = Array.from(
        soloView.element.querySelectorAll<HTMLInputElement>('input[name="lobby-timer"]'),
      );
      expect(soloInputs.map((inp) => inp.value)).toEqual(["0", "20", "30", "45"]);
      expect(soloInputs[0]?.checked).toBe(true);

      const soloGrid = soloInputs[0]?.closest("div");
      expect(soloGrid?.className).toContain("grid-cols-4");

      // Party lobby must only render 20, 30, 45 and coerce stored 0 to 30
      const partyRoom = createRoomState("PRT01", { hostPlays: false, roundDurationSec: 0 });
      const partyView = createLobbyScreen(
        partyRoom,
        "host",
        null,
        "ready",
        "https://namesis.netlify.app",
        "Host",
        makeLobbyCallbacks(),
        { soloMode: false, locale: "en" },
      );

      const partyInputs = Array.from(
        partyView.element.querySelectorAll<HTMLInputElement>('input[name="lobby-timer"]'),
      );
      expect(partyInputs.map((inp) => inp.value)).toEqual(["20", "30", "45"]);
      expect(partyInputs.find((inp) => inp.value === "30")?.checked).toBe(true);
    });

    it("renders Untimed label in Solo lobby summary and coerces to 30s in Party summary", () => {
      const soloRoom = createRoomState("SUM01", { hostPlays: true, roundDurationSec: 0 });
      const soloGuestView = createLobbyScreen(
        soloRoom,
        "player",
        "p1",
        "ready",
        "https://namesis.netlify.app",
        "Player",
        makeLobbyCallbacks(),
        { soloMode: true, locale: "en" },
      );
      expect(soloGuestView.element.textContent).toContain("Untimed");

      const partyRoom = createRoomState("SUM02", { hostPlays: false, roundDurationSec: 0 });
      const partyGuestView = createLobbyScreen(
        partyRoom,
        "player",
        "p1",
        "ready",
        "https://namesis.netlify.app",
        "Player",
        makeLobbyCallbacks(),
        { soloMode: false, locale: "en" },
      );
      expect(partyGuestView.element.textContent).toContain("30s per round");
    });
  });

  describe("Untimed Solo input screen", () => {
    it("displays calm Untimed badge, hides progress bar and Pause/+15s controls, and accepts input with 0 remainingMs", () => {
      const room = makeUntimedSoloInputRoom();
      const onSubmitGuess = vi.fn(() => true);
      const view = createInputScreen(
        room,
        "host",
        "host-UNT01",
        {
          onSubmitGuess,
          onFinishRoundEarly: vi.fn(),
          onKickPlayer: vi.fn(),
          onTogglePause: vi.fn(),
          onExtendTimer: vi.fn(),
        },
        { soloMode: true, locale: "en" },
      );
      document.body.appendChild(view.element);

      const timerPill = view.element.querySelector<HTMLElement>("#timer-pill");
      expect(timerPill).not.toBeNull();
      expect(timerPill?.dataset["untimed"]).toBe("true");
      expect(timerPill?.textContent).toContain("Untimed");
      expect(view.element.querySelector("#timer-seconds")).toBeNull();
      expect(view.element.querySelector('[role="progressbar"]')).toBeNull();
      expect(view.element.querySelector("#btn-toggle-pause")).toBeNull();
      expect(view.element.querySelector("#btn-extend-timer")).toBeNull();

      // Updating timer with 0ms or 3000ms must never trigger urgent visual state or lock input
      view.updateTimer(3000, 0);
      expect(timerPill?.className).not.toContain("timer-urgent");

      const input = view.element.querySelector<HTMLInputElement>("#inp-guess");
      const submitBtn = view.element.querySelector<HTMLButtonElement>("#btn-submit-guess");
      expect(input).not.toBeNull();
      expect(submitBtn).not.toBeNull();
      expect(input?.disabled).toBe(false);

      if (input && submitBtn) {
        input.value = "אביב";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        submitBtn.click();
      }
      expect(onSubmitGuess).toHaveBeenCalledWith("אביב");
      view.dispose();
    });
  });

  describe("End-to-end Solo session flow, Party fallback, and Checkpoint restore", () => {
    it("persists Untimed in Solo, coerces to 30s when hosting Party, and completes untimed Solo round on human submit", async () => {
      vi.useFakeTimers();
      const root = document.getElementById("app") as HTMLElement;
      const dispose = mountNamesisApp(root);
      await flushMicrotasks(20);

      // 1. Open Solo Lobby and select Untimed (0)
      const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      expect(soloBtn).not.toBeNull();
      soloBtn?.click();
      await flushMicrotasks(25);

      const untimedRadio = root.querySelector<HTMLInputElement>(
        'input[name="lobby-timer"][value="0"]',
      );
      expect(untimedRadio).not.toBeNull();
      if (untimedRadio) {
        untimedRadio.checked = true;
        untimedRadio.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await flushMicrotasks(10);
      expect(loadHostSettings()?.roundDurationSec).toBe(0);

      // 2. Start game -> countdown (3s) -> untimed input phase
      const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
      expect(startBtn).not.toBeNull();
      startBtn?.click();
      await flushMicrotasks(25);

      await vi.advanceTimersByTimeAsync(3500);
      await flushMicrotasks(25);

      const timerPill = root.querySelector<HTMLElement>("#timer-pill");
      expect(timerPill?.dataset["untimed"]).toBe("true");
      expect(root.querySelector("#btn-toggle-pause")).toBeNull();
      expect(root.querySelector("#btn-extend-timer")).toBeNull();

      // Advance 60 seconds without submitting — untimed round must NOT expire!
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks(15);

      const input = root.querySelector<HTMLInputElement>("#inp-guess");
      expect(input).not.toBeNull();
      expect(input?.disabled).toBe(false);

      // Pause / +15s keyboard shortcuts must be no-ops
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyP", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Equal", bubbles: true }));
      await flushMicrotasks(10);
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);

      // Submit human guess -> bots fast-forward and round finalizes to results
      const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess");
      expect(submitBtn).not.toBeNull();
      if (input && submitBtn) {
        input.value = "נועה";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        submitBtn.click();
      }
      await vi.advanceTimersByTimeAsync(1500);
      await flushMicrotasks(30);

      // Should now be on results screen
      expect(root.querySelector("#btn-next-round")).not.toBeNull();

      dispose();
    });

    it("coerces saved roundDurationSec: 0 to 30 when creating a Party room", async () => {
      saveHostSettings({ roundDurationSec: 0 });
      expect(loadHostSettings()?.roundDurationSec).toBe(0);

      const root = document.getElementById("app") as HTMLElement;
      const dispose = mountNamesisApp(root);
      await flushMicrotasks(20);

      const createRoomBtn = root.querySelector<HTMLButtonElement>("#btn-create-room");
      expect(createRoomBtn).not.toBeNull();
      createRoomBtn?.click();
      await flushMicrotasks(25);

      const partyTimerInputs = Array.from(
        root.querySelectorAll<HTMLInputElement>('input[name="lobby-timer"]'),
      );
      expect(partyTimerInputs.map((inp) => inp.value)).toEqual(["20", "30", "45"]);
      expect(partyTimerInputs.find((inp) => inp.value === "30")?.checked).toBe(true);

      dispose();
    });

    it("restores an untimed Solo checkpoint mid-round active without pausing or locking #inp-guess", async () => {
      const room = makeUntimedSoloInputRoom();
      saveSoloCheckpoint({
        version: 1,
        kind: "solo",
        country: "IL",
        savedAt: Date.now(),
        room,
        localPlayerId: "host-UNT01",
        hostNickname: "Player",
        roundRemainingMs: 0,
        completedRoundOutcomes: [],
      });

      const root = document.getElementById("app") as HTMLElement;
      const dispose = mountNamesisApp(root);
      await flushMicrotasks(20);

      const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-solo");
      expect(resumeBtn).not.toBeNull();
      resumeBtn?.click();
      await flushMicrotasks(30);

      const timerPill = root.querySelector<HTMLElement>("#timer-pill");
      expect(timerPill?.dataset["untimed"]).toBe("true");
      const pausedBanner = root.querySelector<HTMLElement>("#paused-banner");
      expect(pausedBanner?.hidden).toBe(true);
      const input = root.querySelector<HTMLInputElement>("#inp-guess");
      expect(input).not.toBeNull();
      expect(input?.disabled).toBe(false);

      dispose();
    });
  });
});
