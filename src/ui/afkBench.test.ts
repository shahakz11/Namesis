import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNameDatabase } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import type { Player, RoomState } from "@/types";
import * as announcer from "./announcer";
import { createInputScreen } from "./screens/input";
import { createLeaderboardCard } from "./screens/results/leaderboardCard";
import { createRoundOrchestrator } from "./session/roundOrchestrator";
import { createInitialSessionState } from "./session/types";

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeInputRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("AFK99", { hostPlays: true });
  room.phase = "input";
  room.round = 3;
  room.constraint = "none";
  room.roundRemainingMs = 22_000;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    host_AFK99: makePlayer({ id: "host_AFK99", nickname: "Maya", isHost: true, score: 300 }),
    p_noam: makePlayer({ id: "p_noam", nickname: "Noam", score: 250 }),
    p_dan: makePlayer({
      id: "p_dan",
      nickname: "Dan",
      score: 420,
      consecutiveMissedRounds: 2,
      isAfkBenched: true,
    }),
  };
  room.submittedPlayerIds = ["host_AFK99"];
  room.submissions[3] = {
    host_AFK99: {
      playerId: "host_AFK99",
      rawName: "תמר",
      normalizedName: "תמר",
      submittedAt: 1000,
    },
  };
  return { ...room, ...overrides };
}

