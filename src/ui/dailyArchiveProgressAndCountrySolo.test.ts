// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import {
  recordDailyChallengeResult,
  saveDailyCheckpoint,
  saveSoloCheckpoint,
} from "@/network/matchRecorder";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { saveHomeCountry } from "@/network/storage/preferences";
import {
  getDailyCheckpointStorageKey,
  getSoloCheckpointStorageKey,
  SOLO_CHECKPOINT_STORAGE_KEY,
} from "@/network/storageKeys";
import type { ConstraintId, GameCountry, RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { openDailyHubModal } from "./modals";

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return { default: confettiMock };
});

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(),
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function makeCheckpointRoom(options: {
  country?: GameCountry;
  phase?: RoomState["phase"];
  round?: number;
  score?: number;
}): RoomState {
  const country = options.country ?? "IL";
  const room = createRoomState("K7P2M", {
    country,
    hostPlays: true,
    roundsCount: 5,
    roundDurationSec: 30,
    botDifficulty: "medium",
  });
  room.phase = options.phase ?? "input";
  room.round = options.round ?? 3;
  room.constraint = country === "US" ? "starts_with_a" : "starts_with_alef";
  room.roundRemainingMs = 19_000;
  room.roundTotalDurationMs = 30_000;
  room.isPaused = true;
  room.players = {
    "host-K7P2M": {
      id: "host-K7P2M",
      nickname: "Player",
      isHost: true,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      score: options.score ?? 2400,
      streak: 2,
      validRounds: 2,
      firstPlaceCount: 2,
      bestRarityCount: 42,
      ready: false,
    },
    "bot-1": {
      id: "bot-1",
      nickname: "Bot",
      isHost: false,
      isBot: true,
      connected: true,
      joinedMidRound: false,
      score: 980,
      streak: 0,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 210,
      ready: false,
      botDifficulty: "medium",
    },
  };
  return room;
}

const DAILY_CONSTRAINTS: ConstraintId[] = [
  "none",
  "starts_with_alef",
  "len_4",
  "ends_with_he",
  "unisex",
];

function saveArchiveDailyCheckpoint(options: {
  dateKey: string;
  country?: GameCountry;
  phase?: RoomState["phase"];
  round?: number;
  score?: number;
  now?: number;
}): void {
  const country = options.country ?? "IL";
  const now = options.now ?? Date.now();
  saveDailyCheckpoint({
    version: 1,
    kind: "daily",
    country,
    hostNickname: "Player",
    localPlayerId: "host-K7P2M",
    room: makeCheckpointRoom({
      country,
      phase: options.phase ?? "input",
      round: options.round ?? 3,
      score: options.score ?? 2400,
    }),
    roundRemainingMs: 19_000,
    completedRoundOutcomes: ["rare", "very_rare"],
    dailyChallenge: {
      dateKey: options.dateKey,
      puzzleNumber: getDailyPuzzleNumber(options.dateKey),
      country,
      constraints: DAILY_CONSTRAINTS,
      isArchive: true,
    },
    savedAt: now,
  });
}

