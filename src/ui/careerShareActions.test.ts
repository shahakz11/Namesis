import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import {
  createEmptyDailyChallengeStorage,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import { getActiveAnnouncerElement } from "./announcer";
import { createSoloCareerStrip } from "./components/soloCareerStrip";
import * as domModule from "./dom";
import { openDailyHubModal } from "./modals";

function getPoliteAnnouncerText(): string {
  const scope = getActiveAnnouncerElement();
  if (!scope) return "";
  const slots = Array.from(
    scope.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
  );
  return slots
    .map((slot) => slot.textContent?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("Daily Hub career share actions", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    vi.restoreAllMocks();
    localStorage.clear();
    history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("en");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("omits #daily-hub-share-row when stats.played === 0", () => {
    const emptyStorage = createEmptyDailyChallengeStorage(Date.parse("2026-12-31T12:00:00Z"));
    const handle = openDailyHubModal(root, {
      country: "US",
      todayDateKey: "2026-12-31",
      storage: emptyStorage,
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    expect(root.querySelector("#daily-hub-stats-empty")).not.toBeNull();
    expect(root.querySelector("#daily-hub-share-row")).toBeNull();
    expect(root.querySelector("#btn-daily-hub-backup")).not.toBeNull();

    handle.close();
  });

  it("renders #daily-hub-share-row above #btn-daily-hub-backup when stats.played > 0 and wires channels", async () => {
    recordDailyChallengeResult(
      {
        dateKey: "2026-12-31",
        puzzleNumber: 365,
        score: 480,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "very_rare"],
      },
      Date.parse("2026-12-31T12:00:00Z"),
      "US",
    );
    const storage = loadDailyChallengeState(Date.parse("2026-12-31T12:00:00Z"), "US");
    const onNotify = vi.fn();

    const handle = openDailyHubModal(root, {
      country: "US",
      todayDateKey: "2026-12-31",
      storage,
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
      onNotify,
    });

    const shareRow = root.querySelector<HTMLElement>("#daily-hub-share-row");
    const backupBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-backup");
    expect(shareRow).not.toBeNull();
    expect(backupBtn).not.toBeNull();

    // Share row must appear before #btn-daily-hub-backup in DOM order
    expect(
      Boolean(shareRow!.compareDocumentPosition(backupBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const waBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-share-whatsapp");
    const tgBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-share-telegram");
    const xBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-share-x");
    const primaryBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-share");
    expect(waBtn).not.toBeNull();
    expect(tgBtn).not.toBeNull();
    expect(xBtn).not.toBeNull();
    expect(primaryBtn).not.toBeNull();

    // Clicking WhatsApp opens HTTPS share intent with canonical URL and career stats
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    waBtn!.click();
    await flushMicrotasks();
    expect(openSpy).toHaveBeenCalledTimes(1);
    const openedUrl = String(openSpy.mock.calls[0]?.[0] ?? "");
    expect(openedUrl.startsWith("https://wa.me/?text=")).toBe(true);
    const decodedText = decodeURIComponent(openedUrl.replace("https://wa.me/?text=", ""));
    expect(decodedText).toContain("480 pts");
    expect(decodedText).toContain(`${CANONICAL_ORIGIN}/?country=US`);
    expect(openSpy.mock.calls[0]?.[2]).toBe("noopener,noreferrer");

    // Popup blocked fallback copies to clipboard and notifies + announces
    openSpy.mockReturnValue(null);
    const copySpy = vi.spyOn(domModule, "copyToClipboard").mockResolvedValue(true);
    xBtn!.click();
    await flushMicrotasks();
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith(t("share.popupBlockedCopied"));
    expect(getPoliteAnnouncerText()).toBe(t("share.popupBlockedCopied"));

    // Primary Copy/Share button handles copied & failed feedback
    const shareOrCopySpy = vi.spyOn(domModule, "shareOrCopy").mockResolvedValue("copied");
    primaryBtn!.click();
    await flushMicrotasks();
    expect(shareOrCopySpy).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith(t("modals.daily.shareCareerCopied"));
    expect(getPoliteAnnouncerText()).toBe(t("modals.daily.shareCareerCopied"));

    shareOrCopySpy.mockResolvedValue("failed");
    primaryBtn!.click();
    await flushMicrotasks();
    expect(onNotify).toHaveBeenCalledWith(t("modals.daily.shareCareerFailed"));
    expect(getPoliteAnnouncerText()).toBe(t("modals.daily.shareCareerFailed"));

    handle.close();
  });

  it("disposes the ShareActionRowHandle timer cleanly when Daily Hub closes", async () => {
    vi.useFakeTimers();
    recordDailyChallengeResult(
      {
        dateKey: "2026-12-31",
        puzzleNumber: 365,
        score: 450,
        rank: 1,
        rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
      },
      Date.parse("2026-12-31T12:00:00Z"),
      "IL",
    );
    const storage = loadDailyChallengeState(Date.parse("2026-12-31T12:00:00Z"), "IL");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    vi.spyOn(domModule, "shareOrCopy").mockResolvedValue("copied");

    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-12-31",
      storage,
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const primaryBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub-share")!;
    primaryBtn.click();
    await flushMicrotasks();
    expect(primaryBtn.dataset["copied"]).toBe("true");

    handle.close();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // Advancing timers after close should not throw or re-mutate the detached button
    vi.advanceTimersByTime(3000);
    expect(primaryBtn.dataset["copied"]).toBe("true");
  });
});

describe("Solo career strip share button", () => {
  let root: HTMLElement;

  const sampleStats: SoloCareerStats = {
    version: 1,
    gamesPlayed: 14,
    wins: 11,
    currentStreak: 3,
    bestStreak: 6,
    bestScore: 540,
    rarestName: { name: "Aurelia", count: 8 },
    updatedAt: Date.parse("2026-12-31T12:00:00Z"),
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    localStorage.clear();
    history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("en");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("renders an accessible 44x44 share button beside the streak pill and handles copy feedback + 2s reset", async () => {
    vi.useFakeTimers();
    const shareOrCopySpy = vi.spyOn(domModule, "shareOrCopy").mockResolvedValue("copied");

    const strip = createSoloCareerStrip(sampleStats, {
      id: "home-solo-stats-strip",
      country: "US",
    });
    root.replaceChildren(strip);

    const shareBtn = strip.querySelector<HTMLButtonElement>("#home-solo-stats-strip-share-btn");
    expect(shareBtn).not.toBeNull();
    expect(shareBtn!.className).toContain("min-w-[44px]");
    expect(shareBtn!.className).toContain("min-h-[44px]");
    expect(shareBtn!.className).toContain("focus-visible:ring-2");
    expect(shareBtn!.getAttribute("aria-label")).toBe(t("sShA"));

    shareBtn!.click();
    await flushMicrotasks();

    expect(shareOrCopySpy).toHaveBeenCalledTimes(1);
    const [shareData, fallbackText] = shareOrCopySpy.mock.calls[0] ?? [];
    expect(shareData?.title).toBe(t("sShT"));
    expect(fallbackText).toContain("Best 540 pts");
    expect(fallbackText).toContain("79% wins");
    expect(fallbackText).toContain("Aurelia");
    expect(fallbackText).toContain(`${CANONICAL_ORIGIN}/?country=US`);

    expect(shareBtn!.dataset["copied"]).toBe("true");
    expect(shareBtn!.getAttribute("aria-label")).toBe(t("sShCpd"));
    expect(shareBtn!.textContent).toContain(t("sShCpd"));
    expect(getPoliteAnnouncerText()).toBe(t("sShOk"));

    vi.advanceTimersByTime(2000);
    expect(shareBtn!.dataset["copied"]).toBeUndefined();
    expect(shareBtn!.getAttribute("aria-label")).toBe(t("sShA"));
  });

  it("handles shared, aborted, and failed outcomes in Hebrew locale", async () => {
    await setLocale("he");
    const shareOrCopySpy = vi.spyOn(domModule, "shareOrCopy");

    const strip = createSoloCareerStrip(
      { ...sampleStats, rarestName: { name: "עתליה", count: 6 } },
      { id: "podium-solo-stats-strip", country: "IL" },
    );
    root.replaceChildren(strip);

    const shareBtn = strip.querySelector<HTMLButtonElement>("#podium-solo-stats-strip-share-btn")!;

    shareOrCopySpy.mockResolvedValueOnce("shared");
    shareBtn.click();
    await flushMicrotasks();
    expect(shareBtn.dataset["copied"]).toBeUndefined();

    shareOrCopySpy.mockResolvedValueOnce("aborted");
    shareBtn.click();
    await flushMicrotasks();
    expect(shareBtn.dataset["copied"]).toBeUndefined();

    shareOrCopySpy.mockResolvedValueOnce("failed");
    shareBtn.click();
    await flushMicrotasks();
    expect(shareBtn.dataset["copied"]).toBeUndefined();
    expect(getPoliteAnnouncerText()).toBe(t("sShErr"));
  });
});
