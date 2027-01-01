import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { HOST_SESSION_STORAGE_KEY, PLAYER_PROFILE_STORAGE_KEY } from "@/network/protocol";
import {
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
} from "@/network/storageKeys";
import { mountNamesisApp } from "./app";
import { howToPlayModalLoader } from "./loaders/componentLoaders";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

describe("First-visit How to Play auto-open", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    document.body.innerHTML = "";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
  });

  it("auto-opens How to Play on first visit to Home, persists seen flag, and stays closed on subsequent visits", async () => {
    const disposeFirst = mountNamesisApp(root);
    await vi.waitFor(() => {
      expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();
    });
    expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBe("1");

    // Dismissing keeps the seen flag persisted
    root.querySelector<HTMLButtonElement>("dialog#modal-how-to-play button")?.click();
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBe("1");
    disposeFirst();

    // Subsequent mount does NOT auto-open
    const disposeSecond = mountNamesisApp(root);
    await Promise.resolve();
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    disposeSecond();
  });

  it("suppresses auto-open for returning players with prior gameplay history", async () => {
    const returningStates: Array<[string, string]> = [
      [getSoloCareerStatsStorageKey("IL"), '{"version":1,"gamesPlayed":1}'],
      [getDailyChallengeStorageKey("US"), '{"version":1,"currentStreak":1}'],
      [PLAYER_PROFILE_STORAGE_KEY, '{"version":1,"nickname":"Dana"}'],
      [HOST_SESSION_STORAGE_KEY, '{"roomCode":"ABCDE"}'],
    ];

    for (const [key, value] of returningStates) {
      localStorage.clear();
      localStorage.setItem(key, value);
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBeNull();
      dispose();
    }
  });

  it("suppresses auto-open when localStorage is unavailable or blocked in private browsing", async () => {
    const origDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
    try {
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      dispose();
    } finally {
      if (origDesc) {
        Object.defineProperty(window, "localStorage", origDesc);
      }
    }
  });

  it("suppresses auto-open when arriving via ?room=, ?daily=, ?preset=, or ?mode= deep links", async () => {
    const deepLinks = ["/?room=ABCDE", "/?daily=2026-06-15&c=IL", "/?preset=1&c=IL", "/?mode=solo"];

    for (const url of deepLinks) {
      localStorage.clear();
      window.history.replaceState({}, "", url);
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBeNull();
      dispose();
    }
  });

  it("suppresses error toast on automatic chunk-load failure while preserving manual help-button error toast", async () => {
    const savedMod = howToPlayModalLoader.get();
    howToPlayModalLoader.reset();
    const loadSpy = vi
      .spyOn(howToPlayModalLoader, "load")
      .mockRejectedValueOnce(new Error("Auto chunk failure"))
      .mockRejectedValueOnce(new Error("Manual chunk failure"));

    try {
      const dispose = mountNamesisApp(root);
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(1);
      });
      await Promise.resolve();

      // Automatic failure must stay silent (no error toast)
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      expect(root.querySelector("#toast-banner")?.textContent ?? "").toBe("");

      // Manual help click must still show the localized error toast
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")!.click();
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(2);
      });
      await vi.waitFor(() => {
        expect(root.querySelector("#toast-banner")?.textContent ?? "").toContain(t("nav.helpErr"));
      });
      dispose();
    } finally {
      if (savedMod) {
        howToPlayModalLoader.register(savedMod);
      }
    }
  });

  it("reopens the auto-opened How to Play modal in the new language when switching locale", async () => {
    const dispose = mountNamesisApp(root);
    await vi.waitFor(() => {
      expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();
    });
    expect(root.querySelector("dialog#modal-how-to-play")?.textContent).toContain("איך משחקים");

    await setLocale("en", { persist: false });
    await vi.waitFor(() => {
      expect(root.querySelector("dialog#modal-how-to-play")?.textContent).toContain("How to Play");
    });
    dispose();
  });
});