describe("Daily Hub Archive progress, overwrite confirmation guard, and country-scoped Solo checkpoints", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("en", { persist: false });
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    clearDailyCheckpoint("IL");
    clearDailyCheckpoint("US");
    clearSoloCheckpoint("IL");
    clearSoloCheckpoint("US");
    resetI18nForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root.remove();
    vi.restoreAllMocks();
  });

  it("marks paused archive day In Progress in Daily Hub calendar and shows Resume bar in EN (LTR) and HE (RTL)", async () => {
    const now = Date.parse("2026-01-10T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);

    for (const locale of ["en", "he"] as const) {
      window.localStorage.clear();
      await setLocale(locale, { persist: false });
      saveArchiveDailyCheckpoint({ dateKey: "2026-01-08", round: 3, score: 2400, now });

      const storage = loadDailyChallengeState(now, "IL");
      const onPlayDate = vi.fn();
      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-01-10",
        storage,
        initialTab: "archive",
        onPlayDate,
        onViewResult: vi.fn(),
      });

      try {
        const dialog = handle.element;
        const inProgressTile = dialog.querySelector<HTMLButtonElement>(
          'button[data-date-key="2026-01-08"]',
        )!;
        expect(inProgressTile).not.toBeNull();
        expect(inProgressTile.dataset["archiveStatus"]).toBe("in_progress");
        expect(inProgressTile.className).toContain("namesis-in-progress-tile");
        expect(inProgressTile.textContent).toContain(t("modals.daily.inProgress"));
        expect(inProgressTile.getAttribute("aria-label")).toContain(t("modals.daily.inProgress"));
        expect(inProgressTile.getAttribute("aria-label")).toContain("2,400");

        // Play Next Unplayed is demoted to secondary styling while a checkpoint is active
        const playNextBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-play-next")!;
        expect(playNextBtn.className).toContain("border-amber-400/45");
        expect(playNextBtn.className).not.toContain("bg-amber-400 ");

        // Selecting the in-progress tile updates bottom bar with In Progress badge, round/score, and emerald Resume button
        inProgressTile.click();
        expect(dialog.querySelector("#daily-archive-in-progress-badge")?.textContent).toBe(
          t("modals.daily.inProgress"),
        );
        const metaText = dialog.querySelector("#daily-archive-in-progress-meta")?.textContent ?? "";
        expect(metaText).toContain("3/5");
        expect(metaText).toContain("2,400");

        const actionBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-action-btn")!;
        expect(actionBtn.dataset["action"]).toBe("resume");
        expect(actionBtn.textContent).toContain(t("modals.daily.resume"));
        expect(actionBtn.className).toContain("bg-emerald-400");

        // Clicking Resume dispatches onPlayDate with the paused date without overwrite prompt
        actionBtn.click();
        expect(onPlayDate).toHaveBeenCalledWith("2026-01-08");
        expect(root.querySelector("#modal-daily-overwrite-confirm")).toBeNull();
      } finally {
        handle.close();
      }
    }
  });

  it("prompts before overwriting an active Daily checkpoint on Play Next Unplayed and other day launches", async () => {
    const now = Date.parse("2026-01-10T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);

    saveArchiveDailyCheckpoint({ dateKey: "2026-01-08", round: 3, score: 2400, now });
    const storage = loadDailyChallengeState(now, "IL");
    const onPlayDate = vi.fn();

    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-01-10",
      storage,
      initialTab: "archive",
      onPlayDate,
      onViewResult: vi.fn(),
    });

    try {
      const dialog = handle.element;
      // Play Next Unplayed targets 2026-01-10 (differs from 2026-01-08) -> opens overwrite confirm
      dialog.querySelector<HTMLButtonElement>("#daily-archive-play-next")!.click();
      expect(onPlayDate).not.toHaveBeenCalled();

      const confirmDialog = root.querySelector<HTMLDialogElement>("#modal-daily-overwrite-confirm");
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog?.getAttribute("role")).toBe("alertdialog");

      // Cancel preserves checkpoint and does not launch
      confirmDialog!.querySelector<HTMLButtonElement>("#btn-daily-overwrite-cancel")!.click();
      expect(root.querySelector("#modal-daily-overwrite-confirm")).toBeNull();
      expect(onPlayDate).not.toHaveBeenCalled();
      expect(loadDailyCheckpoint("IL", now)).not.toBeNull();

      // Selecting another unplayed day (2026-01-09) and clicking Play also triggers guard
      dialog.querySelector<HTMLButtonElement>('button[data-date-key="2026-01-09"]')!.click();
      dialog.querySelector<HTMLButtonElement>("#daily-archive-action-btn")!.click();
      const confirm2 = root.querySelector<HTMLDialogElement>("#modal-daily-overwrite-confirm")!;
      expect(confirm2).not.toBeNull();

      // Choosing Resume launches the saved checkpoint (2026-01-08) without clearing it
      confirm2.querySelector<HTMLButtonElement>("#btn-daily-overwrite-resume")!.click();
      expect(onPlayDate).toHaveBeenCalledWith("2026-01-08");
      expect(loadDailyCheckpoint("IL", now)).not.toBeNull();
    } finally {
      handle.close();
    }

    // Re-open and confirm replacing -> clears old checkpoint and launches the new date
    const onPlayDate2 = vi.fn();
    const handle2 = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-01-10",
      storage,
      initialTab: "archive",
      onPlayDate: onPlayDate2,
      onViewResult: vi.fn(),
    });
    try {
      handle2.element.querySelector<HTMLButtonElement>("#daily-archive-play-next")!.click();
      const confirm3 = root.querySelector<HTMLDialogElement>("#modal-daily-overwrite-confirm")!;
      confirm3.querySelector<HTMLButtonElement>("#btn-daily-overwrite-replace")!.click();
      expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();
      expect(onPlayDate2).toHaveBeenCalledWith("2026-01-10");
    } finally {
      handle2.close();
    }
  });

  it("surfaces a saved archive Daily checkpoint on Home even when today's Daily is completed", async () => {
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const archiveKey = "2026-01-05";

    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        score: 3100,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "rare", "familiar"],
      },
      now,
      "IL",
    );
    saveArchiveDailyCheckpoint({
      dateKey: archiveKey,
      country: "IL",
      phase: "results",
      round: 4,
      score: 1850,
      now,
    });

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();

      const dailyCard = root.querySelector<HTMLElement>("#home-daily-card")!;
      expect(dailyCard.dataset["dailyCompleted"]).toBe("true");
      expect(dailyCard.dataset["dailyArchiveInProgress"]).toBe("true");

      const archiveStrip = root.querySelector<HTMLElement>("#home-daily-archive-resume-strip");
      expect(archiveStrip).not.toBeNull();
      expect(archiveStrip?.dataset["archiveDateKey"]).toBe(archiveKey);
      expect(root.querySelector("#home-daily-archive-round-badge")?.textContent).toBe("Round 4/5");
      expect(root.querySelector("#home-daily-archive-score")?.textContent).toContain("1,850");
      expect(root.querySelector("#home-daily-archive-paused-label")?.textContent).toBe(
        t("home.checkpointPausedResults"),
      );
      expect(root.querySelector("#btn-resume-archive-daily")).not.toBeNull();

      // Discarding clears the checkpoint and removes the archive strip
      root.querySelector<HTMLButtonElement>("#btn-discard-archive-daily-checkpoint")!.click();
      await flushMicrotasks();
      expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).toBeNull();
      expect(root.querySelector("#home-daily-archive-resume-strip")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("isolates Solo checkpoints per country on Home, renders country badges, and migrates legacy global key", async () => {
    const now = Date.now();
    const legacyIlSolo: SavedSoloDailyCheckpoint = {
      version: 1,
      kind: "solo",
      country: "IL",
      hostNickname: "Player",
      localPlayerId: "host-K7P2M",
      room: makeCheckpointRoom({ country: "IL", phase: "countdown", round: 2, score: 750 }),
      roundRemainingMs: 25_000,
      completedRoundOutcomes: ["rare"],
      savedAt: now,
    };
    window.localStorage.setItem(SOLO_CHECKPOINT_STORAGE_KEY, JSON.stringify(legacyIlSolo));
    saveHomeCountry("US");

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();

      // While USA is selected, legacy IL checkpoint is migrated to IL's key and hidden on USA Home
      expect(root.querySelector("#home-solo-resume-strip")).toBeNull();
      expect(window.localStorage.getItem(SOLO_CHECKPOINT_STORAGE_KEY)).toBeNull();
      expect(window.localStorage.getItem(getSoloCheckpointStorageKey("IL"))).not.toBeNull();

      // Switch to Israel -> IL Solo checkpoint appears with Israel badge and countdown pause text
      root.querySelector<HTMLButtonElement>("#btn-home-country-IL")!.click();
      await flushMicrotasks();

      const ilStrip = root.querySelector<HTMLElement>("#home-solo-resume-strip");
      expect(ilStrip).not.toBeNull();
      expect(ilStrip?.dataset["soloCountry"]).toBe("IL");
      expect(root.querySelector("#home-solo-resume-country-badge")?.textContent).toContain(
        "Israel",
      );
      expect(root.querySelector("#home-solo-paused-label")?.textContent).toBe(
        t("home.checkpointPausedCountdown"),
      );

      // Save a separate USA Solo checkpoint -> switching to USA shows USA badge & finalizing text
      saveSoloCheckpoint({
        version: 1,
        kind: "solo",
        country: "US",
        hostNickname: "Player",
        localPlayerId: "host-K7P2M",
        room: makeCheckpointRoom({ country: "US", phase: "finalizing", round: 4, score: 1990 }),
        roundRemainingMs: 0,
        completedRoundOutcomes: ["legendary", "rare", "very_rare"],
        savedAt: now,
      });

      root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();
      await flushMicrotasks();

      const usStrip = root.querySelector<HTMLElement>("#home-solo-resume-strip");
      expect(usStrip).not.toBeNull();
      expect(usStrip?.dataset["soloCountry"]).toBe("US");
      expect(root.querySelector("#home-solo-resume-country-badge")?.textContent).toContain("USA");
      expect(root.querySelector("#home-solo-paused-label")?.textContent).toBe(
        t("home.checkpointPausedFinalizing"),
      );

      // Discarding USA Solo leaves IL Solo completely intact
      root.querySelector<HTMLButtonElement>("#btn-discard-solo-checkpoint")!.click();
      await flushMicrotasks();
      expect(loadSoloCheckpoint("US", now)).toBeNull();
      expect(loadSoloCheckpoint("IL", now)).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("shows phase-accurate pause status copy across countdown, input, finalizing, and results phases in EN and HE", async () => {
    const now = Date.now();
    const todayKey = getDailyDateKey(new Date(now), "IL");
    const phases = [
      { phase: "countdown", key: "home.checkpointPausedCountdown" },
      { phase: "input", key: "home.dailyTimerPaused" },
      { phase: "finalizing", key: "home.checkpointPausedFinalizing" },
      { phase: "results", key: "home.checkpointPausedResults" },
    ] as const;

    for (const locale of ["en", "he"] as const) {
      await setLocale(locale, { persist: false });
      for (const { phase, key } of phases) {
        saveDailyCheckpoint({
          version: 1,
          kind: "daily",
          country: "IL",
          hostNickname: "Player",
          localPlayerId: "host-K7P2M",
          room: makeCheckpointRoom({ country: "IL", phase, round: 2, score: 500 }),
          roundRemainingMs: 15_000,
          completedRoundOutcomes: ["rare"],
          dailyChallenge: {
            dateKey: todayKey,
            puzzleNumber: getDailyPuzzleNumber(todayKey),
            country: "IL",
            constraints: DAILY_CONSTRAINTS,
            isArchive: false,
          },
          savedAt: now,
        });
        saveSoloCheckpoint({
          version: 1,
          kind: "solo",
          country: "IL",
          hostNickname: "Player",
          localPlayerId: "host-K7P2M",
          room: makeCheckpointRoom({ country: "IL", phase, round: 2, score: 500 }),
          roundRemainingMs: 15_000,
          completedRoundOutcomes: ["rare"],
          savedAt: now,
        });

        const dispose = mountNamesisApp(root);
        try {
          await flushMicrotasks();
          expect(root.querySelector("#home-daily-paused-label")?.textContent).toBe(t(key));
          expect(root.querySelector("#home-solo-paused-label")?.textContent).toBe(t(key));
        } finally {
          dispose();
        }
      }
    }
  });

  it("prompts before overwriting a paused archive Daily checkpoint when starting today's Daily from Home", async () => {
    const now = Date.now();
    const archiveKey = "2026-01-05";

    saveArchiveDailyCheckpoint({
      dateKey: archiveKey,
      country: "IL",
      phase: "input",
      round: 3,
      score: 1600,
      now,
    });

    const dispose = mountNamesisApp(root);
    try {
      await flushMicrotasks();

      // Clicking "Play Daily Challenge" for today must prompt before overwriting the paused archive run
      const playTodayBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!;
      playTodayBtn.click();
      await flushMicrotasks();

      const confirmDialog = root.querySelector<HTMLDialogElement>("#modal-daily-overwrite-confirm");
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog?.getAttribute("role")).toBe("alertdialog");

      // Cancelling preserves the saved archive checkpoint and keeps user on Home
      confirmDialog?.querySelector<HTMLButtonElement>("#btn-daily-overwrite-cancel")?.click();
      await flushMicrotasks();

      expect(root.querySelector("#modal-daily-overwrite-confirm")).toBeNull();
      expect(window.localStorage.getItem(getDailyCheckpointStorageKey("IL"))).not.toBeNull();
      expect(root.querySelector("#home-daily-archive-resume-strip")).not.toBeNull();
    } finally {
      dispose();
    }
  });
});
