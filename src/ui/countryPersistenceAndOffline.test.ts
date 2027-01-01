/**
 * Unit tests for Country Selector (`"IL"` | `"US"`), backward-compatible room validation,
 * per-country DB loading, LTR English `#inp-guess` attributes, and dynamic dataset labels.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetLoadedNamesDbForTests } from "@/data/namesMeta";
import { getDailyDateKey } from "@/engine/dailyDate";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
  loadNameDatabaseForCountry,
} from "@/engine/database";
import * as roomEngine from "@/engine/room";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult, recordSoloGameResult } from "@/network/matchRecorder";
import { saveHomeCountry } from "@/network/storage/preferences";
import { HOME_COUNTRY_STORAGE_KEY, UI_LANG_STORAGE_KEY } from "@/network/storageKeys";
import { mountNamesisApp } from "./app";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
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

describe("Country persistence, offline dataset recovery, and invite propagation", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    __resetLoadedNamesDbForTests("US");
  });

  describe("Home country persistence, startup precedence, URL sync, and explicit daily country plumbing", () => {
    it("persists US selection on Home to localStorage and restores US with USA Daily and Solo stats on remount at /", () => {
      const usToday = getDailyDateKey(undefined, "US");
      recordDailyChallengeResult(
        {
          dateKey: usToday,
          puzzleNumber: 42,
          score: 390,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "mainstream", "rare"],
        },
        undefined,
        "US",
      );
      recordSoloGameResult(
        {
          won: true,
          score: 480,
          rarestName: { name: "Zephaniah", count: 3857 },
        },
        Date.now(),
        "US",
      );

      const disposeFirst = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
        expect(localStorage.getItem(UI_LANG_STORAGE_KEY)).toBeNull();
        expect(new URLSearchParams(window.location.search).get("country")).toBe("US");
      } finally {
        disposeFirst();
      }

      // Simulate installed PWA launch or reload at clean "/"
      window.history.replaceState({}, "", "/");
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("false");
        expect(root.querySelector("#home-dataset-badge")?.textContent).toContain("SSA");
        expect(root.querySelector("#home-daily-card")?.textContent).toContain("390");
        expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain("480");
      } finally {
        disposeSecond();
      }
    });

    it("persists country changes in Lobby and syncs ?country= without altering ?room=, hash, or history.state", async () => {
      window.history.replaceState(
        { customKey: "preserve-me" },
        "",
        "/?room=K7P2M&country=IL#lobby-anchor",
      );

      const disposeFirst = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
        });

        // Ensure ?room= and custom state are present before switching country in Lobby
        window.history.replaceState(
          { customKey: "preserve-me" },
          "",
          "/?room=K7P2M&country=IL#lobby-anchor",
        );

        root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
        const paramsAfterSwitch = new URLSearchParams(window.location.search);
        expect(paramsAfterSwitch.get("country")).toBe("US");
        expect(paramsAfterSwitch.get("room")).toBe("K7P2M");
        expect(window.location.hash).toBe("#lobby-anchor");
        expect((window.history.state as Record<string, unknown>)?.customKey).toBe("preserve-me");
      } finally {
        disposeFirst();
      }

      // Reload at "/" restores the Lobby-persisted US preference
      window.history.replaceState({}, "", "/");
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeSecond();
      }
    });

    it("syncs ?country= on Home switch after ?country=US deep link so reloading keeps IL active", () => {
      window.history.replaceState({ originState: 1 }, "", "/?country=US#top");

      const disposeFirst = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        // Opening a ?country= deep link must not overwrite localStorage
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBeNull();

        root.querySelector<HTMLButtonElement>("#btn-home-country-IL")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("IL");
        expect(new URLSearchParams(window.location.search).get("country")).toBe("IL");
        expect(window.location.hash).toBe("#top");
        expect((window.history.state as Record<string, unknown>)?.originState).toBe(1);
      } finally {
        disposeFirst();
      }

      // Remounting with the current URL (simulating browser reload) keeps IL active
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeSecond();
      }
    });

    it("honors startup precedence (?daily > ?country > localStorage > IL) without overwriting saved preference on deep links", () => {
      saveHomeCountry("US");

      // 1. ?daily=...&c=IL overrides both ?country=US and saved US without overwriting localStorage
      window.history.replaceState({}, "", "/?daily=2026-03-15&c=IL&target=100&country=US");
      const disposeDaily = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(root.querySelector("#home-daily-challenge-banner")).not.toBeNull();
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
      } finally {
        disposeDaily();
      }

      // 2. ?country=IL overrides saved US without overwriting localStorage
      window.history.replaceState({}, "", "/?country=IL");
      const disposeUrlCountry = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
      } finally {
        disposeUrlCountry();
      }

      // 3. Reloading at "/" still restores saved US preference
      window.history.replaceState({}, "", "/");
      const disposeRestored = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeRestored();
      }
    });

    it("ignores invalid or corrupted values in namesis_home_country_v1 and falls back to IL", () => {
      for (const corrupted of ["DE", "", "us", "123"]) {
        localStorage.setItem(HOME_COUNTRY_STORAGE_KEY, corrupted);
        window.history.replaceState({}, "", "/");
        const dispose = mountNamesisApp(root);
        try {
          const ilOption = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
          expect(
            ilOption?.getAttribute("aria-selected") ?? ilOption?.getAttribute("aria-pressed"),
          ).toBe("true");
        } finally {
          dispose();
        }
      }
    });

    it("passes country explicitly from startDailyChallengeSession into createHostSession", async () => {
      saveHomeCountry("US");
      const createRoomSpy = vi.spyOn(roomEngine, "createRoomState");
      const dispose = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");

        const dailyPlayBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
        expect(dailyPlayBtn).not.toBeNull();
        dailyPlayBtn!.click();

        await vi.waitFor(() => {
          expect(createRoomSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              country: "US",
              roundsCount: 5,
            }),
          );
        });
      } finally {
        dispose();
      }
    });
  });

  describe("Offline US dataset load errors and reconnect retry recovery", () => {
    it("shows localized offline toast in Hebrew and English when US dataset fails offline and recovers cleanly after reconnecting", async () => {
      const originalOnLineDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
      const setBrowserOnline = (online: boolean): void => {
        Object.defineProperty(navigator, "onLine", {
          configurable: true,
          get: () => online,
        });
        window.dispatchEvent(new Event(online ? "online" : "offline"));
      };

      try {
        for (const locale of ["he", "en"] as const) {
          localStorage.clear();
          window.history.replaceState({}, "", "/");
          await setLocale(locale, { persist: false });
          __resetLoadedNamesDbForTests("US");
          let failUsLoad = true;
          let loadAttempts = 0;
          __resetUsNameDatabaseForTests(async () => {
            loadAttempts += 1;
            if (failUsLoad) {
              throw new Error("ChunkLoadError: offline");
            }
            return { James: 5250000, Zephaniah: 12 };
          });

          setBrowserOnline(false);
          const dispose = mountNamesisApp(root);
          try {
            // Start Solo session (IL by default), then switch to USA in lobby while offline
            root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
            await vi.waitFor(() => {
              expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
            });
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

            await vi.waitFor(() => {
              const toastsText = root.querySelector("#toast-banner")?.textContent ?? "";
              expect(toastsText).toContain(t("app.namesDbOfflineErr"));
            });
            expect(loadAttempts).toBe(1);

            // Reconnect and switch IL -> US to retry loading without page reload
            failUsLoad = false;
            setBrowserOnline(true);
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")!.click();
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

            await vi.waitFor(() => {
              expect(loadAttempts).toBe(2);
            });
            const db = await loadNameDatabaseForCountry("US");
            expect(db.lookup("Zephaniah").count).toBe(12);
            expect(db.lookup("zephaniah").count).toBe(12);
          } finally {
            dispose();
          }
        }
      } finally {
        __resetLoadedNamesDbForTests("US");
        __resetUsNameDatabaseForTests(null);
        resetI18nForTests();
        if (originalOnLineDesc) {
          Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDesc);
        } else {
          Object.defineProperty(navigator, "onLine", {
            configurable: true,
            get: () => true,
          });
        }
      }
    });

    it("renders offline-specific scoring database load error in Hebrew and English when offline", async () => {
      try {
        for (const locale of ["he", "en"] as const) {
          await setLocale(locale, { persist: false });
          const room = createRoomState("OFFUS", { country: "US", hostPlays: true });
          room.phase = "finalizing";
          room.round = 1;
          room.players["p_host"] = {
            id: "p_host",
            nickname: "Alex",
            score: 0,
            isBot: false,
            isHost: true,
            connected: true,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
            joinedMidRound: false,
          };
          room.submissions[1] = {
            p_host: {
              playerId: "p_host",
              rawName: "Zephaniah",
              normalizedName: "zephaniah",
              submittedAt: Date.now(),
            },
          };
          room.scoringError = {
            kind: "db_load_failed",
            message: t("se.dbOffline"),
            occurredAt: Date.now(),
          };

          const offlineView = createInputScreen(
            room,
            "host",
            "p_host",
            {
              onSubmitGuess: vi.fn(() => true),
              onFinishRoundEarly: vi.fn(),
              onKickPlayer: vi.fn(),
              onRetryScoring: vi.fn(),
              onSkipRound: vi.fn(),
            },
            { soloMode: true, locale, isOffline: () => true },
          );
          const offlineBanner =
            offlineView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
          expect(offlineBanner.hidden).toBe(false);
          expect(offlineBanner.textContent).toContain(t("se.dbOffline"));
          if (locale === "en") {
            expect(offlineBanner.textContent).not.toMatch(/[\u0590-\u05FF]/);
          }
          offlineView.dispose();

          const onlineView = createInputScreen(
            room,
            "host",
            "p_host",
            {
              onSubmitGuess: vi.fn(() => true),
              onFinishRoundEarly: vi.fn(),
              onKickPlayer: vi.fn(),
              onRetryScoring: vi.fn(),
              onSkipRound: vi.fn(),
            },
            { soloMode: true, locale, isOffline: () => false },
          );
          const onlineBanner =
            onlineView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
          expect(onlineBanner.textContent).toContain(t("se.db"));
          onlineView.dispose();
        }
      } finally {
        resetI18nForTests();
      }
    });
  });

  describe("Room country propagation in Lobby invite panel and fresh guest invite deep links", () => {
    it("updates Lobby invite QR code and share links immediately when room country switches between IL and US", async () => {
      const qrMod = await import("qrcode");
      const toDataURLSpy = vi.mocked(qrMod.default.toDataURL);
      toDataURLSpy.mockClear();

      const origClipboard = navigator.clipboard;
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const room = createRoomState("LBYQR", { country: "IL", hostPlays: false });
      const lobby = createLobbyScreen(
        room,
        "host",
        null,
        "ready",
        "https://namesis.netlify.app/",
        "Host",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.replaceChildren(lobby.element);

      try {
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith("https://namesis.netlify.app/?room=LBYQR");

        // Switch room country to US without remounting Lobby (Hebrew UI + US appends &lang=he)
        room.settings.country = "US";
        lobby.patch(room, "ready");
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR&country=US&lang=he",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith(
          "https://namesis.netlify.app/?room=LBYQR&country=US&lang=he",
        );

        // Switch room country back to IL without remounting Lobby
        room.settings.country = "IL";
        lobby.patch(room, "ready");
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith("https://namesis.netlify.app/?room=LBYQR");
      } finally {
        lobby.dispose();
        Object.defineProperty(navigator, "clipboard", {
          value: origClipboard,
          configurable: true,
        });
      }
    });

    it("initializes USA join screen for fresh guests opening ?room=ABCD&country=US", async () => {
      window.history.replaceState({}, "", "/?room=ABCD&country=US");
      const dispose = mountNamesisApp(root);
      try {
        await vi.waitFor(() => {
          const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
          expect(roomInput?.value).toBe("ABCD");
        });
        const usCountryBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
        const ilCountryBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
        expect(usCountryBtn?.getAttribute("aria-pressed")).toBe("true");
        expect(ilCountryBtn?.getAttribute("aria-pressed")).toBe("false");
      } finally {
        dispose();
      }
    });
  });
});
