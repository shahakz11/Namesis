/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import { saveDailyChallengeState, saveSoloCareerStats } from "@/network/matchRecorder";
import * as statsBackup from "@/network/statsBackup";
import {
  BACKUP_TRANSFER_CODE_PREFIX,
  collectLocalStatsBackup,
  encodeTransferCode,
  MAX_BACKUP_PAYLOAD_BYTES,
  serializeBackupJson,
} from "@/network/statsBackup";
import {
  createEmptyDailyChallengeStorage,
  type DailyChallengeStorage,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import type { RoomState } from "@/types";
import * as announcer from "./announcer";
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
    streakFreezes: 0,
    streakFreezeProgress: 0,
    frozenDateKeys: [],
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

  it("lazily opens Backup & Transfer from Daily Hub fallback and returns to Daily Hub on back", async () => {
    const hubHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-04-12",
      storage: makePopulatedDailyStorage(),
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const backupBtn = hubHandle.element.querySelector<HTMLButtonElement>("#btn-daily-hub-backup")!;
    backupBtn.click();
    // Repeated click while loading is ignored and does not open duplicate modals
    backupBtn.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#stats-backup-modal")).not.toBeNull();
    });
    expect(root.querySelectorAll("#stats-backup-modal")).toHaveLength(1);
    expect(root.querySelector("#daily-hub-modal")).toBeNull();

    const backBtn = root.querySelector<HTMLButtonElement>("#btn-backup-back")!;
    expect(backBtn).not.toBeNull();
    backBtn.click();

    expect(root.querySelector("#stats-backup-modal")).toBeNull();
    const reopenedHub = root.querySelector<HTMLElement>("#daily-hub-modal");
    expect(reopenedHub).not.toBeNull();
    reopenedHub?.querySelector<HTMLButtonElement>("button[aria-label]")?.click();
  });

  it("invokes provided options.onOpenBackup immediately without running Daily Hub fallback", async () => {
    const onOpenBackup = vi.fn();
    const hubHandle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-04-12",
      storage: makePopulatedDailyStorage(),
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
      onOpenBackup,
    });

    const backupBtn = hubHandle.element.querySelector<HTMLButtonElement>("#btn-daily-hub-backup")!;
    backupBtn.click();

    expect(onOpenBackup).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(root.querySelector("#stats-backup-modal")).toBeNull();
    expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    hubHandle.close();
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

    // Copy button enabled once code generated
    const copyBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-copy-code")!;
    await vi.waitFor(() => {
      expect(copyBtn.disabled).toBe(false);
    });
    copyBtn.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(copyBtn.textContent).toContain("Copied!");
    });

    // Invalid code shows inline alert and leaves storage untouched
    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;

    input.value = "NOT-A-VALID-CODE";
    previewBtn.click();
    await vi.waitFor(() => {
      expect(errorBanner.hidden).toBe(false);
    });
    expect(loadDailyChallengeState(undefined, "IL").history).toEqual({});

    // Paste valid code -> preview shows summary counts before writing and defaults to Merge
    input.value = validCode;
    previewBtn.click();

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    const modeGroup = handle.element.querySelector<HTMLElement>("#backup-mode-group")!;
    const mergeBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-mode-merge")!;
    const replaceBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-mode-replace")!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const replaceWarning = handle.element.querySelector<HTMLElement>("#backup-replace-warning")!;

    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    expect(previewCard.contains(modeGroup)).toBe(true);
    expect(mergeBtn.getAttribute("aria-checked")).toBe("true");
    expect(replaceBtn.getAttribute("aria-checked")).toBe("false");
    expect(replaceWarning.hidden).toBe(true);
    expect(confirmBtn.textContent).toBe("Merge & Restore");

    expect(handle.element.querySelector("#backup-preview-daily-count")?.textContent?.trim()).toBe(
      "2",
    );
    expect(handle.element.querySelector("#backup-preview-best-streak")?.textContent?.trim()).toBe(
      "3",
    );
    expect(handle.element.querySelector("#backup-preview-solo-games")?.textContent?.trim()).toBe(
      "5",
    );

    // Toggle Replace All mode inside preview card
    replaceBtn.click();
    expect(replaceBtn.getAttribute("aria-checked")).toBe("true");
    expect(replaceWarning.hidden).toBe(false);
    expect(confirmBtn.textContent).toBe("Replace All Stats");
    // Still not written before confirming restore!
    expect(loadDailyChallengeState(undefined, "IL").history).toEqual({});

    // Confirm Restore writes to localStorage and fires onRestored
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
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

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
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

  it("keeps modal open, preserves input, and skips onRestored when storage writes fail with QuotaExceededError", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    window.localStorage.clear();

    const onRestored = vi.fn();
    const onNotify = vi.fn();
    const handle = openStatsBackupModal(root, { onRestored, onNotify });
    await flushMicrotasks();

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;
    const successBanner = handle.element.querySelector<HTMLElement>("#backup-success-banner")!;
    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;

    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    confirmBtn.click();
    await flushMicrotasks();

    expect(handle.element.isConnected).toBe(true);
    expect(input.value).toBe(validCode);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(errorBanner.textContent).toContain("browser storage is full or blocked");
    expect(successBanner.hidden).toBe(true);
    expect(onRestored).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
    handle.close();
  });

  it("displays storage-unavailable error and skips onRestored when localStorage is blocked", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    window.localStorage.clear();

    const onRestored = vi.fn();
    const handle = openStatsBackupModal(root, { onRestored });
    await flushMicrotasks();

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });

    const localStorageDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });

    try {
      confirmBtn.click();
      await flushMicrotasks();

      expect(handle.element.isConnected).toBe(true);
      expect(input.value).toBe(validCode);
      expect(errorBanner.hidden).toBe(false);
      expect(errorBanner.textContent).toContain("Browser storage is unavailable");
      expect(onRestored).not.toHaveBeenCalled();
    } finally {
      if (localStorageDesc) {
        Object.defineProperty(window, "localStorage", localStorageDesc);
      }
      handle.close();
    }
  });

  it("shows partial-restore warning, preserves input, and passes partial status to onRestored", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    saveSoloCareerStats(
      {
        version: 1,
        gamesPlayed: 4,
        wins: 2,
        currentStreak: 1,
        bestStreak: 2,
        bestScore: 300,
        rarestName: null,
        updatedAt: 1_775_000_000_000,
      },
      "IL",
    );
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    window.localStorage.clear();

    const onRestored = vi.fn();
    const handle = openStatsBackupModal(root, { onRestored });
    await flushMicrotasks();

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;
    const successBanner = handle.element.querySelector<HTMLElement>("#backup-success-banner")!;

    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });

    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.includes("solo_career_stats")) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      origSetItem.call(this, key, value);
    });

    confirmBtn.click();
    await flushMicrotasks();

    expect(handle.element.isConnected).toBe(true);
    expect(input.value).toBe(validCode);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.textContent).toContain("Some stats were saved");
    expect(successBanner.hidden).toBe(true);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(onRestored.mock.calls[0]?.[1]).toBe("partial");
    handle.close();
  });

  it("rejects oversized JSON files before calling file.text()", async () => {
    const handle = openStatsBackupModal(root, {});
    await flushMicrotasks();

    const fileInput = handle.element.querySelector<HTMLInputElement>("#backup-import-file-input")!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;
    const mockFile = {
      size: MAX_BACKUP_PAYLOAD_BYTES + 1,
      text: vi.fn().mockResolvedValue("{}"),
    };
    Object.defineProperty(fileInput, "files", {
      value: [mockFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    expect(mockFile.text).not.toHaveBeenCalled();
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.textContent).toContain("512 KB");
    handle.close();
  });

  it("drops stale out-of-order async previews when a newer preview completes first", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const firstJson = serializeBackupJson(collectLocalStatsBackup());
    window.localStorage.clear();

    const handle = openStatsBackupModal(root, {});
    await flushMicrotasks();

    const fileInput = handle.element.querySelector<HTMLInputElement>("#backup-import-file-input")!;
    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;

    let resolveFirstFile!: (value: string) => void;
    const firstFilePromise = new Promise<string>((resolve) => {
      resolveFirstFile = resolve;
    });
    const slowFile = {
      size: firstJson.length,
      text: vi.fn().mockReturnValue(firstFilePromise),
    };
    Object.defineProperty(fileInput, "files", {
      value: [slowFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event("change"));

    // Trigger a second preview (invalid prefix) while the first file read is still pending
    input.value = "BAD-PREFIX";
    previewBtn.click();
    await flushMicrotasks();

    expect(errorBanner.hidden).toBe(false);
    expect(previewCard.hidden).toBe(true);

    // Now resolve the stale first file read — it must be ignored
    resolveFirstFile(firstJson);
    await flushMicrotasks();

    expect(previewCard.hidden).toBe(true);
    expect(errorBanner.hidden).toBe(false);
    handle.close();
  });

  it("syncs RTL dir attributes and isolates NMS1- prefix in Hebrew locale", async () => {
    await setLocale("he");
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    window.localStorage.clear();

    let resolveInitialCode!: (code: string) => void;
    const encodeSpy = vi.spyOn(statsBackup, "encodeTransferCode").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveInitialCode = resolve;
        }),
    );

    const handle = openStatsBackupModal(root, {});
    const codeValueEl = handle.element.querySelector<HTMLElement>("#backup-transfer-code-value")!;
    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const errorTextEl = handle.element.querySelector<HTMLElement>("#backup-error-text")!;

    // While generating Hebrew loading copy, transfer code value is RTL
    expect(codeValueEl.dir).toBe("rtl");
    // Empty restore input starts RTL for Hebrew placeholder
    expect(input.dir).toBe("rtl");

    // Once code resolves, transfer code value switches to LTR
    resolveInitialCode(validCode);
    await flushMicrotasks();
    expect(codeValueEl.dir).toBe("ltr");
    expect(codeValueEl.textContent).toBe(validCode);

    // Typing switches restore input to LTR; clearing reverts to RTL
    input.value = "BAD-CODE";
    input.dispatchEvent(new Event("input"));
    expect(input.dir).toBe("ltr");

    // Invalid prefix error wraps NMS1- inside <bdi dir="ltr"> while preserving textContent
    previewBtn.click();
    await flushMicrotasks();
    const bdi = errorTextEl.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi?.getAttribute("dir")).toBe("ltr");
    expect(bdi?.textContent).toBe(BACKUP_TRANSFER_CODE_PREFIX);
    expect(errorTextEl.textContent).toContain(BACKUP_TRANSFER_CODE_PREFIX);

    // Clearing input reverts to RTL and a non-prefix error replaces prior <bdi> cleanly
    input.value = "";
    input.dispatchEvent(new Event("input"));
    expect(input.dir).toBe("rtl");
    previewBtn.click();
    await flushMicrotasks();
    expect(errorTextEl.querySelector("bdi")).toBeNull();

    // Successful restore clears input programmatically and reverts dir to RTL; encoding error reverts codeValueEl to RTL
    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    encodeSpy.mockRejectedValueOnce(new Error("too large"));
    input.value = validCode;
    input.dispatchEvent(new Event("input"));
    expect(input.dir).toBe("ltr");
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(input.value).toBe("");
      expect(input.dir).toBe("rtl");
      expect(codeValueEl.dir).toBe("rtl");
    });
    handle.close();
  });

  it("links #backup-error-banner to #backup-restore-code-input on decode errors, returns focus, clears on edit, and isolates non-input errors", async () => {
    const handle = openStatsBackupModal(root, {});

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const copyBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-copy-code")!;
    await vi.waitFor(() => {
      expect(copyBtn.disabled).toBe(false);
    });
    const fileInput = handle.element.querySelector<HTMLInputElement>("#backup-import-file-input")!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;

    // Preserve unrelated aria-describedby tokens when linking and clearing errors
    input.setAttribute("aria-describedby", "custom-hint");
    previewBtn.focus();
    input.value = "";
    previewBtn.click();
    await flushMicrotasks();

    expect(errorBanner.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("custom-hint backup-error-banner");
    expect(document.activeElement).toBe(input);

    // Editing input hides banner and removes only the error token
    input.value = "N";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(errorBanner.hidden).toBe(true);
    expect(errorBanner.textContent?.trim()).toBe("");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe("custom-hint");

    // Without unrelated tokens, clearing removes aria-describedby completely
    input.removeAttribute("aria-describedby");
    previewBtn.focus();
    input.value = "INVALID-CODE";
    previewBtn.click();
    await flushMicrotasks();

    expect(errorBanner.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("backup-error-banner");
    expect(document.activeElement).toBe(input);

    input.value = "NMS1-";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(errorBanner.hidden).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();

    // Non-input error (clipboard copy failure) shows banner without marking restoreInput invalid
    input.value = "INVALID-CODE";
    previewBtn.click();
    await flushMicrotasks();
    expect(input.getAttribute("aria-invalid")).toBe("true");

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("Clipboard denied")) },
      configurable: true,
    });
    const origExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);
    try {
      copyBtn.click();
      await flushMicrotasks();
    } finally {
      document.execCommand = origExecCommand;
    }

    expect(errorBanner.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();

    // Non-input error (JSON file import failure) shows banner without marking restoreInput invalid
    input.value = "INVALID-CODE";
    previewBtn.click();
    await flushMicrotasks();
    expect(input.getAttribute("aria-invalid")).toBe("true");

    const invalidJsonFile = {
      size: 16,
      text: vi.fn().mockResolvedValue("{bad-json"),
    };
    Object.defineProperty(fileInput, "files", {
      value: [invalidJsonFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    expect(errorBanner.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();

    handle.close();
  });

  it("announces errors and restore success once via shared announcer and restores focus when hiding preview card", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    window.localStorage.clear();

    const assertiveSpy = vi.spyOn(announcer, "announceAssertive");
    const politeSpy = vi.spyOn(announcer, "announcePolite");

    const handle = openStatsBackupModal(root, {});

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const copyBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-copy-code")!;
    await vi.waitFor(() => {
      expect(copyBtn.disabled).toBe(false);
    });
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;
    const successBanner = handle.element.querySelector<HTMLElement>("#backup-success-banner")!;

    // Neither visual banner carries raw live-region attributes
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(successBanner.getAttribute("role")).toBeNull();
    expect(successBanner.getAttribute("aria-live")).toBeNull();

    // Invalid code error calls announceAssertive once
    input.value = "INVALID";
    previewBtn.click();
    await vi.waitFor(() => {
      expect(errorBanner.hidden).toBe(false);
    });
    expect(assertiveSpy).toHaveBeenCalledTimes(1);

    // Valid code -> preview focuses confirmRestoreBtn
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    expect(document.activeElement).toBe(confirmBtn);

    // Confirm restore hides previewCard, announces once politely, and transfers focus to restoreInput
    politeSpy.mockClear();
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(true);
      expect(successBanner.hidden).toBe(false);
    });
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);

    // Fallback: if restoreInput is disabled when hiding preview with focus inside previewCard, focus falls back to copyCodeBtn
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(confirmBtn);
    });
    input.disabled = true;
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(true);
    });
    expect(document.activeElement).toBe(copyBtn);
    input.disabled = false;

    // Non-stealing: hiding preview when focus is outside previewCard must not move focus
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    copyBtn.focus();
    expect(document.activeElement).toBe(copyBtn);
    // Clicking previewBtn while focus is outside previewCard hides preview before decoding; keep focus on previewBtn
    input.value = validCode;
    previewBtn.focus();
    const origDecode = statsBackup.decodeTransferCode;
    let resolveDecode!: (value: Awaited<ReturnType<typeof origDecode>>) => void;
    vi.spyOn(statsBackup, "decodeTransferCode").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDecode = resolve;
        }),
    );
    previewBtn.click();
    expect(previewCard.hidden).toBe(true);
    expect(document.activeElement).toBe(previewBtn);
    resolveDecode({ ok: false, errorCode: "invalid_code" });
    await flushMicrotasks();

    handle.close();
  });

  it("mounts mode selector inside previewCard, resets to Merge on each preview, toggles danger safeguards with keyboard nav, uses sans placeholder, and pins footer note", async () => {
    saveDailyChallengeState(makePopulatedDailyStorage(), "IL");
    const validCode = await encodeTransferCode(collectLocalStatsBackup());
    const validJson = serializeBackupJson(collectLocalStatsBackup());
    window.localStorage.clear();

    const handle = openStatsBackupModal(root, {});
    await flushMicrotasks();

    const transferCard = handle.element.querySelector<HTMLElement>(
      '[data-purpose="transfer-code-card"]',
    )!;
    const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    const modeGroup = handle.element.querySelector<HTMLElement>("#backup-mode-group")!;
    const mergeBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-mode-merge")!;
    const replaceBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-mode-replace")!;
    const badge = handle.element.querySelector<HTMLElement>("#backup-preview-mode-badge")!;
    const replaceWarning = handle.element.querySelector<HTMLElement>("#backup-replace-warning")!;
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const cancelBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-cancel-preview",
    )!;
    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const fileInput = handle.element.querySelector<HTMLInputElement>("#backup-import-file-input")!;
    const footerNote = handle.element.querySelector<HTMLElement>("#backup-modal-footer-note")!;
    const dialogFooter = handle.element.querySelector<HTMLElement>(".namesis-dialog-footer")!;
    const scrollWrapper = handle.element.querySelector<HTMLElement>(
      ".namesis-dialog-scroll-wrapper",
    )!;

    // Mode group lives inside previewCard, not transferCodeCard
    expect(previewCard.contains(modeGroup)).toBe(true);
    expect(transferCard.contains(modeGroup)).toBe(false);

    // Input keeps font-mono and adds placeholder:font-sans
    expect(input.className).toContain("font-mono");
    expect(input.className).toContain("placeholder:font-sans");

    // Footer note is pinned in dialog footer slot outside the scroll wrapper
    expect(dialogFooter.contains(footerNote)).toBe(true);
    expect(scrollWrapper.contains(footerNote)).toBe(false);

    // Open preview via Transfer Code -> defaults to Merge (amber styling, warning hidden)
    input.value = validCode;
    previewBtn.click();
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    expect(mergeBtn.getAttribute("aria-checked")).toBe("true");
    expect(previewCard.className).toContain("border-amber-400/35");
    expect(badge.className).toContain("text-amber-200");
    expect(replaceWarning.hidden).toBe(true);
    expect(confirmBtn.className).toContain("bg-amber-400");
    expect(confirmBtn.textContent).toBe("Merge & Restore");
    expect(confirmBtn.getAttribute("aria-describedby")).toBeNull();

    // Keyboard navigation: ArrowRight switches to Replace All with rose danger styling
    modeGroup.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(replaceBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(replaceBtn);
    expect(replaceBtn.className).toContain("bg-rose-600");
    expect(previewCard.className).toContain("border-rose-500/45");
    expect(badge.className).toContain("text-rose-200");
    expect(replaceWarning.hidden).toBe(false);
    expect(replaceWarning.textContent).toContain("across all countries");
    expect(confirmBtn.className).toContain("bg-rose-600");
    expect(confirmBtn.textContent).toBe("Replace All Stats");
    expect(confirmBtn.getAttribute("aria-describedby")).toBe("backup-replace-warning");

    // Keyboard navigation: Home returns to Merge, End returns to Replace All
    modeGroup.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(mergeBtn.getAttribute("aria-checked")).toBe("true");
    expect(replaceWarning.hidden).toBe(true);
    expect(confirmBtn.textContent).toBe("Merge & Restore");

    modeGroup.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(replaceBtn.getAttribute("aria-checked")).toBe("true");
    expect(replaceWarning.hidden).toBe(false);

    // Cancel and re-open via JSON import -> activeMode MUST reset to Merge
    cancelBtn.click();
    expect(previewCard.hidden).toBe(true);

    const mockFile = {
      size: validJson.length,
      text: vi.fn().mockResolvedValue(validJson),
    };
    Object.defineProperty(fileInput, "files", {
      value: [mockFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(previewCard.hidden).toBe(false);
    });
    expect(mergeBtn.getAttribute("aria-checked")).toBe("true");
    expect(replaceBtn.getAttribute("aria-checked")).toBe("false");
    expect(replaceWarning.hidden).toBe(true);
    expect(confirmBtn.textContent).toBe("Merge & Restore");
    handle.close();

    // Hebrew RTL parity for Merge & Replace All labels and warning
    await setLocale("he");
    const heHandle = openStatsBackupModal(root, {});
    await flushMicrotasks();
    const heInput = heHandle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const hePreviewBtn = heHandle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const heReplaceBtn = heHandle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-mode-replace",
    )!;
    const heConfirmBtn = heHandle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-confirm-restore",
    )!;
    const heWarning = heHandle.element.querySelector<HTMLElement>("#backup-replace-warning")!;

    const hePreviewCard = heHandle.element.querySelector<HTMLElement>("#backup-preview-card")!;
    heInput.value = validCode;
    hePreviewBtn.click();
    await vi.waitFor(() => {
      expect(hePreviewCard.hidden).toBe(false);
    });
    expect(heConfirmBtn.textContent).toBe("מיזוג ושחזור");
    expect(heWarning.hidden).toBe(true);

    heReplaceBtn.click();
    expect(heConfirmBtn.textContent).toBe("החלף את כל הנתונים");
    expect(heWarning.hidden).toBe(false);
    expect(heWarning.textContent).toContain("בכל המדינות");
    heHandle.close();
  });
});
