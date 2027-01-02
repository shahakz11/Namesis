import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import type { AudioCue, Player, RoomState } from "@/types";

vi.mock("../screens/results", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../screens/results")>();
  return {
    ...actual,
    createResultsScreen: vi.fn(actual.createResultsScreen),
  };
});

import * as resultsMod from "../screens/results";
import { createScreenRouter } from "./screenRouter";
import { createInitialSessionState } from "./types";

function makePlayer(overrides: Partial<Player> & { id: string }): Player {
  return {
    nickname: overrides.id,
    isHost: false,
    isBot: false,
    connected: true,
    score: 100,
    streak: 0,
    validRounds: 1,
    firstPlaceCount: 0,
    bestRarityCount: null,
    joinedMidRound: false,
    ...overrides,
  };
}

function makeResultsRoom(code: string, round: number): RoomState {
  const room = createRoomState(code);
  room.phase = "results";
  room.round = round;
  room.settings.roundsCount = 5;
  room.players.host_1 = makePlayer({ id: "host_1", nickname: "Host", isHost: true, score: 120 });
  room.players.p_2 = makePlayer({ id: "p_2", nickname: "Noa", score: 140 });
  room.roundResults[round] = [
    {
      playerId: "host_1",
      nickname: "Host",
      submittedName: "דניאל",
      canonicalName: "דניאל",
      status: "valid",
      count: 500,
      rarityPct: 60,
      rank: 2,
      basePoints: 60,
      rarityBonus: 0,
      points: 60,
      rarityTier: "rare",
      source: "local_db",
    },
  ];
  return room;
}

function stubSlice<T>(overrides: NoInfer<Partial<T>> = {}): T {
  const noop = vi.fn();
  return new Proxy(overrides as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === "string" && prop in target) return target[prop];
      return noop;
    },
  }) as T;
}

function createRouterHarness() {
  const state = createInitialSessionState();
  const showToast = vi.fn<(message: string) => void>();
  const screenMount = document.createElement("div");
  document.body.appendChild(screenMount);

  const router = createScreenRouter({
    state,
    dom: {
      root: document.createElement("div"),
      auroraLayer: document.createElement("div"),
      screenMount,
      toastRegion: document.createElement("div"),
      modalRoot: document.createElement("div"),
      headerRoomPill: document.createElement("button"),
      headerRoomCodeLabel: document.createElement("span"),
      headerLockBtn: document.createElement("button"),
      headerSpectatorPill: document.createElement("span"),
      headerSpectatorCountLabel: document.createElement("span"),
      headerBlockedPlayersBtn: document.createElement("button"),
      headerBlockedPlayersLabel: document.createElement("span"),
    },
    services: {
      toastController: stubSlice({ showToast }),
      connectivity: stubSlice({ isOffline: () => false }),
      sound: stubSlice(),
      pwaInstall: stubSlice({
        getState: () => ({
          mode: "none",
          canShowPodiumPrompt: false,
          isStandalone: false,
          isInstalled: false,
          iosBrowser: null,
          canInstallOnHome: false,
          isPrompting: false,
        }),
      }),
      swUpdate: stubSlice(),
      reloadPage: vi.fn(),
      publicBaseUrl: "https://namesis.app",
      isDisposed: () => false,
      getActiveUiLocale: () => "en",
      isSingleKeyShortcutsEnabled: () => false,
    },
    profile: stubSlice({ getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }) }),
    home: stubSlice({ isLocaleRerender: () => false, hasMountedHomeView: () => false }),
    chrome: stubSlice(),
    modals: stubSlice({ getActiveModal: () => null }),
    playCue: vi.fn<(cue: AudioCue, stepIndex?: number) => void>(),
    database: stubSlice({ getNamesDbLoadErrToast: () => "err" }),
    overlays: stubSlice({ getEffectiveRoomPeerStatus: () => "idle" }),
    persistence: stubSlice({ isInHostBatch: () => false }),
    bots: stubSlice(),
    timer: stubSlice({
      getResultsAutoAdvancePauseReason: () => null,
      computeCurrentRemainingMs: () => 0,
      getInputTotalDurationMs: () => 30_000,
    }),
    moderation: stubSlice({ getHideRoomCode: () => false, getActiveBlockedPlayers: () => [] }),
    rounds: stubSlice(),
    lifecycle: stubSlice({
      isRelayFailoverActive: () => false,
      claimOpenSeat: vi.fn(() => true),
    }),
  });

  return { state, router, showToast, screenMount };
}

describe("screenRouter cached phase mount error recovery", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    setLocale("en");
    vi.mocked(resultsMod.createResultsScreen).mockClear();
  });

  afterEach(() => {
    vi.mocked(resultsMod.createResultsScreen).mockReset();
    document.body.replaceChildren();
  });

  it("mounts screenRecoveryCard on a cached phase mount throw, resets busy state on repeated Retry failures, and recovers when Retry succeeds", async () => {
    const actualResults =
      await vi.importActual<typeof import("../screens/results")>("../screens/results");
    const { state, router, showToast, screenMount } = createRouterHarness();

    vi.mocked(resultsMod.createResultsScreen)
      .mockImplementationOnce(() => {
        throw new Error("Cached results render crash #1");
      })
      .mockImplementationOnce(() => {
        throw new Error("Cached results render crash #2");
      })
      .mockImplementationOnce(actualResults.createResultsScreen);

    state.screen = "room";
    state.role = "host";
    state.localPlayerId = "host_1";
    state.room = makeResultsRoom("REC01", 1);

    // 1. Initial cached transition throws synchronously -> mounts screenRecoveryCard
    expect(() => router.syncScreenView()).not.toThrow();

    const recoveryCard = screenMount.querySelector("#screen-load-recovery");
    expect(recoveryCard).not.toBeNull();
    const retryBtn = screenMount.querySelector<HTMLButtonElement>("#btn-screen-recovery-retry")!;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.disabled).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("app.screenLoadErr"));

    // 2. First Retry throws synchronously again -> notifyExistingScreenRecoveryError clears busy state and re-shows toast
    expect(() => retryBtn.click()).not.toThrow();

    expect(screenMount.querySelector("#screen-load-recovery")).toBe(recoveryCard);
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.getAttribute("aria-busy")).toBeNull();
    expect(showToast).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenLastCalledWith(t("app.screenLoadErr"));

    // 3. Second Retry succeeds -> replaces recovery card with the real Results screen
    expect(() => retryBtn.click()).not.toThrow();

    expect(screenMount.querySelector("#screen-load-recovery")).toBeNull();
    expect(resultsMod.createResultsScreen).toHaveBeenCalledTimes(3);

    router.unmountCurrentView();
  });
});
