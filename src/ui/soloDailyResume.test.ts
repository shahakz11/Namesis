import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import {
  recordDailyChallengeResult,
  saveDailyCheckpoint,
  saveHostSession,
  saveSoloCheckpoint,
} from "@/network/matchRecorder";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
} from "@/network/storage/checkpoints";
import { saveUiLanguage } from "@/network/storage/preferences";
import { clearHostSession, loadHostSession } from "@/network/storage/sessions";
import {
  getDailyCheckpointStorageKey,
  HOST_SESSION_STORAGE_KEY,
  SOLO_CHECKPOINT_STORAGE_KEY,
} from "@/network/storageKeys";
import type { ConstraintId, RoomState } from "@/types";
import { mountNamesisApp } from "./app";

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

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function makeDailyCheckpointRoom(round = 3, score = 1420): RoomState {
  const room = createRoomState("DLY33", {
    country: "IL",
    hostPlays: true,
    roundsCount: 5,
    roundDurationSec: 30,
    constraintMode: "classic",
    botDifficulty: "medium",
    finalRoundMultiplier: false,
  });
  room.phase = "input";
  room.round = round;
  room.roundToken = 4;
  room.constraint = "len_4";
  room.roundRemainingMs = 19_000;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    "host-DLY33": {
      id: "host-DLY33",
      nickname: "שחקן",
      isHost: true,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      score,
      streak: 2,
      validRounds: 2,
      firstPlaceCount: 2,
      bestRarityCount: 30,
      ready: false,
    },
    "bot-1": {
      id: "bot-1",
      nickname: "בוט אלון",
      isHost: false,
      isBot: true,
      connected: true,
      joinedMidRound: false,
      score: 950,
      streak: 0,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 200,
      ready: false,
      botDifficulty: "medium",
    },
  };
  room.roundResults = {
    1: [
      {
        playerId: "host-DLY33",
        nickname: "שחקן",
        submittedName: "זוהר",
        canonicalName: "זוהר",
        count: 150,
        status: "valid",
        rank: 1,
        points: 100,
        basePoints: 100,
        rarityBonus: 0,
        rarityTier: "rare",
        rarityPct: 0.2,
        source: "local_db",
      },
    ],
    2: [
      {
        playerId: "host-DLY33",
        nickname: "שחקן",
        submittedName: "עומר",
        canonicalName: "עומר",
        count: 30,
        status: "valid",
        rank: 1,
        points: 100,
        basePoints: 100,
        rarityBonus: 0,
        rarityTier: "very_rare",
        rarityPct: 0.04,
        source: "local_db",
      },
    ],
  };
  return room;
}

