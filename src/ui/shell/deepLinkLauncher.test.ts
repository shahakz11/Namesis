import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyDateKey } from "@/engine/dailyDate";
import { saveHomeCountry } from "@/network/storage/preferences";
import { getDailyChallengeStorageKey } from "@/network/storageKeys";
import {
  dailyChallengeBannerLoader,
  importedPresetBannerLoader,
} from "../loaders/componentLoaders";
import { createDeepLinkLauncher } from "./deepLinkLauncher";

function makeHydrateDeps(
  overrides: Partial<Parameters<ReturnType<typeof createDeepLinkLauncher>["hydrate"]>[0]> = {},
) {
  const createHostSession = vi.fn();
  const prefetch = vi.fn();
  const startDaily = vi.fn();
  const withSession = vi.fn(
    (
      action: (ctrl: { createHostSession: (opts: { soloMode: boolean }) => void }) => void,
      opts?: { prefetch?: () => void },
    ) => {
      opts?.prefetch?.();
      action({ createHostSession });
    },
  );
  const rerender = vi.fn();
  const openTodayDailySummaryModal = vi.fn();
  const showToast = vi.fn();
  const syncPrefetch = vi.fn();

  const deps = {
    st: {
      dead: false,
      cc: "IL" as const,
    },
    conn: { isOnline: () => true },
    bridge: {
      get: () => null,
      prefetch,
      startDaily,
      withSession,
    },
    home: { rerender },
    modals: { openTodayDailySummaryModal },
    toast: { showToast },
    syncPrefetch,
    ...overrides,
  };

  return {
    deps,
    createHostSession,
    prefetch,
    startDaily,
    withSession,
    rerender,
    openTodayDailySummaryModal,
    showToast,
    syncPrefetch,
  };
}