describe("AFK auto-bench UI and round orchestration", () => {
  beforeEach(async () => {
    document.body.innerHTML = '<div id="sr-announcer" aria-live="polite"></div>';
    await setLocale("en", { includeDeferred: true });
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he", { includeDeferred: true });
    vi.restoreAllMocks();
  });

  it("renders Away banner with safe score, dimmed guess card, muted Away chip, and AFK-excluded denominator on Input screen", () => {
    const room = makeInputRoom();
    const onReturnFromAfk = vi.fn(() => true);

    const view = createInputScreen(
      room,
      "player",
      "p_dan",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onReturnFromAfk,
      },
      { locale: "en" },
    );
    document.body.appendChild(view.element);

    const awayBanner = view.element.querySelector<HTMLElement>("#away-banner");
    const awayDesc = view.element.querySelector<HTMLElement>("#away-banner-desc");
    const returnBtn = view.element.querySelector<HTMLButtonElement>("#btn-return-from-afk");
    const guessSlot = view.element.querySelector<HTMLElement>("#guess-card-slot");
    const awayHelper = view.element.querySelector<HTMLElement>("#away-guess-helper");
    const counter = view.element.querySelector<HTMLElement>("#submitted-counter");
    const danChip = view.element.querySelector<HTMLElement>('[data-player-chip-id="p_dan"]');

    expect(awayBanner?.hidden).toBe(false);
    expect(awayDesc?.textContent).toContain("420");
    expect(guessSlot?.classList.contains("namesis-muted-card")).toBe(true);
    expect(guessSlot?.classList.contains("opacity-60")).toBe(false);
    expect(awayHelper?.hidden).toBe(false);

    // Denominator excludes benched Dan: 1 of 2 (Maya + Noam), not 1 of 3
    expect(counter?.textContent).toBe("1 of 2 submitted");

    // Dan's chip displays muted Away state with NO pulsing waiting indicator
    expect(danChip?.dataset["playerAway"]).toBe("true");
    expect(danChip?.textContent).toContain("Away");
    expect(danChip?.querySelector(".animate-pulse")).toBeNull();

    // Tapping one-tap return invokes callback
    returnBtn?.focus();
    returnBtn?.click();
    expect(onReturnFromAfk).toHaveBeenCalledTimes(1);

    // Patching room with Dan unbenched hides banner, restores opacity, updates denominator & chip
    const updatedRoom = makeInputRoom();
    updatedRoom.players["p_dan"] = {
      ...updatedRoom.players["p_dan"]!,
      isAfkBenched: false,
      consecutiveMissedRounds: 0,
    };
    view.patchRoom(updatedRoom);

    expect(awayBanner?.hidden).toBe(true);
    expect(guessSlot?.classList.contains("namesis-muted-card")).toBe(false);
    expect(guessSlot?.classList.contains("opacity-60")).toBe(false);
    expect(awayHelper?.hidden).toBe(true);
    expect(counter?.textContent).toBe("1 of 3 submitted");
    const restoredDanChip = view.element.querySelector<HTMLElement>(
      '[data-player-chip-id="p_dan"]',
    );
    expect(restoredDanChip?.dataset["playerAway"]).toBeUndefined();
    expect(restoredDanChip?.querySelector(".animate-pulse")).not.toBeNull();

    view.dispose();
  });

  it("excludes benched humans from host Early Finish pending count and localizes Away UI in Hebrew", () => {
    setLocale("he");
    const room = makeInputRoom();
    // Both active humans (Maya and Noam) have submitted; only benched Dan hasn't
    room.submittedPlayerIds = ["host_AFK99", "p_noam"];

    const hostView = createInputScreen(
      room,
      "host",
      "host_AFK99",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "he" },
    );
    document.body.appendChild(hostView.element);

    const earlyBtn = hostView.element.querySelector<HTMLButtonElement>("#btn-finish-round-early");
    // 0 active humans pending -> immediate finish label, not "1 player left"
    expect(earlyBtn?.textContent).toContain("סיים סיבוב עכשיו");
    const danChip = hostView.element.querySelector<HTMLElement>('[data-player-chip-id="p_dan"]');
    expect(danChip?.textContent).toContain("לא פעיל");
    expect(hostView.element.querySelector("#submitted-counter")?.textContent).toBe(
      "הוגשו 2 מתוך 2",
    );

    hostView.dispose();
  });

  it("renders Away badge on Results leaderboardCard while preserving score and rank", () => {
    const room = makeInputRoom({ phase: "results" });
    const card = createLeaderboardCard({
      initialRoom: room,
      localPlayerId: "host_AFK99",
      previousRanks: new Map([
        ["p_dan", 1],
        ["host_AFK99", 2],
        ["p_noam", 3],
      ]),
      canHostKick: true,
      getFallbackFocusTarget: () => null,
      onArmKick: vi.fn(),
    });
    document.body.appendChild(card.element);

    const danRow = card.element.querySelector<HTMLElement>('[data-leaderboard-player-id="p_dan"]');
    expect(danRow).not.toBeNull();
    expect(danRow?.textContent).toContain("#1");
    expect(danRow?.textContent).toContain("420");
    const badge = danRow?.querySelector<HTMLElement>('[data-away-badge="true"]');
    expect(badge?.textContent).toContain("Away");

    // Re-renders cleanly when Dan returns from AFK
    const returnedRoom = makeInputRoom({ phase: "results" });
    returnedRoom.players["p_dan"] = {
      ...returnedRoom.players["p_dan"]!,
      isAfkBenched: false,
      consecutiveMissedRounds: 0,
    };
    card.render(returnedRoom);
    const updatedDanRow = card.element.querySelector<HTMLElement>(
      '[data-leaderboard-player-id="p_dan"]',
    );
    expect(updatedDanRow?.querySelector('[data-away-badge="true"]')).toBeNull();

    card.dispose();
  });

  it("auto-benches idle player after 2 consecutive misses in finalizeRound and unbenches via returnPlayerFromAfk or recordHostSubmission with toast & SR announcements", async () => {
    const state = createInitialSessionState();
    state.role = "host";
    state.localPlayerId = "host_AFK99";
    state.isSoloSession = false;
    state.room = createRoomState("AFK99", { hostPlays: true });
    state.room.phase = "input";
    state.room.round = 2;
    state.room.roundToken = 2;
    state.room.roundRemainingMs = 20_000;
    state.room.players = {
      host_AFK99: makePlayer({ id: "host_AFK99", nickname: "Maya", isHost: true, score: 100 }),
      p_dan: makePlayer({
        id: "p_dan",
        nickname: "Dan",
        score: 420,
        consecutiveMissedRounds: 1,
      }),
    };
    state.room.submissions[2] = {
      host_AFK99: {
        playerId: "host_AFK99",
        rawName: "תמר",
        normalizedName: "תמר",
        submittedAt: 1000,
      },
    };

    const showToast = vi.fn();
    const db = createNameDatabase({ תמר: 500, נועה: 1200 });
    const broadcastHostRoom = vi.fn();
    const patchActiveRoomView = vi.fn();
    const patchInputRoomView = vi.fn();

    const orchestrator = createRoundOrchestrator({
      state,
      services: {
        connectivity: {
          isOnline: () => true,
          isOffline: () => false,
          subscribe: () => () => {},
          dispose: () => {},
        },
        toastController: {
          element: document.createElement("div"),
          showToast,
          dismissToast: vi.fn(),
          dismissToastByTag: vi.fn(),
          getActiveTag: () => null,
          syncBottomOffset: vi.fn(),
          handleScreenUnmount: vi.fn(),
          dispose: vi.fn(),
        },
        isDisposed: () => false,
        getActiveUiLocale: () => "en",
      },
      profile: {
        getPreferredAvatar: () => ({ emoji: "🦁", color: "amber" }),
      },
      playCue: vi.fn(),
      getSyncDb: () => db,
      ensureHostDb: async () => db,
      getNamesDbLoadErrToast: () => "db error",
      getActiveCountry: () => "IL",
      getActiveNormalizer: () => ({
        country: "IL",
        normalize: (raw: string) => raw.trim(),
        toDedupeKey: (raw: string) => raw.trim(),
      }),
      broadcastHostRoom,
      syncScreenView: vi.fn(),
      patchActiveRoomView,
      patchInputRoomView,
      leaveToHome: vi.fn(),
      stopPhaseTimer: vi.fn(),
      computeCurrentRemainingMs: () => 20_000,
      startSyncedPhaseTimer: vi.fn(),
      setRoundExtensionsUsed: vi.fn(),
      setResultsAutoAdvancePauseReason: vi.fn(),
      resetResultsAutoAdvanceTracking: vi.fn(),
      stopResultsAutoAdvanceIfIneligible: () => false,
      clearBotTimeouts: vi.fn(),
      clearPendingBotGuesses: vi.fn(),
      deletePendingBotGuess: vi.fn(),
      scheduleBotSubmissions: vi.fn(),
      fastForwardPendingBots: vi.fn(),
      flushPendingBotGuesses: vi.fn(),
      areAllActiveHumansSubmitted: () => false,
    });

    // Finalizing Round 2 gives Dan his 2nd consecutive no_submission -> auto-benched
    await orchestrator.finalizeRound();
    expect(state.room.players["p_dan"]?.isAfkBenched).toBe(true);
    expect(state.room.players["p_dan"]?.consecutiveMissedRounds).toBe(2);
    expect(state.room.players["p_dan"]?.score).toBe(420);
    expect(showToast).toHaveBeenCalledWith("Dan was marked Away after 2 missed rounds");

    // One-tap return clears AFK status and preserves score
    showToast.mockClear();
    expect(orchestrator.returnPlayerFromAfk("p_dan")).toBe(true);
    expect(state.room.players["p_dan"]?.isAfkBenched).toBe(false);
    expect(state.room.players["p_dan"]?.consecutiveMissedRounds).toBe(0);
    expect(state.room.players["p_dan"]?.score).toBe(420);
    expect(showToast).toHaveBeenCalledWith("Dan is back in active play");

    // Re-bench Dan and verify submitting a guess through recordHostSubmission unbenches automatically
    showToast.mockClear();
    state.room.phase = "input";
    state.room.round = 3;
    state.room.submissions[3] = {};
    state.room.submittedPlayerIds = [];
    state.room.players["p_dan"]!.isAfkBenched = true;
    state.room.players["p_dan"]!.consecutiveMissedRounds = 2;

    orchestrator.recordHostSubmission("p_dan", 3, "נועה");
    expect(state.room.players["p_dan"]?.isAfkBenched).toBe(false);
    expect(state.room.players["p_dan"]?.consecutiveMissedRounds).toBe(0);
    expect(state.room.players["p_dan"]?.score).toBe(420);
    expect(showToast).toHaveBeenCalledWith("Dan is back in active play");
  });

  it("announces inactivity benching once via announcePolite on #away-banner transition without moving focus or overwriting finalizing", () => {
    const initialRoom = makeInputRoom();
    initialRoom.players["p_dan"] = {
      ...initialRoom.players["p_dan"]!,
      isAfkBenched: false,
      consecutiveMissedRounds: 0,
    };

    const view = createInputScreen(
      initialRoom,
      "player",
      "p_dan",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onReturnFromAfk: vi.fn(() => true),
      },
      { locale: "en" },
    );
    document.body.appendChild(view.element);

    const guessInput = view.element.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    const politeSpy = vi.spyOn(announcer, "announcePolite");

    // Transition local player into isAfkBenched: true -> announces once without moving focus
    const benchedRoom = makeInputRoom({ version: initialRoom.version + 1 });
    view.patchRoom(benchedRoom);

    const expectedDesc = t("input.awayBannerDesc", { score: "420" });
    const expectedAnnouncement = `${t("input.awayBannerTitle")}. ${expectedDesc} ${t("input.awayGuessHelper")}`;
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(politeSpy).toHaveBeenLastCalledWith(expectedAnnouncement);
    expect(document.activeElement).toBe(guessInput);

    // Subsequent patchRoom updates while banner remains visible must not re-announce
    view.patchRoom(makeInputRoom({ version: initialRoom.version + 2, roundRemainingMs: 18_000 }));
    expect(politeSpy).toHaveBeenCalledTimes(1);

    // Unbenching then re-benching announces again once
    const unbenchedRoom = makeInputRoom({ version: initialRoom.version + 3 });
    unbenchedRoom.players["p_dan"] = {
      ...unbenchedRoom.players["p_dan"]!,
      isAfkBenched: false,
      consecutiveMissedRounds: 0,
    };
    view.patchRoom(unbenchedRoom);
    expect(politeSpy).toHaveBeenCalledTimes(1);

    view.patchRoom(makeInputRoom({ version: initialRoom.version + 4 }));
    expect(politeSpy).toHaveBeenCalledTimes(2);
    expect(politeSpy).toHaveBeenLastCalledWith(expectedAnnouncement);

    // Finalizing transition hides #away-banner and announces finalizing state instead
    const finalizingRoom = makeInputRoom({
      version: initialRoom.version + 5,
      phase: "finalizing",
      isFinalizingRound: true,
    });
    view.patchRoom(finalizingRoom);
    expect(politeSpy).toHaveBeenCalledTimes(3);
    expect(politeSpy.mock.lastCall?.[0]).not.toBe(expectedAnnouncement);

    view.dispose();
  });
});
