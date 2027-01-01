import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSoundController } from "@/audio";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { createClientTransport } from "@/network/clientTransport";
import { INVALID_REJOIN_REASON } from "@/network/protocol";
import {
  clearPlayerSession,
  loadPlayerSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { createHostReconnectingOverlay } from "./modals";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

const { soundPlaySpy } = vi.hoisted(() => ({ soundPlaySpy: vi.fn() }));

vi.mock("@/audio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/audio")>();
  const { createAudioMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createAudioMockModule(actual, soundPlaySpy);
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

describe("State-driven Reconnect Overlay & Confirmed Guess Delivery", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    soundPlaySpy.mockClear();
    vi.mocked(createSoundController).mockClear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders retrying progress, transitions to static offline recovery with Retry CTA, and handles room_closed copy", () => {
    const onReturnHome = vi.fn();
    const onRetry = vi.fn();

    const overlay = createHostReconnectingOverlay(root, {
      onReturnHome,
      onRetry,
      initialState: { status: "reconnecting", attempt: 2, maxAttempts: 3, reason: null },
    });

    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting")!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("data-reconnect-state")).toBe("reconnecting");
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 2 מתוך 3",
    );
    expect(dialog.querySelector("#btn-reconnect-retry")).toBeNull();
    expect(dialog.querySelector("#btn-reconnect-return-home")).not.toBeNull();

    // Transition to terminal offline (connection_lost): spinner stops, static warning icon + Retry button appear
    overlay.update({ status: "offline", attempt: 3, maxAttempts: 3, reason: "connection_lost" });
    expect(dialog.getAttribute("data-reconnect-state")).toBe("offline");
    expect(dialog.querySelector(".animate-spin")).toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-title")?.textContent).toBe(
      "החיבור למארח אבד",
    );
    expect(dialog.querySelector<HTMLElement>("#overlay-reconnecting-progress")?.hidden).toBe(true);

    const retryBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-retry")!;
    const returnHomeBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-return-home")!;
    expect(retryBtn).not.toBeNull();
    expect(returnHomeBtn).not.toBeNull();
    expect(document.activeElement).toBe(retryBtn);

    retryBtn.click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Room closed variant updates heading & copy cleanly
    overlay.update({ status: "offline", attempt: 0, maxAttempts: 3, reason: "room_closed" });
    expect(dialog.querySelector("#overlay-reconnecting-title")?.textContent).toBe("החדר נסגר");
    expect(dialog.querySelector(".animate-spin")).toBeNull();

    // Retrying again restores spinner & attempt progress
    overlay.update({ status: "reconnecting", attempt: 1, maxAttempts: 3, reason: null });
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 1 מתוך 3",
    );
    expect(dialog.querySelector("#btn-reconnect-retry")).toBeNull();

    overlay.close();
  });

  it("enters sending state on async submitGuess, unlocks with preserved text & alert on failure, and locks on confirmation or SYNC_ROOM", async () => {
    let resolveFirst!: (ok: boolean) => void;
    let resolveSecond!: (ok: boolean) => void;
    const onSubmitGuess = vi
      .fn<(guess: string) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const room = createRoomState("DELV1", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30000;
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "יעל" });

    const inputView = createInputScreen(room, "player", "p_guest", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const errorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = submitBtn.closest("form")!;

    // 1. Submit -> enters sending state without locking or destroying #inp-guess
    inputEl.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledWith("עתליה");
    expect(root.querySelector("#inp-guess")).toBe(inputEl);
    expect(inputEl.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.getAttribute("aria-busy")).toBe("true");
    expect(submitBtn.textContent).toContain("שולח");

    // 2. Delivery fails -> unlocks input with typed text preserved, shows inline alert, re-enables submit
    resolveFirst(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("#inp-guess")).toBe(inputEl);
    expect(inputEl.value).toBe("עתליה");
    expect(inputEl.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.getAttribute("aria-busy")).toBeNull();
    expect(errorEl.hidden).toBe(false);
    expect(errorEl.getAttribute("role")).toBeNull();
    expect(errorEl.getAttribute("aria-live")).toBeNull();
    expect(inputEl.getAttribute("aria-invalid")).toBe("true");
    const activeAnnouncer = getActiveAnnouncerElement();
    const assertiveText = Array.from(
      activeAnnouncer?.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]') ??
        [],
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(assertiveText).toBe(errorEl.textContent);

    // 3. Retry submit -> SYNC_ROOM confirms player ID in submittedPlayerIds -> locks cleanly
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(submitBtn.disabled).toBe(true);

    const syncedRoom: RoomState = {
      ...room,
      version: room.version + 1,
      submittedPlayerIds: ["p_guest"],
    };
    inputView.patchRoom(syncedRoom);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");

    // Late resolution of second promise does not throw or overwrite locked card
    resolveSecond(false);
    await Promise.resolve();
    expect(root.querySelector("#inp-guess")).toBeNull();
    inputView.dispose();
  });

  it("app integration: does not play submit SFX or lock on failed submitGuess, plays SFX on success, and wires Retry to clientTransport.reconnect()", async () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    let currentReconnectState: {
      state: "idle" | "reconnecting" | "offline";
      attempt: number;
      maxAttempts: number;
      reason: "connection_lost" | "room_closed" | null;
    } = { state: "idle", attempt: 0, maxAttempts: 3, reason: null };

    const submitGuessMock = vi
      .fn<(round: number, guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const reconnectMock = vi.fn(() => {
      currentReconnectState = { state: "reconnecting", attempt: 1, maxAttempts: 3, reason: null };
      capturedCallbacks?.onReconnectStateChange?.(currentReconnectState);
      return true;
    });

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
          return currentReconnectState;
        },
        connect: vi.fn(),
        reconnect: reconnectMock,
        submitGuess: submitGuessMock,
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    // Join room as guest
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "CONF1";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const inputRoom = createRoomState("CONF1", { hostPlays: false, roundDurationSec: 30 });
    inputRoom.phase = "input";
    inputRoom.round = 1;
    inputRoom.roundRemainingMs = 30000;
    inputRoom.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_yael",
      accepted: true,
      assignedNickname: "יעל",
      room: inputRoom,
    });
    soundPlaySpy.mockClear();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const form = submitBtn.closest("form")!;

    // 1. Failed delivery: never locks card, never plays submit audio, preserves text with inline alert
    guessInput.value = "אחיתופל";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחיתופל");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);
    expect(soundPlaySpy).not.toHaveBeenCalledWith("submit", undefined);

    // 2. Successful delivery: locks card and plays submit audio once
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(2);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);

    // 3. Reconnect overlay transitions: reconnecting (attempt 1/3) -> offline -> Retry calls reconnect()
    currentReconnectState = { state: "reconnecting", attempt: 1, maxAttempts: 3, reason: null };
    capturedCallbacks!.onReconnectStateChange?.(currentReconnectState);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 1 מתוך 3",
    );

    currentReconnectState = {
      state: "offline",
      attempt: 3,
      maxAttempts: 3,
      reason: "connection_lost",
    };
    capturedCallbacks!.onReconnectStateChange?.(currentReconnectState);
    capturedCallbacks!.onHostDisconnected();
    expect(dialog.querySelector(".animate-spin")).toBeNull();
    const retryBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-retry")!;
    expect(retryBtn).not.toBeNull();

    retryBtn.click();
    expect(reconnectMock).toHaveBeenCalledTimes(1);
    expect(dialog.getAttribute("data-reconnect-state")).toBe("reconnecting");
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();

    cleanup();
  });
});