describe("src/ui/shell/deepLinkLauncher", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("enforces deep-link precedence (?room= > ?daily= > ?preset= > ?solo= > ?mode=)", () => {
    const today = getDailyDateKey(undefined, "US");
    const withRoom = createDeepLinkLauncher({
      rawInitialSearch: `?room=ABCD&daily=${today}&c=US&mode=solo`,
    });
    expect(withRoom.roomCode).toBe("ABCD");
    expect(withRoom.isDeepLinked).toBe(true);
    expect(withRoom.hasAnyDeepLink).toBe(true);
    expect(withRoom.daily).toBeNull();

    const withDaily = createDeepLinkLauncher({
      rawInitialSearch: `?daily=${today}&c=US&target=200&mode=solo`,
    });
    expect(withDaily.roomCode).toBe("");
    expect(withDaily.country).toBe("US");
    expect(withDaily.daily?.dateKey).toBe(today);
    expect(withDaily.hasAnyDeepLink).toBe(true);

    saveHomeCountry("GB");
    const plain = createDeepLinkLauncher({ rawInitialSearch: "" });
    expect(plain.country).toBe("GB");
    expect(plain.hasAnyDeepLink).toBe(false);
    expect(plain.isDeepLinked).toBe(false);
  });

  it("handles ?mode=daily and ?mode=solo auto-launch and clears URL param", () => {
    window.history.replaceState({}, "", "/?mode=daily");
    const dailyLauncher = createDeepLinkLauncher();
    const dailyEnv = makeHydrateDeps({ st: { dead: false, cc: "US" } });
    dailyLauncher.hydrate(dailyEnv.deps);
    expect(window.location.search).toBe("");
    expect(dailyEnv.startDaily).toHaveBeenCalledWith("US", undefined, false);
    expect(dailyEnv.createHostSession).not.toHaveBeenCalled();

    window.history.replaceState({}, "", "/?mode=solo");
    const soloLauncher = createDeepLinkLauncher();
    const soloEnv = makeHydrateDeps({ st: { dead: false, cc: "IL" } });
    soloLauncher.hydrate(soloEnv.deps);
    expect(window.location.search).toBe("");
    expect(soloEnv.prefetch).toHaveBeenCalledWith("solo", "IL");
    expect(soloEnv.createHostSession).toHaveBeenCalledWith({ soloMode: true });
  });

  it("opens comparison modal automatically for already-completed ?daily= deep link", () => {
    const today = getDailyDateKey(undefined, "IL");
    localStorage.setItem(
      getDailyChallengeStorageKey("IL"),
      JSON.stringify({
        version: 1,
        currentStreak: 1,
        bestStreak: 1,
        lastCompletedDateKey: today,
        updatedAt: Date.now(),
        history: {
          [today]: {
            dateKey: today,
            puzzleNumber: 1,
            score: 240,
            rank: 1,
            rounds: ["legendary", "rare", "rare"],
            completedAt: Date.now(),
          },
        },
      }),
    );

    const launcher = createDeepLinkLauncher({
      rawInitialSearch: `?daily=${today}&c=IL&target=200&by=Dana`,
    });
    const env = makeHydrateDeps();
    launcher.hydrate(env.deps);

    expect(env.openTodayDailySummaryModal).toHaveBeenCalledTimes(1);
    expect(env.openTodayDailySummaryModal).toHaveBeenCalledWith("IL", {
      dateKey: today,
      challenger: expect.objectContaining({
        dateKey: today,
        country: "IL",
        challengerName: "Dana",
      }),
    });
  });

  it("lazily hydrates ?preset= links and updates Home state", async () => {
    const fakePreset = {
      country: "US" as const,
      name: "My Preset",
      settings: {
        roundsCount: 5,
        roundDurationSec: 25,
        country: "US" as const,
        enabledConstraints: ["starts_with_letter" as const],
      },
    };
    vi.spyOn(importedPresetBannerLoader, "get").mockReturnValue(null);
    vi.spyOn(importedPresetBannerLoader, "load").mockResolvedValue({
      extractRulePresetFromUrl: () => fakePreset,
    } as never);

    window.history.replaceState({}, "", "/?preset=abc&c=US&n=My+Preset");
    const launcher = createDeepLinkLauncher();
    const env = makeHydrateDeps();
    launcher.hydrate(env.deps);

    await vi.waitFor(() => {
      expect(env.rerender).toHaveBeenCalledTimes(1);
    });
    expect(launcher.preset).toEqual(fakePreset);
    expect(env.deps.st.cc).toBe("US");
    expect(env.syncPrefetch).toHaveBeenCalledWith("US");
    expect(window.location.search).toBe("");
  });

  it("lazily hydrates ?solo= links and shows toast when invalid", async () => {
    vi.spyOn(dailyChallengeBannerLoader, "get").mockReturnValue(null);
    vi.spyOn(dailyChallengeBannerLoader, "load").mockResolvedValue({
      extractSoloChallengeFromUrl: () => null,
    } as never);

    window.history.replaceState({}, "", "/?solo=invalid&c=IL");
    const launcher = createDeepLinkLauncher();
    const env = makeHydrateDeps();
    launcher.hydrate(env.deps);

    await vi.waitFor(() => {
      expect(env.showToast).toHaveBeenCalledTimes(1);
    });
    expect(window.location.search).toBe("");
    expect(launcher.solo).toBeNull();
  });

  it("auto-rejoins only when ?room= matches a saved session with a valid reconnect token", () => {
    const launcher = createDeepLinkLauncher({ rawInitialSearch: "?room=ABCD" });
    const onAutoRejoin = vi.fn();

    const invalidTokenRes = launcher.tryAutoRejoin(
      {
        roomCode: "ABCD",
        playerId: "p1",
        nickname: "Noa",
        reconnectToken: "bad",
        savedAt: Date.now(),
      },
      onAutoRejoin,
    );
    expect(invalidTokenRes).toBe(false);
    expect(onAutoRejoin).not.toHaveBeenCalled();

    const validSession = {
      roomCode: "ABCD",
      playerId: "p1",
      nickname: "Noa",
      reconnectToken: "a".repeat(32),
      role: "player" as const,
      savedAt: Date.now(),
    };
    const validRes = launcher.tryAutoRejoin(validSession, onAutoRejoin);
    expect(validRes).toBe(true);
    expect(onAutoRejoin).toHaveBeenCalledWith(validSession);
  });
});
