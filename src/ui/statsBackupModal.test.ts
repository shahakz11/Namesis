/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import { saveDailyChallengeState, saveSoloCareerStats } from "@/network/matchRecorder";
import {
  collectLocalStatsBackup,
  encodeTransferCode,
  serializeBackupJson,
} from "@/network/statsBackup";
import {
  createEmptyDailyChallengeStorage,
  type DailyChallengeStorage,
  loadDailyChallengeState,
} from "@/network/storage";
import type { RoomState } from "@/types";
import { openDailyHubModal, openStatsBackupModal } from "./modals";
import { createPodiumScreen } from "./screens/podium";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function makePopulatedDailyStorage(): DailyChallengeStorage {
  return {
    version: 1,
    currentStreak: 2,
    bestStreak: 3,
    lastCompletedDateKey: "2026-04-12",
    updatedAt: 1_775_000_000_000,
    history: {
      "2026-04-11": {
        dateKey: "2026-04-11",
        puzzleNumber: 101,
        score: 310,
        rank: 1,
        rounds: ["rare", "very_rare", "rare", "familiar", "legendary"],
        completedAt: 1_774_900_000_000,
      },
      "2026-04-12": {
        dateKey: "2026-04-12",
        puzzleNumber: 102,
        score: 370,
        rank: 1,
        rounds: ["legendary", "rare", "very_rare", "rare", "familiar"],
        completedAt: 1_775_000_000_000,
      },
    },
  };
}

function makeMinimalRoom(): RoomState {
  const room = createRoomState("SOLO", { roundsCount: 3 });
  room.phase = "podium";
  room.players = {
    p1: {
      id: "p1",
      nickname: "Player",
      isHost: true,
      isBot: false,
      connected: true,
      score: 250,
      ready: false,
      joinedMidRound: false,
      streak: 0,
      validRounds: 3,
      firstPlaceCount: 1,
      bestRarityCount: 12,
    },
  };
  return room;
}

describe("Backup & Transfer modal and triggers", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    window.localStorage.clear();
    await setLocale("en");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders Backup & Transfer trigger in both empty and populated Daily Hub Stats tab", () => {
    const emptyHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-04-12",
      storage: createEmptyDailyChallengeStorage(),
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    const emptyBtn = emptyHandle.element.querySelector<HTMLButtonElement>("#btn-daily-hub-backup");
    expect(emptyBtn).not.toBeNull();
    expect(emptyBtn?.textContent).toContain("Backup & Transfer");
    emptyHandle.close();

    const populatedHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-04-12",
      storage: makePopulatedDailyStorage(),
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });
    const populatedBtn =
      populatedHandle.element.querySelector<HTMLButtonElement>("#btn-daily-hub-backup");
    expect(populatedBtn).not.toBeNull();
    expect(populatedBtn?.textContent).toContain("Backup & Transfer");
    populatedHandle.close();
  });

  it("copies transfer code, validates invalid input without mutating storage, previews and restores valid code", async () => {
    // Generate a valid transfer code from populated stats
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    saveSoloCareerStats(
      {
        version: 1,
        gamesPlayed: 5,
        wins: 3,
        currentStreak: 1,
        bestStreak: 2,
        bestScore: 340,
        rarestName: null,
        updatedAt: 1_775_000_000_000,
      },
      "IL",
    );
    const validCode = await encodeTransferCode(collectLocalStatsBackup());

    // Clear storage to simulate fresh browser
    window.localStorage.clear();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onRestored = vi.fn();
    const handle = openStatsBackupModal(root, { onRestored });
    await flushMicrotasks();

    // Copy button enabled once code generated
    const copyBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-copy-code")!;
    expect(copyBtn.disabled).toBe(false);
    copyBtn.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyBtn.textContent).toContain("Copied!");

    // Invalid code shows inline alert and leaves storage untouched
    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;

    input.value = "NOT-A-VALID-CODE";
    previewBtn.click();
    await flushMicrotasks();
    expect(errorBanner.hidden).toBe(false);
    expect(loadDailyChallengeState(undefined, "IL").history).toEqual({});

    // Toggle Replace All mode via keyboard and click
    const replaceBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-mode-replace")!;
    replaceBtn.click();
    expect(replaceBtn.getAttribute("aria-checked")).toBe("true");

    // Paste valid code -> preview shows summary counts before writing
    input.value = validCode;
    previewBtn.click();
    await flushMicrotasks();

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    expect(previewCard.hidden).toBe(false);
    expect(handle.element.querySelector("#backup-preview-daily-count")?.textContent?.trim()).toBe(
      "2",
    );
    expect(handle.element.querySelector("#backup-preview-best-streak")?.textContent?.trim()).toBe(
      "3",
    );
    expect(handle.element.querySelector("#backup-preview-solo-games")?.textContent?.trim()).toBe(
      "5",
    );
    // Still not written before Confirm Restore!
    expect(loadDailyChallengeState(undefined, "IL").history).toEqual({});

    // Confirm Restore writes to localStorage and fires onRestored
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    confirmBtn.click();
    await flushMicrotasks();

    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(Object.keys(loadDailyChallengeState(undefined, "IL").history)).toHaveLength(2);
    handle.close();
  });

  it("supports JSON file import preview and Hebrew RTL localization", async () => {
    await setLocale("he");
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const jsonText = serializeBackupJson(collectLocalStatsBackup());
    window.localStorage.clear();

    const handle = openStatsBackupModal(root, {});
    await flushMicrotasks();

    expect(handle.element.querySelector("#stats-backup-modal-title")?.textContent).toBe(
      "גיבוי והעברה",
    );

    const fileInput = handle.element.querySelector<HTMLInputElement>("#backup-import-file-input")!;
    const mockFile = {
      text: vi.fn().mockResolvedValue(jsonText),
    };
    Object.defineProperty(fileInput, "files", {
      value: [mockFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    expect(previewCard.hidden).toBe(false);
    expect(handle.element.querySelector("#backup-preview-daily-count")?.textContent?.trim()).toBe(
      "2",
    );
    handle.close();
  });

  it("shows iOS storage isolation hint and Backup & Transfer button only for ios-safari on Podium", () => {
    const onOpenBackup = vi.fn();
    const view = createPodiumScreen(
      makeMinimalRoom(),
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onInstallClick: vi.fn(),
        onDismissInstallPrompt: vi.fn(),
        onOpenBackup,
      },
      {
        soloMode: true,
        locale: "en",
        installMode: "ios-safari",
        showInstallPrompt: true,
        suppressCelebration: true,
      },
    );
    root.appendChild(view.element);

    const hint = view.element.querySelector<HTMLElement>("#podium-ios-storage-hint");
    const backupBtn = view.element.querySelector<HTMLButtonElement>("#btn-podium-ios-backup");
    expect(hint?.hidden).toBe(false);
    expect(hint?.textContent).toContain("separate storage");
    expect(backupBtn?.hidden).toBe(false);

    backupBtn?.click();
    expect(onOpenBackup).toHaveBeenCalledTimes(1);

    // Switching to native install mode hides the iOS-specific storage hint and backup link
    view.setInstallPromptState("native", true);
    expect(hint?.hidden).toBe(true);
    expect(backupBtn?.hidden).toBe(true);

    view.dispose?.();
  });
});
