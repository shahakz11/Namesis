import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { saveHostSession } from "@/network/matchRecorder";
import { HOST_SESSION_STORAGE_KEY } from "@/network/protocol";
import { clearHostSession, loadHostSession } from "@/network/storage/sessions";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("Host Session Persistence & Resume", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("displays Resume Hosted Room banner on reload across phases, hides it on ?room= deep link, and prunes corrupted records", () => {
    const now = Date.now();
    for (const phase of ["lobby", "countdown", "input", "results"] as const) {
      const savedRoom = createRoomState("HST12", { hostPlays: true });
      savedRoom.phase = phase;
      savedRoom.round = 2;
      savedRoom.players["host_HST12"] = makePlayer({
        id: "host_HST12",
        nickname: "דני",
        isHost: true,
        score: 100,
      });
      savedRoom.players["p_guest"] = makePlayer({
        id: "p_guest",
        nickname: "יעל",
        score: 70,
      });

      saveHostSession({
        roomCode: "HST12",
        relayHostToken: "tok_phase_test",
        hostNickname: "דני",
        localPlayerId: "host_HST12",
        room: savedRoom,
        savedAt: now,
      });

      const dispose = mountNamesisApp(root);
      const banner = root.querySelector("#resume-host-session-banner");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("HST12");
      const dismissHostBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume-host");
      expect(dismissHostBtn).not.toBeNull();
      expect(dismissHostBtn?.textContent?.trim()).toBe("התעלם");
      expect(dismissHostBtn?.getAttribute("aria-label")).toBe("התעלם מהמשך אירוח החדר");
      expect(
        dismissHostBtn
          ?.getAttribute("aria-label")
          ?.startsWith(dismissHostBtn.textContent?.trim() ?? ""),
      ).toBe(true);
      dispose();
    }

    // Hidden when guest ?room= deep link is active
    window.history.replaceState({}, "", "/?room=ABCDE");
    const disposeDeep = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    disposeDeep();
    window.history.replaceState({}, "", "/");

    // Corrupted record is automatically deleted without throwing
    clearHostSession();
    localStorage.setItem(HOST_SESSION_STORAGE_KEY, "{corrupted-json");
    const disposeCorrupt = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
    disposeCorrupt();
  });

  it("resumes host room in input phase, passes relayHostToken, marks remote humans disconnected until REJOIN, restarts timer & bots, and clears on exit", async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);

    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCbs | null = null;
    const startSpy = vi.fn();

    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => {
      capturedHostCbs = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return "RSM88";
        },
        get relayHostToken() {
          return "tok_saved_88";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string, persistedToken?: string) {
          startSpy(code, persistedToken);
          cbs.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const savedRoom = createRoomState("RSM88", {
      hostPlays: true,
      roundDurationSec: 30,
    });
    savedRoom.phase = "input";
    savedRoom.round = 2;
    savedRoom.roundToken = 2;
    savedRoom.roundEndsAt = baseNow + 15_000;
    savedRoom.roundRemainingMs = 15_000;
    savedRoom.players["host_RSM88"] = makePlayer({
      id: "host_RSM88",
      nickname: "אביב",
      isHost: true,
      score: 120,
    });
    savedRoom.players["p_remote"] = makePlayer({
      id: "p_remote",
      nickname: "יעל",
      score: 95,
      connected: true,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "בוט-אלון",
      isBot: true,
      score: 50,
      connected: true,
    });

    saveHostSession({
      roomCode: "RSM88",
      relayHostToken: "tok_saved_88",
      hostNickname: "אביב",
      localPlayerId: "host_RSM88",
      room: savedRoom,
      savedAt: baseNow,
    });

    const dispose = mountNamesisApp(root);
    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
    expect(resumeBtn).not.toBeNull();
    resumeBtn!.click();

    // HostTransport.start receives original room code + persisted relayHostToken
    expect(startSpy).toHaveBeenCalledWith("RSM88", "tok_saved_88");

    // Input screen mounted with restored timer (~15s) and original scores preserved
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("15");
    const persistedAfterResume = loadHostSession();
    expect(persistedAfterResume?.room.players["p_remote"]?.connected).toBe(false);
    expect(persistedAfterResume?.room.players["p_remote"]?.score).toBe(95);
    expect(persistedAfterResume?.room.players["host_RSM88"]?.score).toBe(120);

    // Remote player reconnects via REJOIN and keeps their exact seat & score
    expect(capturedHostCbs).not.toBeNull();
    const joinDecision = capturedHostCbs!.onClientJoin("p_remote", "יעל", true);
    expect(joinDecision.accepted).toBe(true);
    expect(loadHostSession()?.room.players["p_remote"]?.connected).toBe(true);
    expect(loadHostSession()?.room.players["p_remote"]?.score).toBe(95);

    // Timer ticks down and bot submits during the resumed input phase
    await vi.advanceTimersByTimeAsync(3200);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBeLessThan(15);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(loadHostSession()?.room.submittedPlayerIds).toContain("bot_1");

    // Confirming exit from header back button clears the saved host session
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    expect(exitBtn.hidden).toBe(false);
    exitBtn.click();

    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!;
    expect(confirmExitBtn).not.toBeNull();
    confirmExitBtn.click();

    expect(loadHostSession()).toBeNull();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();

    dispose();
    vi.useRealTimers();
  });

  it("clears saved host session when returning home from podium", () => {
    const now = Date.now();
    const savedRoom = createRoomState("PDM01", { hostPlays: true });
    savedRoom.phase = "podium";
    savedRoom.round = savedRoom.settings.roundsCount;
    savedRoom.players["host_PDM01"] = makePlayer({
      id: "host_PDM01",
      nickname: "אביב",
      isHost: true,
      score: 300,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "בוט-נועה",
      isBot: true,
      score: 150,
    });

    saveHostSession({
      roomCode: "PDM01",
      relayHostToken: "tok_podium_1",
      hostNickname: "אביב",
      localPlayerId: "host_PDM01",
      room: savedRoom,
      savedAt: now,
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

    const returnHomeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(returnHomeBtn).not.toBeNull();
    returnHomeBtn!.click();

    // Party host podium exit now requires confirmation before clearing the saved session
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    expect(loadHostSession()).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();

    expect(loadHostSession()).toBeNull();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    dispose();
  });
});