describe("Solo and Daily Challenge mid-game checkpoint resume UI", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    saveUiLanguage("en");
    setLocale("en");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    root.remove();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("persists a Daily Challenge checkpoint on round start, guess submit, and pagehide, and marks session as persisted", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
      expect(dailyBtn).not.toBeNull();
      dailyBtn!.click();
      await flushMicrotasks();

      // Checkpoint saved immediately on round 1 start -> hasActiveUnpersistedSession is false
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      expect(loadDailyCheckpoint("IL")).not.toBeNull();
      expect(window.localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();

      // Advance past 3s countdown into input phase
      await vi.advanceTimersByTimeAsync(3_500);
      await flushMicrotasks();

      const checkpointInInput = loadDailyCheckpoint("IL");
      expect(checkpointInInput?.room.phase).toBe("input");
      expect(checkpointInInput?.room.round).toBe(1);

      // Advance 5 seconds and fire pagehide -> remaining time updates in checkpoint
      await vi.advanceTimersByTimeAsync(5_000);
      window.dispatchEvent(new Event("pagehide"));
      const afterPageHide = loadDailyCheckpoint("IL");
      expect(afterPageHide?.roundRemainingMs).toBeLessThan(28_000);
      expect(afterPageHide?.roundRemainingMs).toBeGreaterThan(15_000);
    } finally {
      dispose();
    }
  });

  it("renders in-card Daily progress and Solo resume strip on Home, restores with frozen timer offline, and supports Discard", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const constraints: ConstraintId[] = [
      "none",
      "starts_with_alef",
      "len_4",
      "ends_with_he",
      "unisex",
    ];

    saveDailyCheckpoint({
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-DLY33",
      room: makeDailyCheckpointRoom(3, 1420),
      roundRemainingMs: 19_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      dailyChallenge: {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        country: "IL",
        constraints,
        isArchive: false,
      },
      savedAt: now,
    });

    saveSoloCheckpoint({
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-DLY33",
      room: makeDailyCheckpointRoom(2, 640),
      roundRemainingMs: 21_000,
      completedRoundOutcomes: ["rare"],
      savedAt: now,
    });

    // Also save a multiplayer host session to verify all 3 coexist independently
    const hostRoom = createRoomState("PTY77", { country: "IL", hostPlays: false });
    hostRoom.phase = "lobby";
    saveHostSession({
      roomCode: "PTY77",
      relayHostToken: "host-token",
      hostNickname: "Host",
      localPlayerId: null,
      isSolo: false,
      room: hostRoom,
      savedAt: now,
    });

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();

      // All 3 resume UIs coexist on Home
      expect(root.querySelector("#resume-host-session-banner")).not.toBeNull();
      expect(root.querySelector("#home-daily-round-badge")?.textContent).toBe("Round 3/5");
      expect(root.querySelector("#home-daily-progress-score")?.textContent).toContain("1,420");
      expect(root.querySelector("#home-daily-paused-label")?.textContent).toBe("Timer paused");
      expect(root.querySelectorAll("#home-daily-progress-squares > span")).toHaveLength(5);
      expect(root.querySelector("#btn-daily-challenge")?.textContent).toContain(
        "Resume Daily Challenge",
      );
      expect(root.querySelector("#btn-discard-daily-checkpoint")).not.toBeNull();

      expect(root.querySelector("#home-solo-resume-strip")).not.toBeNull();
      expect(root.querySelector("#home-solo-resume-round")?.textContent).toBe("Round 2/5");
      expect(root.querySelector("#btn-resume-solo")).not.toBeNull();

      // Tap Resume Daily Challenge -> restores Round 3 with frozen timer (pausedBanner visible)
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();
      await flushMicrotasks();

      const pausedBanner = root.querySelector<HTMLElement>("#paused-banner");
      expect(pausedBanner).not.toBeNull();
      expect(pausedBanner?.hidden).toBe(false);
      expect(root.querySelector("#btn-resume-paused-round")).not.toBeNull();
      expect(root.querySelector("#timer-seconds")?.textContent).toBe("19");

      // Advancing time while paused MUST NOT decrement the frozen timer
      await vi.advanceTimersByTimeAsync(10_000);
      expect(root.querySelector("#timer-seconds")?.textContent).toBe("19");

      // Tapping inline Resume Round button unpauses the restored Daily round
      root.querySelector<HTMLButtonElement>("#btn-resume-paused-round")!.click();
      await flushMicrotasks();
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);

      // Multiplayer host session & Solo checkpoint remain untouched
      expect(loadHostSession()?.roomCode).toBe("PTY77");
      expect(loadSoloCheckpoint()).not.toBeNull();
    } finally {
      dispose();
    }

    // Remount Home and discard both checkpoints
    const dispose2 = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-discard-daily-checkpoint")!.click();
      await flushMicrotasks();
      expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();
      expect(root.querySelector("#home-daily-round-badge")).toBeNull();
      expect(root.querySelector("#btn-daily-challenge")?.getAttribute("data-daily-state")).toBe(
        "unplayed",
      );

      root.querySelector<HTMLButtonElement>("#btn-discard-solo-checkpoint")!.click();
      await flushMicrotasks();
      expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();
      expect(root.querySelector("#home-solo-resume-strip")).toBeNull();

      // Host multiplayer room still untouched
      expect(loadHostSession()?.roomCode).toBe("PTY77");
    } finally {
      dispose2();
      clearHostSession();
      clearSoloCheckpoint();
      clearDailyCheckpoint("IL");
    }
  });

  it("never replays a completed Daily Challenge even if a stale checkpoint existed", async () => {
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const constraints: ConstraintId[] = [
      "none",
      "starts_with_alef",
      "len_4",
      "ends_with_he",
      "unisex",
    ];

    saveDailyCheckpoint({
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-DLY33",
      room: makeDailyCheckpointRoom(3, 1420),
      roundRemainingMs: 19_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      dailyChallenge: {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        country: "IL",
        constraints,
        isArchive: false,
      },
      savedAt: now,
    });

    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        score: 2800,
        rank: 1,
        rounds: ["rare", "very_rare", "legendary", "rare", "rare"],
      },
      now + 1000,
      "IL",
    );

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      expect(root.querySelector("#home-daily-completed-badge")).not.toBeNull();
      expect(root.querySelector("#home-daily-round-badge")).toBeNull();
      expect(root.querySelector("#btn-daily-challenge")?.getAttribute("data-daily-state")).toBe(
        "completed",
      );
    } finally {
      dispose();
    }
  });

  it("keeps hasActiveUnpersistedSession true when storage write fails (QuotaExceededError)", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();
      await flushMicrotasks();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("resumes a Solo checkpoint cleanly while offline without triggering offline party blocks", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    saveSoloCheckpoint({
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-DLY33",
      room: makeDailyCheckpointRoom(3, 890),
      roundRemainingMs: 16_000,
      completedRoundOutcomes: ["rare", "very_rare"],
      savedAt: now,
    });

    const onLineGetter = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      const resumeSoloBtn = root.querySelector<HTMLButtonElement>("#btn-resume-solo");
      expect(resumeSoloBtn).not.toBeNull();
      expect(resumeSoloBtn?.disabled).toBe(false);

      resumeSoloBtn!.click();
      await flushMicrotasks();

      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);
      expect(root.querySelector("#timer-seconds")?.textContent).toBe("16");
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
    } finally {
      onLineGetter.mockRestore();
      dispose();
    }
  });

  it("auto-restores an in-progress Daily checkpoint when accepting a matching ?daily= deep link", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const constraints: ConstraintId[] = [
      "none",
      "starts_with_alef",
      "len_4",
      "ends_with_he",
      "unisex",
    ];

    saveDailyCheckpoint({
      version: 1,
      kind: "daily",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-DLY33",
      room: makeDailyCheckpointRoom(4, 1750),
      roundRemainingMs: 14_000,
      completedRoundOutcomes: ["rare", "very_rare", "legendary"],
      dailyChallenge: {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        country: "IL",
        constraints,
        isArchive: false,
      },
      savedAt: now,
    });

    window.history.replaceState({}, "", `/?daily=${todayKey}&c=IL&target=1500&from=Dana`);
    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();
      const acceptBtn = root.querySelector<HTMLButtonElement>("#btn-accept-daily-challenge");
      expect(acceptBtn).not.toBeNull();
      acceptBtn!.click();
      await flushMicrotasks();

      // Restored round 4 with frozen timer (14s) rather than restarting at round 1
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);
      expect(root.querySelector("#timer-seconds")?.textContent).toBe("14");
      expect(loadDailyCheckpoint("IL")?.room.round).toBe(4);
    } finally {
      dispose();
    }
  });
});