describe("Inline Join Recovery Bar & Friendly Rejoin Fallback", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("shows inline recovery actions only for form errors, disables retry while joining, keeps room code on retry, and reveals/clears #inp-room on deep-link failure", () => {
    const onJoinRoom = vi.fn();
    const onCreateHostRoom = vi.fn();
    const onClearDeepLink = vi.fn();

    const homeView = createHomeScreen(
      {
        initialRoomCode: "K7P2M",
        initialNickname: "אליס",
        isDeepLinked: true,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom,
        onJoinRoom,
        onClearDeepLink,
      },
    );
    root.appendChild(homeView.element);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const roomWrapper = roomInput.parentElement!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const clearRoomBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "החלף חדר",
    )!;

    // Initially deep-linked: room input is hidden and header clearRoomBtn is visible
    expect(roomWrapper.classList.contains("hidden")).toBe(true);
    expect(banner.hidden).toBe(true);
    expect(clearRoomBtn.hidden).toBe(false);

    // Validation errors ("room" / "nick") do NOT show recovery actions, keep clearRoomBtn visible, and preserve aria-describedby
    homeView.updateJoinStatus(false, "הכינוי חייב להיות באורך 2 עד 18 תווים", "nick");
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector("#home-error-recovery-actions")).toBeNull();
    expect(clearRoomBtn.hidden).toBe(false);
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomWrapper.classList.contains("hidden")).toBe(true);

    // Form/network error reveals #inp-room with K7P2M intact, hides duplicate header clearRoomBtn, and renders all 3 recovery buttons
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(banner.hidden).toBe(false);
    expect(roomWrapper.classList.contains("hidden")).toBe(false);
    expect(clearRoomBtn.hidden).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    const retryBtn = banner.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    const changeCodeBtn = banner.querySelector<HTMLButtonElement>("#btn-home-change-code")!;
    const createRoomBtn = banner.querySelector<HTMLButtonElement>("#btn-home-create-from-error")!;
    expect(retryBtn.textContent).toContain("נסה שוב");
    expect(changeCodeBtn.textContent).toContain("הזן קוד אחר");
    expect(createRoomBtn.textContent).toContain("פתח חדר חדש");
    expect(retryBtn.hidden).toBe(false);
    expect(retryBtn.disabled).toBe(false);

    // Clearing #inp-room hides #btn-home-retry-join while keeping the other recovery actions available; typing shows it again
    roomInput.value = "";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(retryBtn.hidden).toBe(true);
    expect(changeCodeBtn.hidden).toBe(false);
    expect(createRoomBtn.hidden).toBe(false);

    roomInput.value = "K7P2M";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(retryBtn.hidden).toBe(false);

    // Switching back to a validation error restores header clearRoomBtn and focuses revealed deep-link #inp-room on "room" error
    homeView.updateJoinStatus(false, "קוד חדר חייב להכיל 4 עד 6 אותיות או ספרות באנגלית", "room");
    expect(clearRoomBtn.hidden).toBe(false);
    expect(document.activeElement).toBe(roomInput);

    // Restoring form error hides clearRoomBtn again
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(clearRoomBtn.hidden).toBe(true);

    // Clicking Retry Join preserves roomInput value and calls onJoinRoom
    retryBtn.click();
    expect(roomInput.value).toBe("K7P2M");
    expect(onJoinRoom).toHaveBeenCalledTimes(1);
    expect(onJoinRoom).toHaveBeenCalledWith("K7P2M", "אליס", expect.any(Object));

    // Retry Join button is disabled while isJoining is true
    homeView.updateJoinStatus(true, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(retryBtn.disabled).toBe(true);
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(retryBtn.disabled).toBe(false);

    // Clicking Create New Room invokes onCreateHostRoom
    createRoomBtn.click();
    expect(onCreateHostRoom).toHaveBeenCalledTimes(1);

    // Clicking Enter Another Code clears roomInput, exits deep-link mode, clears banner, and focuses #inp-room
    changeCodeBtn.click();
    expect(roomInput.value).toBe("");
    expect(roomWrapper.classList.contains("hidden")).toBe(false);
    expect(clearRoomBtn.hidden).toBe(true);
    expect(banner.hidden).toBe(true);
    expect(onClearDeepLink).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(roomInput);
    expect(root.querySelector("h2")?.textContent).toContain("הצטרפות לחדר קיים");
  });

  it("preserves the failed room code on rejected deep-link rejoin so clicking Retry submits a fresh join", () => {
    window.history.replaceState({}, "", "/?room=K7P2M");
    savePlayerSession({
      playerId: "p_stale_deep",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "d".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

    vi.mocked(createClientTransport).mockImplementation((cbs) => {
      const connect = vi.fn();
      attempts.push({ cbs, connect });
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect,
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;

      // 1st attempt: automatic REJOIN on deep-link mount using saved session for K7P2M
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.connect).toHaveBeenCalledWith(
        "K7P2M",
        "p_stale_deep",
        "אליס",
        true,
        "d".repeat(64),
      );

      // Host rejects rejoin (e.g., room locked) -> deep-link exits, URL clears, but #inp-room keeps K7P2M
      attempts[0]!.cbs.onJoinAck({
        type: "JOIN_ACK",
        playerId: "p_stale_deep",
        accepted: false,
        reason: "החדר נעול על ידי המארח ולא ניתן להצטרף כרגע",
      });

      expect(window.location.search).toBe("");
      expect(roomInput.value).toBe("K7P2M");
      expect(roomInput.parentElement!.classList.contains("hidden")).toBe(false);
      const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain("החדר נעול על ידי המארח");

      const retryBtn = banner.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
      expect(retryBtn.hidden).toBe(false);

      // Clicking Retry submits a fresh join with K7P2M instead of failing room validation on an empty code
      retryBtn.click();
      expect(attempts).toHaveLength(2);
      const [retryCode, retryPlayerId, retryNick, retryIsRejoin, retryToken] =
        attempts[1]!.connect.mock.calls[0]!;
      expect(retryCode).toBe("K7P2M");
      expect(retryPlayerId).not.toBe("p_stale_deep");
      expect(retryNick).toBe("אליס");
      expect(retryIsRejoin).toBe(false);
      expect(retryToken).toBeUndefined();
    } finally {
      dispose();
      window.history.replaceState({}, "", "/");
    }
  });

  it("retries once as a fresh JOIN when REJOIN is rejected for an invalid reconnect token and succeeds on fallback", () => {
    savePlayerSession({
      playerId: "p_stale_1",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "a".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

    vi.mocked(createClientTransport).mockImplementation((cbs) => {
      const connect = vi.fn();
      attempts.push({ cbs, connect });
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect,
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const form = roomInput.closest("form")!;

    roomInput.value = "K7P2M";
    nickInput.value = "אליס";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // 1st attempt: REJOIN with saved playerId & reconnectToken
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.connect).toHaveBeenCalledWith(
      "K7P2M",
      "p_stale_1",
      "אליס",
      true,
      "a".repeat(64),
      expect.any(Object),
    );

    // Host rejects REJOIN with invalid reconnect token
    attempts[0]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_stale_1",
      accepted: false,
      reason: INVALID_REJOIN_REASON,
    });

    // 2nd attempt: automatic fresh JOIN with brand-new playerId and isRejoin=false
    expect(attempts).toHaveLength(2);
    const [retryCode, retryPlayerId, retryNick, retryIsRejoin, retryToken] =
      attempts[1]!.connect.mock.calls[0]!;
    expect(retryCode).toBe("K7P2M");
    expect(retryPlayerId).not.toBe("p_stale_1");
    expect(retryNick).toBe("אליס");
    expect(retryIsRejoin).toBe(false);
    expect(retryToken).toBeUndefined();

    // Fresh JOIN accepted -> enters room lobby
    const syncedRoom = createRoomState("K7P2M");
    syncedRoom.players[retryPlayerId as string] = makePlayer({
      id: retryPlayerId as string,
      nickname: "אליס",
    });
    attempts[1]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: retryPlayerId as string,
      accepted: true,
      assignedNickname: "אליס",
      reconnectToken: "b".repeat(64),
      room: syncedRoom,
    });

    expect(root.querySelector("#home-error-banner")).toBeNull();
    expect(loadPlayerSession()?.playerId).toBe(retryPlayerId);
    expect(loadPlayerSession()?.reconnectToken).toBe("b".repeat(64));

    dispose();
  });

  it("caps fresh JOIN fallback at one retry and shows friendly Hebrew copy without raw token jargon if fallback also fails", () => {
    savePlayerSession({
      playerId: "p_stale_2",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "c".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

    vi.mocked(createClientTransport).mockImplementation((cbs) => {
      const connect = vi.fn();
      attempts.push({ cbs, connect });
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect,
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const form = roomInput.closest("form")!;

    roomInput.value = "K7P2M";
    nickInput.value = "אליס";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // 1st attempt rejected with legacy raw token jargon
    expect(attempts).toHaveLength(1);
    attempts[0]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_stale_2",
      accepted: false,
      reason: "אסימון החיבור מחדש אינו תקף",
    });

    // Triggers exactly one fresh JOIN fallback
    expect(attempts).toHaveLength(2);
    const fallbackPlayerId = attempts[1]!.connect.mock.calls[0]![1] as string;

    // Fallback also rejected (e.g., raw token message or closed/full room) -> stops retrying, no loop!
    attempts[1]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: fallbackPlayerId,
      accepted: false,
      reason: "אסימון החיבור מחדש אינו תקף",
    });

    expect(attempts).toHaveLength(2);
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    expect(banner.hidden).toBe(false);
    const errorText = banner.querySelector<HTMLElement>("#home-error-text")?.textContent ?? "";
    expect(errorText).toBe(t("wj.INVALID_REJOIN"));
    expect(errorText).not.toContain("אסימון");
    expect(banner.querySelector("#home-error-recovery-actions")).not.toBeNull();

    dispose();
  });
});