describe("Host Pause, Resume, and +15s Timer Extension", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("pauses and resumes host input round without losing draft text, blocks bots/auto-finalize/SUBMIT_GUESS while paused, and finishes bots after resume", () => {
    vi.useFakeTimers();

    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCbs | null = null;
    const broadcasts: RoomState[] = [];

    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => {
      capturedHostCbs = cbs;
      return {
        get roomCode() {
          return "PAUSE";
        },
        get status() {
          return "ready" as const;
        },
        get relayHostToken() {
          return "host-token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start: vi.fn(),
        reconnect: vi.fn(),
        broadcast: vi.fn((roomSnapshot: RoomState) => {
          broadcasts.push(structuredClone(roomSnapshot));
        }),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    // Create host party room, enable hostPlays, add 1 bot and 1 remote player
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    expect(capturedHostCbs).not.toBeNull();
    const joinRes = capturedHostCbs!.onClientJoin("p_remote", "נועה", false);
    expect(joinRes.accepted).toBe(true);

    // Start round -> 3s countdown -> input phase (30s)
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3100);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;

    expect(guessInput).not.toBeNull();
    expect(pauseBtn).not.toBeNull();
    expect(pauseBtn.className).toContain("min-h-[44px]");
    expect(pausedBanner.hidden).toBe(true);

    // Type a draft and let 2s elapse
    guessInput.value = "עתל";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(2000);
    const secsBeforePause = Number(root.querySelector("#timer-seconds")!.textContent);
    expect(secsBeforePause).toBeLessThanOrEqual(29);
    expect(secsBeforePause).toBeGreaterThanOrEqual(27);

    // Pause the round
    pauseBtn.click();

    const pausedBroadcast = broadcasts[broadcasts.length - 1]!;
    expect(pausedBroadcast.isPaused).toBe(true);
    expect(pausedBroadcast.roundEndsAt).toBeNull();
    expect(pausedBroadcast.roundRemainingMs).toBeGreaterThan(25_000);

    expect(pausedBanner.hidden).toBe(false);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("המשך סיבוב");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתל");
    expect(guessInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);

    // Reject incoming remote SUBMIT_GUESS while paused
    capturedHostCbs!.onClientSubmit("p_remote", 1, "אחיתופל");
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 0");

    // Advance 60s while paused: timer must stay frozen, bots must not submit, round must not finalize
    const frozenText = root.querySelector("#timer-seconds")!.textContent;
    vi.advanceTimersByTime(60_000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe(frozenText);
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 0");
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    // Resume the round
    pauseBtn.click();

    const resumedBroadcast = broadcasts[broadcasts.length - 1]!;
    expect(resumedBroadcast.isPaused).toBe(false);
    expect(typeof resumedBroadcast.roundEndsAt).toBe("number");
    expect(pausedBanner.hidden).toBe(true);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("השהה סיבוב");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתל");
    expect(guessInput.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    // After resuming, timer ticks down and bot eventually submits
    vi.advanceTimersByTime(25_000);
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBeLessThan(
      Number(frozenText) - 10,
    );
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 1");

    cleanup();
  });

  it("extends timer by +15s up to 3 times per round (+45s cap) without destroying #inp-guess and allows finishing a paused round early", async () => {
    vi.useFakeTimers();
    const cleanup = mountNamesisApp(root);

    // Multiplayer host room with host playing + 3 bots
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3100);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const extendBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const earlyFinishBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;

    expect(extendBtn).not.toBeNull();
    expect(extendBtn.className).toContain("min-h-[44px]");
    expect(extendBtn.disabled).toBe(false);
    const extendLabel = extendBtn.querySelector("span")?.textContent?.trim();
    expect(extendLabel).toBe("15 שנ׳");
    expect(extendBtn.getAttribute("aria-label")).toBe("15 שנ׳ נוספות לסיבוב");
    expect(extendBtn.getAttribute("aria-label")?.startsWith(extendLabel ?? "")).toBe(true);

    guessInput.value = "תמרה";

    // Click +15s three times (30 -> 45 -> 60 -> 75)
    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(45);
    expect(extendBtn.disabled).toBe(false);

    // Pause, then apply 2nd and 3rd +15s extensions while paused
    pauseBtn.click();
    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(60);
    expect(extendBtn.disabled).toBe(false);

    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(75);
    expect(extendBtn.disabled).toBe(true); // Capped at 3 extensions (+45s)

    // 4th click (even if forced) must not add more time
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("תמרה");

    // End the paused round early via #btn-finish-round-early (two-tap confirm since human hasn't submitted)
    expect(earlyFinishBtn.disabled).toBe(false);
    earlyFinishBtn.click();
    const confirmEarlyBtn = root.querySelector<HTMLButtonElement>(
      "#btn-confirm-finish-round-early",
    )!;
    expect(confirmEarlyBtn).not.toBeNull();
    expect(root.querySelector<HTMLElement>("#early-finish-confirm-bar")!.hidden).toBe(false);
    confirmEarlyBtn.click();
    await vi.advanceTimersByTimeAsync(100);

    // Transitions cleanly to results screen (next-round button present)
    expect(root.querySelector("#btn-next-round")).not.toBeNull();

    cleanup();
  });

  it("synchronizes pause, resume, +15s extension without clamping, and paused reconnect on remote clients", () => {
    vi.useFakeTimers();

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return {
            state: "idle" as const,
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "SYNC1";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const makeRemoteRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("SYNC1", { hostPlays: false, roundDurationSec: 30 });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      return { ...r, ...overrides };
    };

    // 1. Reconnect directly into a paused input round via JOIN_ACK
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 5,
        isPaused: true,
        roundRemainingMs: 18_000,
        roundTotalDurationMs: 30_000,
        roundEndsAt: null,
      }),
    });

    // Host-only controls must NOT appear on player screen
    expect(root.querySelector("#btn-toggle-pause")).toBeNull();
    expect(root.querySelector("#btn-extend-timer")).toBeNull();
    expect(root.querySelector("#btn-finish-round-early")).toBeNull();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;

    expect(pausedBanner.hidden).toBe(false);
    expect(guessInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("18");

    // Timer must stay frozen while paused
    vi.advanceTimersByTime(5000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("18");

    // 2. Host resumes -> client unlocks input and starts ticking
    const resumeNow = Date.now();
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 6,
        isPaused: false,
        roundRemainingMs: 18_000,
        roundTotalDurationMs: 30_000,
        roundEndsAt: resumeNow + 18_000,
      }),
      resumeNow,
    );

    expect(pausedBanner.hidden).toBe(true);
    expect(guessInput.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    // Focus input & type draft
    guessInput.focus();
    guessInput.value = "אחינועם";
    vi.advanceTimersByTime(2000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("16");

    // 3. Host clicks +15s twice (total 60s, remaining 46s > roundDurationSec 30s) -> must NOT clamp!
    const extendNow = Date.now();
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 7,
        isPaused: false,
        roundRemainingMs: 46_000,
        roundTotalDurationMs: 60_000,
        roundEndsAt: extendNow + 46_000,
      }),
      extendNow,
    );

    expect(root.querySelector("#timer-seconds")!.textContent).toBe("46");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחינועם");
    expect(document.activeElement).toBe(guessInput);

    // 4. Host pauses again -> draft text and element identity preserved
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 8,
        isPaused: true,
        roundRemainingMs: 44_000,
        roundTotalDurationMs: 60_000,
        roundEndsAt: null,
      }),
      Date.now(),
    );

    expect(pausedBanner.hidden).toBe(false);
    expect(guessInput.disabled).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחינועם");
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("44");

    cleanup();
  });
});