describe("Deferred session and URL persistence until JOIN_ACK", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  const makeMockClientTransport = () => ({
    get status() {
      return "connecting" as const;
    },
    get isLocalTab() {
      return false;
    },
    get reconnectState() {
      return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
    },
    connect: vi.fn(),
    reconnect: vi.fn(() => true),
    submitGuess: vi.fn(() => Promise.resolve(true)),
    leave: vi.fn(),
    dispose: vi.fn(),
  });

  it("defers player session and URL persistence until JOIN_ACK accepted, keeping localStorage and URL clean on timeout", () => {
    vi.useFakeTimers();
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();
    clientMock.mockImplementationOnce(() => makeMockClientTransport());

    const dispose = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "NOPE1";
    nickInput.value = "דני";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    // Before JOIN_ACK, neither session nor ?room= URL is persisted
    expect(clientMock).toHaveBeenCalledTimes(1);
    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");

    // After JOIN_TIMEOUT_MS (18,000 ms), error is shown and storage/URL remain untouched
    vi.advanceTimersByTime(18_000);
    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    const errorBanner = root.querySelector<HTMLElement>("#home-error-banner");
    expect(errorBanner?.hidden).toBe(false);
    expect(errorBanner?.textContent).toContain("לא הצלחנו להתחבר לחדר");
    dispose();

    // Reloading on `/` neither auto-rejoins nor shows a phantom #resume-session-banner
    clientMock.mockClear();
    const disposeReload = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    disposeReload();
  });

  it("preserves an existing active SavedPlayerSession and URL when a new join fails via transport error or host rejection", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    const activeToken = "b".repeat(64);
    const savedAt = Date.now();
    savePlayerSession({
      roomCode: "LIVE1",
      playerId: "p_live_1",
      nickname: "נועה",
      reconnectToken: activeToken,
      savedAt,
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCbs: ClientCbs | null = null;
    const captureOnce = () => {
      clientMock.mockImplementationOnce((cbs) => {
        capturedCbs = cbs;
        return makeMockClientTransport();
      });
    };

    const dispose = mountNamesisApp(root);
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;

    // 1. Mistype another room code and fail via transport onError
    captureOnce();
    codeInput.value = "TYPO1";
    nickInput.value = "נועה";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");

    capturedCbs!.onError("PEER_UNAVAILABLE", "החדר לא זמין");
    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.playerId).toBe("p_live_1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    // 2. Mistype another room code and fail via host JOIN_ACK rejection
    captureOnce();
    codeInput.value = "TYPO2";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_temp",
      reason: "החדר מלא",
    });

    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.playerId).toBe("p_live_1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    dispose();
  });

  it("clears stale session, URL, deep-link state, and #resume-session-banner on rejected rejoin and does not auto-rejoin without a valid reconnectToken", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCbs: ClientCbs | null = null;
    const captureOnce = () => {
      clientMock.mockImplementationOnce((cbs) => {
        capturedCbs = cbs;
        return makeMockClientTransport();
      });
    };

    // 1. Rejected rejoin from #resume-session-banner clears storage and hides the banner immediately
    const expiredToken = "c".repeat(64);
    savePlayerSession({
      roomCode: "OLD01",
      playerId: "p_old_1",
      nickname: "איתמר",
      reconnectToken: expiredToken,
      savedAt: Date.now(),
    });
    const dispose1 = mountNamesisApp(root);
    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-session")!;
    expect(resumeBtn).not.toBeNull();
    captureOnce();
    resumeBtn.focus();
    resumeBtn.click();

    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_old_1",
      reason: "החדר כבר נסגר",
    });

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      "החדר כבר נסגר",
    );
    dispose1();

    // 2. Rejected auto-rejoin from ?room=OLD02 clears storage, URL, and stale deep-link UI
    savePlayerSession({
      roomCode: "OLD02",
      playerId: "p_old_2",
      nickname: "שירה",
      reconnectToken: expiredToken,
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=OLD02");

    captureOnce();
    const dispose2 = mountNamesisApp(root);
    expect(clientMock).toHaveBeenCalledTimes(2);
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_old_2",
      reason: "פג תוקף החיבור לחדר",
    });

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.closest(".hidden")).toBeNull();
    dispose2();

    // Reloading after rejected auto-rejoin opens Home cleanly without retrying
    clientMock.mockClear();
    const disposeAfterReject = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    disposeAfterReject();

    // 3. Unconfirmed saved session without reconnectToken must NOT trigger auto-rejoin on mount
    savePlayerSession({
      roomCode: "UNCF1",
      playerId: "p_uncf_1",
      nickname: "תמר",
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=UNCF1");

    const dispose3 = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    dispose3();

    // 4. Successful JOIN_ACK persists confirmed session + ?room=CODE and auto-rejoins on reload
    clearPlayerSession();
    window.history.replaceState({}, "", "/");
    const confirmedToken = "d".repeat(64);

    const dispose4 = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    captureOnce();
    codeInput.value = "GOOD1";
    nickInput.value = "אור";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");

    const lobbyRoom = createRoomState("GOOD1", { hostPlays: false });
    lobbyRoom.players["p_good_1"] = makePlayer({ id: "p_good_1", nickname: "אור 2" });
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_good_1",
      assignedNickname: "אור 2",
      reconnectToken: confirmedToken,
      room: lobbyRoom,
    });

    const persisted = loadPlayerSession();
    expect(persisted?.roomCode).toBe("GOOD1");
    expect(persisted?.playerId).toBe("p_good_1");
    expect(persisted?.nickname).toBe("אור 2");
    expect(persisted?.reconnectToken).toBe(confirmedToken);
    expect(window.location.search).toBe("?room=GOOD1");
    dispose4();

    // Refreshing the tab auto-rejoins using the confirmed reconnectToken
    clientMock.mockClear();
    captureOnce();
    const dispose5 = mountNamesisApp(root);
    expect(clientMock).toHaveBeenCalledTimes(1);
    const transportInstance = clientMock.mock.results[0]?.value as {
      connect: ReturnType<typeof vi.fn>;
    };
    expect(transportInstance.connect).toHaveBeenCalledWith(
      "GOOD1",
      "p_good_1",
      "אור 2",
      true,
      confirmedToken,
      expect.objectContaining({
        emoji: expect.any(String),
        color: expect.any(String),
      }),
    );

    dispose5();
  });
});

describe("Home screen #inp-room paste handling", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  const dispatchPaste = (input: HTMLInputElement, clipboardText: string | null): Event => {
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    if (clipboardText !== null) {
      Object.defineProperty(ev, "clipboardData", {
        value: {
          getData: (type: string) => (type === "text/plain" ? clipboardText : ""),
        },
      });
    }
    input.dispatchEvent(ev);
    return ev;
  };

  it("extracts invite URLs, share messages, and padded codes on #inp-room paste while preserving selection merge and syncing UI state", () => {
    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const form = joinBtn.closest("form")!;

    // 1. Mobile keyboard attributes and maxlength preserved
    expect(roomInput.getAttribute("maxlength")).toBe("6");
    expect(roomInput.getAttribute("autocorrect")).toBe("off");
    expect(roomInput.getAttribute("enterkeyhint")).toBe("go");
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    // 2. Full invite URL paste replaces any existing content and switches dir to ltr
    roomInput.value = "OLD";
    const urlEvent = dispatchPaste(roomInput, "https://namesis.app/?room=K7P2M");
    expect(urlEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 3. Share message paste extracts ?room= code and replaces existing value
    roomInput.value = "XYZ";
    const shareEvent = dispatchPaste(roomInput, "Join Namesis: https://namesis.app/?room=K7P2M");
    expect(shareEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 4. Whitespace-padded code paste into empty input strips whitespace before clamping to 6 chars
    roomInput.value = "";
    roomInput.setSelectionRange(0, 0);
    const paddedEvent = dispatchPaste(roomInput, "   K7P2M ");
    expect(paddedEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 5. Selection-replacement paste merges at selection range and sanitizes
    roomInput.value = "ABEF";
    roomInput.setSelectionRange(1, 3);
    const replaceEvent = dispatchPaste(roomInput, "cd");
    expect(replaceEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("ACDF");

    // Insertion at caret into partially filled input merges and caps at 6 chars
    roomInput.value = "AB";
    roomInput.setSelectionRange(2, 2);
    dispatchPaste(roomInput, " 12-3456");
    expect(roomInput.value).toBe("AB1234");

    // 6. Unavailable clipboardData or empty string allows default browser paste
    const noClipboardEvent = dispatchPaste(roomInput, null);
    expect(noClipboardEvent.defaultPrevented).toBe(false);
    const emptyClipboardEvent = dispatchPaste(roomInput, "");
    expect(emptyClipboardEvent.defaultPrevented).toBe(false);

    // 7. Pasting a valid code clears active room field error on #home-error-banner
    roomInput.value = "A1";
    nickInput.value = "יעל";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(banner.hidden).toBe(false);
    expect(roomInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");

    dispatchPaste(roomInput, "https://namesis.app/?room=K7P2M");
    expect(roomInput.value).toBe("K7P2M");
    expect(banner.hidden).toBe(true);
    expect(banner.textContent).toBe("");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();

    // 8. Manual typing continues to uppercase, strip invalid chars, and cap at 6 characters
    roomInput.value = "a!b2c3d4";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("AB2C3D");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    dispose();

    // 9. Pasting updates #btn-home-retry-join visibility when form recovery actions are shown
    const homeView = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "יעל",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.replaceChildren(homeView.element);
    homeView.updateJoinStatus(false, "החדר לא נמצא", "form");

    const homeRoomInput = homeView.element.querySelector<HTMLInputElement>("#inp-room")!;
    const retryJoinBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    expect(retryJoinBtn.hidden).toBe(true);

    dispatchPaste(homeRoomInput, "https://namesis.app/?room=K7P2M");
    expect(homeRoomInput.value).toBe("K7P2M");
    expect(homeRoomInput.getAttribute("dir")).toBe("ltr");
    expect(retryJoinBtn.hidden).toBe(false);

    // Pasting non-alphanumeric only into empty input restores locale dir and hides #btn-home-retry-join
    homeRoomInput.value = "";
    homeRoomInput.setSelectionRange(0, 0);
    dispatchPaste(homeRoomInput, "   ---   ");
    expect(homeRoomInput.value).toBe("");
    expect(homeRoomInput.getAttribute("dir")).toBe("rtl");
    expect(retryJoinBtn.hidden).toBe(true);
    homeView.dispose?.();
  });

  it("extracts room codes from invite links with trailing text, Hebrew share messages, and trailing punctuation", () => {
    const dispose = mountNamesisApp(root);
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const banner = root.querySelector<HTMLElement>("#home-error-banner")!;

      const validCases = [
        "Join Namesis: https://namesis.app/?room=K7P2M come play!",
        "בואו לשחק Namesis: https://namesis.app/?room=k7p2m מחכים לכם!",
        "https://namesis.app/?room=K7P2M!",
        "https://namesis.app/?room=K7P2M.",
        "https://namesis.app/?room=K7P2M, see you there",
        "(https://namesis.app/?room=K7P2M)",
        "[https://namesis.app/?room=K7P2M]",
        '"https://namesis.app/?room=K7P2M";',
      ];

      for (const sample of validCases) {
        roomInput.value = "OLD";
        const ev = dispatchPaste(roomInput, sample);
        expect(ev.defaultPrevented).toBe(true);
        expect(roomInput.value).toBe("K7P2M");
        expect(roomInput.getAttribute("dir")).toBe("ltr");
        expect(banner.hidden).toBe(true);
        expect(roomInput.getAttribute("aria-invalid")).toBeNull();
      }
    } finally {
      dispose();
    }
  });

  it("rejects plain URLs, daily challenge links, and multi-word messages with localized error feedback and clears on edit or valid paste", async () => {
    try {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });
        const dispose = mountNamesisApp(root);
        try {
          const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
          const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
          const expectedMsg = t("home.pasteNoRoomCode");

          const invalidCases = [
            "https://namesis.app/",
            "https://namesis.app/?daily=2026-04-01&c=IL&target=120",
            "http://localhost:5173/",
            "www.namesis.app",
            "javascript:alert(1)?room=K7P2M",
            "ftp://namesis.app/?room=K7P2M",
            "Join Namesis now!",
            "בואו לשחק Namesis!",
          ];

          for (const sample of invalidCases) {
            roomInput.value = "";
            const ev = dispatchPaste(roomInput, sample);
            expect(ev.defaultPrevented).toBe(true);
            expect(roomInput.value).toBe("");
            expect(banner.hidden).toBe(false);
            expect(banner.textContent).toContain(expectedMsg);
            expect(roomInput.getAttribute("aria-invalid")).toBe("true");
            expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");
          }

          // Existing value is preserved unchanged when pasting a non-room URL
          roomInput.value = "AB12";
          dispatchPaste(roomInput, "https://namesis.app/");
          expect(roomInput.value).toBe("AB12");
          expect(banner.hidden).toBe(false);
          expect(roomInput.getAttribute("aria-invalid")).toBe("true");

          // Editing #inp-room clears the paste error banner and aria-invalid
          roomInput.value = "AB12C";
          roomInput.dispatchEvent(new Event("input", { bubbles: true }));
          expect(banner.hidden).toBe(true);
          expect(banner.textContent).toBe("");
          expect(roomInput.getAttribute("aria-invalid")).toBeNull();
          expect(roomInput.getAttribute("aria-describedby")).toBeNull();

          // Pasting a valid invite link after an error clears the banner and fills the code
          dispatchPaste(roomInput, "https://namesis.app/");
          expect(banner.hidden).toBe(false);
          expect(roomInput.getAttribute("aria-invalid")).toBe("true");

          dispatchPaste(roomInput, "בואו לשחק! https://namesis.app/?room=K7P2M! מחכים");
          expect(roomInput.value).toBe("K7P2M");
          expect(roomInput.getAttribute("dir")).toBe("ltr");
          expect(banner.hidden).toBe(true);
          expect(banner.textContent).toBe("");
          expect(roomInput.getAttribute("aria-invalid")).toBeNull();
          expect(roomInput.getAttribute("aria-describedby")).toBeNull();
        } finally {
          dispose();
        }
      }
    } finally {
      resetI18nForTests();
    }
  });
});