describe("Debounced Host Nickname & Coalesced Host Storage", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("debounces host nickname broadcasts in party mode and flushes on blur, startGame, and dispose", () => {
    vi.useFakeTimers();

    const broadcastSpy = vi.fn();
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "tok_nick";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: broadcastSpy,
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    // Enable hostPlays and add a bot so Start is enabled
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    vi.advanceTimersByTime(250);
    broadcastSpy.mockClear();

    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(hostNickInput).not.toBeNull();

    // Typing multiple characters does not broadcast until 250ms elapses
    for (const partial of ["ד", "דנ", "דנה", "דנה ", "דנה ל"]) {
      hostNickInput.value = partial;
      hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(hostNickInput.value).toBe("דנה ל");
    expect(broadcastSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(249);
    expect(broadcastSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#player-list")?.textContent).toContain("דנה ל");

    // Blur flushes immediately without waiting 250ms
    broadcastSpy.mockClear();
    hostNickInput.value = "אביב";
    hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(broadcastSpy).not.toHaveBeenCalled();
    hostNickInput.dispatchEvent(new Event("blur"));
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#player-list")?.textContent).toContain("אביב");

    // Advancing timers after blur does not double-fire
    vi.advanceTimersByTime(300);
    expect(broadcastSpy).toHaveBeenCalledTimes(1);

    // Clicking Start immediately after typing flushes nickname before startRound broadcasts
    broadcastSpy.mockClear();
    hostNickInput.value = "מארח על";
    hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(broadcastSpy).not.toHaveBeenCalled();

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(broadcastSpy).toHaveBeenCalledTimes(2);
    const startRoomArg = broadcastSpy.mock.calls[1]?.[0] as RoomState;
    expect(startRoomArg.phase).toBe("countdown");
    const hostPlayer = Object.values(startRoomArg.players).find((p) => p.isHost);
    expect(hostPlayer?.nickname).toBe("מארח על");

    // Standalone LobbyView dispose flushes pending change and clears timer so no stale callback fires
    const onNick = vi.fn();
    const standaloneRoom = createRoomState("DSP01", { hostPlays: true });
    const lobbyView = createLobbyScreen(
      standaloneRoom,
      "host",
      "host_DSP01",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: onNick,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    const standaloneInput = lobbyView.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    standaloneInput.value = "תמר";
    standaloneInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onNick).not.toHaveBeenCalled();
    lobbyView.dispose();
    expect(onNick).toHaveBeenCalledTimes(1);
    expect(onNick).toHaveBeenCalledWith("תמר");
    vi.advanceTimersByTime(500);
    expect(onNick).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("coalesces rapid submission storage writes, flushes on pagehide, cancels on clearHostSession/dispose, and skips host storage in solo mode", () => {
    vi.useFakeTimers();

    let capturedHostCbs: Parameters<typeof createHostTransport>[0] | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCbs = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "tok_coalesce";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const hostStorageWrites = (): number =>
      setItemSpy.mock.calls.filter(([key]) => key === HOST_SESSION_STORAGE_KEY).length;

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    // createHostSession flushes immediately
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()).not.toBeNull();

    // onClientJoin flushes immediately
    expect(capturedHostCbs).not.toBeNull();
    capturedHostCbs!.onClientJoin("p_1", "אלון", false);
    capturedHostCbs!.onClientJoin("p_2", "נועה", false);
    capturedHostCbs!.onClientJoin("p_3", "יואב", false);
    expect(hostStorageWrites()).toBe(4);

    // Rapid lobby setting edits coalesce into a single storage write
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="7"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="45"]')!.click();
    expect(hostStorageWrites()).toBe(0);
    vi.advanceTimersByTime(250);
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()?.room.settings.roundsCount).toBe(7);

    // Start game -> countdown (immediate) -> input (immediate)
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(hostStorageWrites()).toBe(1);
    vi.advanceTimersByTime(3200);
    expect(hostStorageWrites()).toBe(2);
    expect(loadHostSession()?.room.phase).toBe("input");

    // Multiple rapid submissions coalesce into a single storage write after 250ms
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_1", 1, "עתליה");
    capturedHostCbs!.onClientSubmit("p_2", 1, "מתושלח");
    expect(hostStorageWrites()).toBe(0);
    vi.advanceTimersByTime(250);
    expect(hostStorageWrites()).toBe(1);
    const afterSubs = loadHostSession();
    expect(afterSubs?.room.submittedPlayerIds).toContain("p_1");
    expect(afterSubs?.room.submittedPlayerIds).toContain("p_2");

    // Deferred write flushes synchronously on pagehide and does not double-write at 250ms
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_1", 1, "עמרי");
    expect(hostStorageWrites()).toBe(0);
    window.dispatchEvent(new Event("pagehide"));
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()?.room.submissions[1]?.["p_1"]?.rawName).toBe("עמרי");
    vi.advanceTimersByTime(300);
    expect(hostStorageWrites()).toBe(1);

    // Confirming exit cancels any queued storage write so a delayed timer cannot resurrect it
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_2", 1, "יובל");
    expect(hostStorageWrites()).toBe(0);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(loadHostSession()).toBeNull();
    vi.advanceTimersByTime(500);
    expect(loadHostSession()).toBeNull();
    expect(hostStorageWrites()).toBe(0);

    // Solo mode never writes HOST_SESSION_STORAGE_KEY at all
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput.value = "גיא";
    soloNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(4000);
    expect(hostStorageWrites()).toBe(0);
    expect(loadHostSession()).toBeNull();

    dispose();
  });
});
