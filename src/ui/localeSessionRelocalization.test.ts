import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as botsModule from "@/engine/bots";
import { getCountryCalibration } from "@/engine/calibration";
import { createRoomState } from "@/engine/room";
import { getLocale, resetI18nForTests, setLocale, tLocale } from "@/i18n";
import type { ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import type { Player, RoomState, RoundResult } from "@/types";
import { mountNamesisApp } from "./app";
import { botsLoader } from "./loaders/engineLoaders";
import { clientTransportLoader, hostTransportLoader } from "./loaders/screenLoaders";
import { createResultsScreen } from "./screens/results";

const confettiMock = vi.hoisted(() => {
  const fn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  return Object.assign(fn, {
    create: vi.fn(() => fn),
  });
});

vi.mock("canvas-confetti", () => ({
  default: confettiMock,
}));

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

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

function makeResultsRoom(overrides?: Partial<RoomState>): RoomState {
  const room = createRoomState("LOC12", {
    hostPlays: true,
    roundsCount: 3,
    roundDurationSec: 30,
  });
  room.phase = "results";
  room.round = 1;
  room.roundToken = 2;
  room.roundRemainingMs = 0;
  room.roundTotalDurationMs = 0;
  room.roundEndsAt = null;
  room.isPaused = false;
  room.players = {
    p1: makePlayer({ id: "p1", nickname: "נועה", score: 120, isHost: true }),
    p2: makePlayer({ id: "p2", nickname: "איתי", score: 70 }),
  };
  const results: RoundResult[] = [
    {
      playerId: "p1",
      nickname: "נועה",
      submittedName: "אדר",
      canonicalName: "אדר",
      count: 42,
      status: "valid",
      rank: 1,
      basePoints: 100,
      rarityBonus: 20,
      points: 120,
      rarityTier: "legendary",
      rarityPct: 95,
      source: "local_db",
    },
    {
      playerId: "p2",
      nickname: "איתי",
      submittedName: "איתמר",
      canonicalName: "איתמר",
      count: 1240,
      status: "valid",
      rank: 2,
      basePoints: 70,
      rarityBonus: 0,
      points: 70,
      rarityTier: "rare",
      rarityPct: 72,
      source: "local_db",
    },
  ];
  room.roundResults[1] = results;
  return { ...room, ...overrides };
}

function setNavigatorOnLine(online: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

describe("Session relocalization on locale switch and Results skipReveal", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;
  const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "onLine");

  const stripBotSuffix = (name: string): string => name.replace(/\s*\((?:בוט|Bot)\)$/i, "");
  const heBotDisplayNames = getCountryCalibration("IL").botPersonas.map((p) =>
    stripBotSuffix(p.name),
  );
  const heBotTags = getCountryCalibration("IL").botPersonas.map((p) => p.tag);
  const enBotNames = getCountryCalibration("US").botPersonas.map((p) => p.name);
  const enBotDisplayNames = getCountryCalibration("US").botPersonas.map((p) =>
    stripBotSuffix(p.name),
  );
  const enBotTags = getCountryCalibration("US").botPersonas.map((p) => p.tag);

  beforeEach(async () => {
    vi.useRealTimers();
    confettiMock.mockClear();
    localStorage.clear();
    resetI18nForTests();
    await setLocale("en", { persist: false });
    await setLocale("he", { persist: false });
    setNavigatorOnLine(true);
    root = document.createElement("div");
    document.body.replaceChildren(root);
    cleanup = null;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    if (originalOnLineDescriptor) {
      Object.defineProperty(window.navigator, "onLine", originalOnLineDescriptor);
    } else {
      setNavigatorOnLine(true);
    }
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("createResultsScreen with skipReveal: true renders #post-reveal-sections and #btn-next-round immediately with zero timers, audio cues, or confetti", () => {
    vi.useFakeTimers();
    const room = makeResultsRoom();
    const onPlayCue = vi.fn();
    const onRevealComplete = vi.fn();

    const view = createResultsScreen(
      room,
      "host",
      "p1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue,
        onRevealComplete,
      },
      {
        soloMode: true,
        locale: "en",
        skipReveal: true,
      },
    );
    root.replaceChildren(view.element);

    const postReveal = root.querySelector<HTMLElement>("#post-reveal-sections");
    const nextRoundBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");

    expect(postReveal).not.toBeNull();
    expect(postReveal?.hidden).toBe(false);
    expect(postReveal?.getAttribute("aria-hidden")).toBeNull();
    expect(postReveal?.classList.contains("post-reveal-enter")).toBe(false);
    expect(nextRoundBtn).not.toBeNull();
    expect(nextRoundBtn?.hidden).toBe(false);
    // When reveal is already complete on mount, skip button is omitted from the header
    expect(skipBtn).toBeNull();
    expect(onRevealComplete).toHaveBeenCalledTimes(1);
    expect(onPlayCue).not.toHaveBeenCalled();
    expect(confettiMock).not.toHaveBeenCalled();

    // Advancing timers must not fire any reveal audio cues, confetti, or duplicate onRevealComplete
    vi.advanceTimersByTime(10_000);
    expect(onRevealComplete).toHaveBeenCalledTimes(1);
    expect(onPlayCue).not.toHaveBeenCalled();
    expect(confettiMock).not.toHaveBeenCalled();

    view.dispose();
  });

  it("relocalizes Home offline error across locale switches and clears it automatically on reconnect", async () => {
    cleanup = mountNamesisApp(root);

    // Go offline and submit the join form
    setNavigatorOnLine(false);
    window.dispatchEvent(new Event("offline"));

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput.value = "ABCD";
    nickInput.value = "דני";
    root
      .querySelector<HTMLButtonElement>("#btn-join-room")
      ?.closest("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const bannerHe = root.querySelector<HTMLElement>("#home-error-banner");
    expect(bannerHe?.hidden).toBe(false);
    expect(bannerHe?.textContent).toContain(tLocale("he", "offJ"));

    // Switch language to English while still offline
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      const bannerEn = root.querySelector<HTMLElement>("#home-error-banner");
      expect(bannerEn?.hidden).toBe(false);
      expect(bannerEn?.textContent).toContain(tLocale("en", "offJ"));
    });

    // Return online -> offline error banner must clear automatically despite the locale switch
    setNavigatorOnLine(true);
    window.dispatchEvent(new Event("online"));

    const bannerAfterOnline = root.querySelector<HTMLElement>("#home-error-banner");
    expect(bannerAfterOnline?.hidden).toBe(true);
  });

  it("relocalizes Home validation, join-rejected, and wire error banners on locale switch", async () => {
    type ClientCallbacks = Parameters<
      typeof import("@/network/clientTransport").createClientTransport
    >[0];
    let capturedCallbacks: ClientCallbacks | null = null;
    const mockClient = {
      status: "idle" as const,
      isLocalTab: true,
      connect: vi.fn(),
      submitGuess: vi.fn(async () => true),
      sendReaction: vi.fn(),
      claimSeat: vi.fn(),
      leave: vi.fn(),
      dispose: vi.fn(),
      reconnect: vi.fn(),
      get reconnectState() {
        return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
      },
    } as unknown as ClientTransport;
    const originalClientMod = clientTransportLoader.get();
    vi.spyOn(clientTransportLoader, "get").mockReturnValue({
      ...(originalClientMod ?? {}),
      createClientTransport: (cbs: ClientCallbacks) => {
        capturedCallbacks = cbs;
        return mockClient;
      },
    } as typeof import("@/network/clientTransport"));

    cleanup = mountNamesisApp(root);

    // 1. Invalid room code
    const roomInput1 = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput1 = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput1.value = "A";
    nickInput1.value = "דני";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      tLocale("he", "app.invalidRoomCode"),
    );

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const banner = root.querySelector<HTMLElement>("#home-error-banner");
      expect(banner?.hidden).toBe(false);
      expect(banner?.textContent).toContain(tLocale("en", "app.invalidRoomCode"));
    });

    // 2. Invalid nickname
    const roomInput2 = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput2 = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput2.value = "ABCD";
    nickInput2.value = "X";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      tLocale("en", "app.invalidNickname"),
    );

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const banner = root.querySelector<HTMLElement>("#home-error-banner");
      expect(banner?.hidden).toBe(false);
      expect(banner?.textContent).toContain(tLocale("he", "app.invalidNickname"));
    });

    // 3. Join rejected with canSpectate
    const roomInput3 = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput3 = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput3.value = "ABCD";
    nickInput3.value = "דני";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();
    expect(capturedCallbacks).not.toBeNull();
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p-test",
      reasonCode: "ROOM_FULL",
      canSpectate: true,
      spectatorCount: 1,
    });
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      tLocale("he", "wj.ROOM_FULL_SPEC", { max: 24 }),
    );

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const banner = root.querySelector<HTMLElement>("#home-error-banner");
      expect(banner?.hidden).toBe(false);
      expect(banner?.textContent).toContain(tLocale("en", "wj.ROOM_FULL_SPEC", { max: 24 }));
    });

    // 4. Wire error
    const roomInput4 = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput4 = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput4.value = "WXYZ";
    nickInput4.value = "Dani";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();
    capturedCallbacks!.onError("ROOM_NOT_FOUND", "Room not found");
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      tLocale("en", "we.ROOM_NOT_FOUND"),
    );

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const banner = root.querySelector<HTMLElement>("#home-error-banner");
      expect(banner?.hidden).toBe(false);
      expect(banner?.textContent).toContain(tLocale("he", "we.ROOM_NOT_FOUND"));
    });
  });

  it("relocalizes Solo default player nickname and bots on locale switch while preserving custom nicknames", async () => {
    cleanup = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#player-list")).not.toBeNull();
      expect(root.querySelectorAll("#player-list li").length).toBeGreaterThanOrEqual(3);
    });

    const listTextHe = root.querySelector("#player-list")?.textContent ?? "";
    expect(heBotDisplayNames.some((name) => listTextHe.includes(name))).toBe(true);

    // Switch Hebrew -> English
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const listTextEn = root.querySelector("#player-list")?.textContent ?? "";
      expect(enBotDisplayNames.some((name) => listTextEn.includes(name))).toBe(true);
      expect(heBotDisplayNames.some((name) => listTextEn.includes(name))).toBe(false);
    });

    // Enter a custom nickname and switch English -> Hebrew
    const nickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    nickInput.value = "NadavCustom";
    nickInput.dispatchEvent(new Event("input", { bubbles: true }));

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const listTextHe2 = root.querySelector("#player-list")?.textContent ?? "";
      expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("NadavCustom");
      expect(heBotDisplayNames.some((name) => listTextHe2.includes(name))).toBe(true);
      expect(enBotDisplayNames.some((name) => listTextHe2.includes(name))).toBe(false);
    });
  });

  it("relocalizes Party host default nickname and bots (including async botsLoader path) and broadcasts updated room", async () => {
    type HostCallbacks = Parameters<
      typeof import("@/network/hostTransport").createHostTransport
    >[0];
    const broadcastMock = vi.fn();
    const mockHostTransport = {
      status: "ready" as const,
      roomCode: "",
      start: vi.fn(),
      broadcast: broadcastMock,
      broadcastReaction: vi.fn(),
      kickPeer: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostTransport;
    const originalHostMod = hostTransportLoader.get();
    vi.spyOn(hostTransportLoader, "get").mockReturnValue({
      ...(originalHostMod ?? {}),
      createHostTransport: (_cbs: HostCallbacks) => mockHostTransport,
    } as typeof import("@/network/hostTransport"));

    cleanup = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#btn-toggle-host-plays")).not.toBeNull();
    });

    // Enable Host Plays with default nickname ("מארח") and add a bot
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")?.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")?.click();

    await vi.waitFor(() => {
      const items = root.querySelectorAll("#player-list li");
      expect(items.length).toBe(2);
    });

    const roomBeforeSwitch = broadcastMock.mock.calls.at(-1)?.[0] as RoomState | undefined;
    const botBefore = Object.values(roomBeforeSwitch?.players ?? {}).find((p) => p.isBot);
    expect(botBefore).toBeDefined();
    const originalBotId = botBefore!.id;
    const originalBotDifficulty = botBefore!.botDifficulty;

    // Force async botsLoader path on locale switch
    vi.spyOn(botsLoader, "get").mockReturnValueOnce(null);
    vi.spyOn(botsLoader, "load").mockResolvedValueOnce(botsModule);
    broadcastMock.mockClear();

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();

    await vi.waitFor(() => {
      const listTextEn = root.querySelector("#player-list")?.textContent ?? "";
      expect(listTextEn).toContain(tLocale("en", "role.host"));
      expect(enBotDisplayNames.some((name) => listTextEn.includes(name))).toBe(true);
      expect(enBotTags.some((tag) => listTextEn.includes(tag))).toBe(true);
    });

    expect(broadcastMock).toHaveBeenCalled();
    const lastBroadcastRoom = broadcastMock.mock.calls.at(-1)?.[0] as RoomState | undefined;
    expect(lastBroadcastRoom).toBeDefined();
    const botAfter = lastBroadcastRoom?.players[originalBotId];
    expect(botAfter).toBeDefined();
    expect(botAfter?.id).toBe(originalBotId);
    expect(botAfter?.botDifficulty).toBe(originalBotDifficulty);
    expect(enBotNames).toContain(botAfter?.nickname);

    // Custom host nickname must remain unchanged when switching back to Hebrew
    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostNickInput.value = "MyHostName";
    hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const listTextHe = root.querySelector("#player-list")?.textContent ?? "";
      expect(listTextHe).toContain("MyHostName");
      expect(heBotDisplayNames.some((name) => listTextHe.includes(name))).toBe(true);
      expect(heBotTags.some((tag) => listTextHe.includes(tag))).toBe(true);
    });
  });

  it("keeps #post-reveal-sections and #btn-next-round visible immediately on Results locale switch after reveal completion without replaying animations or confetti", async () => {
    vi.useFakeTimers();
    cleanup = mountNamesisApp(root);

    // Start Solo game
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.advanceTimersByTimeAsync(100);

    // Start round from Solo Lobby
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
    startBtn!.click();

    // Advance past 3s countdown into input phase
    await vi.advanceTimersByTimeAsync(4000);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Submit a valid Hebrew name and finish the round
    guessInput!.value = "אדר";
    guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-submit-guess")?.click();
    await vi.advanceTimersByTimeAsync(6000);

    // Wait for Results screen and complete the reveal sequence
    expect(root.querySelector("#post-reveal-sections")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5000);

    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-next-round")).not.toBeNull();
    expect(root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.hidden).toBe(true);

    confettiMock.mockClear();

    // Switch locale on Results after reveal completion
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(getLocale()).toBe("en");
    const postRevealAfter = root.querySelector<HTMLElement>("#post-reveal-sections");
    const nextRoundAfter = root.querySelector<HTMLButtonElement>("#btn-next-round");
    const skipBtnAfter = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");

    // Immediately visible with zero timer advancement, no entrance animation, and no confetti
    expect(postRevealAfter?.hidden).toBe(false);
    expect(postRevealAfter?.getAttribute("aria-hidden")).toBeNull();
    expect(postRevealAfter?.classList.contains("post-reveal-enter")).toBe(false);
    expect(nextRoundAfter).not.toBeNull();
    expect(nextRoundAfter?.hidden).toBe(false);
    expect(skipBtnAfter).toBeNull();
    expect(confettiMock).not.toHaveBeenCalled();

    // Also verify default Solo player nickname relocalized to "Player" on Results leaderboard
    expect(root.textContent).toContain(tLocale("en", "app.defaultPlayerNick"));

    // Advancing timers must not replay confetti
    await vi.advanceTimersByTimeAsync(5000);
    expect(confettiMock).not.toHaveBeenCalled();
  });

  it("preserves unsaved lobby nickname drafts (#inp-host-nick, #inp-guest-nick, #inp-spectator-claim-nick) across locale switches and dispatches input events", async () => {
    // 1. Host unsaved draft in #inp-host-nick (e.g., 1-character edit not committed to room state)
    cleanup = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#inp-host-nick")).not.toBeNull();
    });

    const hostInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostInput.value = "X";

    let hostInputDispatched = false;
    root.addEventListener("input", (ev) => {
      if ((ev.target as HTMLElement | null)?.id === "inp-host-nick") {
        hostInputDispatched = true;
      }
    });

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("X");
    });
    expect(hostInputDispatched).toBe(true);

    cleanup();
    cleanup = null;
    await setLocale("he", { persist: false });

    // 2. Guest inline nickname editor (#inp-guest-nick) stays open with unsaved draft and syncs on save
    type ClientCallbacks = Parameters<
      typeof import("@/network/clientTransport").createClientTransport
    >[0];
    let guestCallbacks: ClientCallbacks | null = null;
    const updateNicknameMock = vi.fn();
    const mockGuestClient = {
      status: "connected" as const,
      isLocalTab: true,
      connect: vi.fn(),
      submitGuess: vi.fn(async () => true),
      sendReaction: vi.fn(),
      updateNickname: updateNicknameMock,
      claimSeat: vi.fn(),
      leave: vi.fn(),
      dispose: vi.fn(),
      reconnect: vi.fn(),
      get reconnectState() {
        return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
      },
    } as unknown as ClientTransport;
    const originalClientMod = clientTransportLoader.get();
    vi.spyOn(clientTransportLoader, "get").mockReturnValue({
      ...(originalClientMod ?? {}),
      createClientTransport: (cbs: ClientCallbacks) => {
        guestCallbacks = cbs;
        return mockGuestClient;
      },
    } as typeof import("@/network/clientTransport"));

    cleanup = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput.value = "ABCD";
    nickInput.value = "דני";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

    const lobbyRoom = createRoomState("ABCD", {
      hostPlays: true,
      roundsCount: 3,
      roundDurationSec: 30,
    });
    lobbyRoom.players = {
      host1: makePlayer({ id: "host1", nickname: "מארח", isHost: true }),
      guest1: makePlayer({ id: "guest1", nickname: "דני" }),
    };
    guestCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "guest1",
    });
    guestCallbacks!.onRoomSync(lobbyRoom, Date.now());

    await vi.waitFor(() => {
      expect(root.querySelector("#btn-edit-guest-nickname")).not.toBeNull();
    });

    root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")!.click();
    const guestNickInput = root.querySelector<HTMLInputElement>("#inp-guest-nick")!;
    expect(guestNickInput).not.toBeNull();
    guestNickInput.value = "DaniDraft";
    guestNickInput.dispatchEvent(new Event("input", { bubbles: true }));

    let guestInputDispatched = false;
    root.addEventListener("input", (ev) => {
      if ((ev.target as HTMLElement | null)?.id === "inp-guest-nick") {
        guestInputDispatched = true;
      }
    });

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      expect(root.querySelector<HTMLInputElement>("#inp-guest-nick")?.value).toBe("DaniDraft");
    });
    expect(guestInputDispatched).toBe(true);

    // Saving immediately uses the synced draft value
    root.querySelector<HTMLButtonElement>("#btn-save-guest-nickname")?.click();
    expect(updateNicknameMock).toHaveBeenCalledWith("DaniDraft");

    cleanup();
    cleanup = null;
    await setLocale("he", { persist: false });

    // 3. Spectator claim seat nickname draft (#inp-spectator-claim-nick) survives locale switch
    let spectatorCallbacks: ClientCallbacks | null = null;
    vi.spyOn(clientTransportLoader, "get").mockReturnValue({
      ...(originalClientMod ?? {}),
      createClientTransport: (cbs: ClientCallbacks) => {
        spectatorCallbacks = cbs;
        return mockGuestClient;
      },
    } as typeof import("@/network/clientTransport"));

    cleanup = mountNamesisApp(root);
    const specRoomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const specNickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    specRoomInput.value = "WXYZ";
    specNickInput.value = "צופה";
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

    const specLobbyRoom = createRoomState("WXYZ", {
      hostPlays: true,
      roundsCount: 3,
      roundDurationSec: 30,
    });
    specLobbyRoom.players = {
      host1: makePlayer({ id: "host1", nickname: "מארח", isHost: true }),
    };
    spectatorCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "spec1",
      role: "spectator",
    });
    spectatorCallbacks!.onRoomSync(specLobbyRoom, Date.now());

    await vi.waitFor(() => {
      expect(root.querySelector("#inp-spectator-claim-nick")).not.toBeNull();
    });

    const specClaimInput = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")!;
    specClaimInput.value = "SpecDraft";
    specClaimInput.dispatchEvent(new Event("input", { bubbles: true }));

    let specInputDispatched = false;
    root.addEventListener("input", (ev) => {
      if ((ev.target as HTMLElement | null)?.id === "inp-spectator-claim-nick") {
        specInputDispatched = true;
      }
    });

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      expect(root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")?.value).toBe(
        "SpecDraft",
      );
    });
    expect(specInputDispatched).toBe(true);
  });

  it("reopens Daily Hub modal on the active Archive tab when toggling language", async () => {
    cleanup = mountNamesisApp(root);

    await vi.waitFor(() => {
      expect(root.querySelector("#btn-daily-hub")).not.toBeNull();
    });

    root.querySelector<HTMLButtonElement>("#btn-daily-hub")!.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });

    // Initially on Stats tab
    expect(root.querySelector("#daily-hub-tab-stats")?.getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(true);

    // Switch to Archive tab
    root.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")!.click();
    expect(root.querySelector("#daily-hub-tab-archive")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(root.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(false);

    // Toggle language to English -> Daily Hub reopens on Archive tab in English
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
      expect(root.querySelector("#daily-hub-tab-archive")?.getAttribute("aria-selected")).toBe(
        "true",
      );
      expect(root.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(false);
      expect(root.querySelector<HTMLElement>("#daily-hub-panel-stats")?.hidden).toBe(true);
    });

    // Toggle back to Hebrew -> still preserves Archive tab
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(getLocale()).toBe("he");
      expect(root.querySelector("#daily-hub-tab-archive")?.getAttribute("aria-selected")).toBe(
        "true",
      );
      expect(root.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(false);
    });
  });

  it("skips Results reveal animation when toggling language mid-reveal", async () => {
    vi.useFakeTimers();
    cleanup = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.advanceTimersByTimeAsync(100);
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(4000);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "אדר";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-submit-guess")?.click();
    // Advance just enough to enter Results while reveal animation is still running
    await vi.advanceTimersByTimeAsync(1500);

    expect(root.querySelector("#post-reveal-sections")).not.toBeNull();
    confettiMock.mockClear();

    // Toggle language during active reveal -> immediately shows post-reveal sections with no replay
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(getLocale()).toBe("en");
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-skip-reveal")).toBeNull();
    expect(confettiMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(confettiMock).not.toHaveBeenCalled();
  });

  it("relocalizes untouched default squad names on Party host locale switch, preserves custom squad names, and broadcasts updated room", async () => {
    type HostCallbacks = Parameters<
      typeof import("@/network/hostTransport").createHostTransport
    >[0];
    const broadcastMock = vi.fn();
    const mockHostTransport = {
      status: "ready" as const,
      roomCode: "",
      start: vi.fn(),
      broadcast: broadcastMock,
      broadcastReaction: vi.fn(),
      kickPeer: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostTransport;
    const originalHostMod = hostTransportLoader.get();
    vi.spyOn(hostTransportLoader, "get").mockReturnValue({
      ...(originalHostMod ?? {}),
      createHostTransport: (_cbs: HostCallbacks) => mockHostTransport,
    } as typeof import("@/network/hostTransport"));

    cleanup = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#play-format-group")).not.toBeNull();
    });

    // Enable Host Plays and Team Mode (2 default squads in Hebrew: קבוצת ארגמן, קבוצת כחול)
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")?.click();
    const formatButtons = root.querySelectorAll<HTMLButtonElement>("#play-format-group button");
    formatButtons[1]?.click();

    await vi.waitFor(() => {
      const listText = root.querySelector("#player-list")?.textContent ?? "";
      expect(listText).toContain("קבוצת ארגמן");
      expect(listText).toContain("קבוצת כחול");
    });

    // Host customizes team_2 to "Alpha Wolves"
    root.querySelector<HTMLButtonElement>('[data-rename-team-id="team_2"]')?.click();
    const renameInput = root.querySelector<HTMLInputElement>("#inp-rename-team-team_2")!;
    expect(renameInput).not.toBeNull();
    renameInput.value = "Alpha Wolves";
    renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => {
      const listText = root.querySelector("#player-list")?.textContent ?? "";
      expect(listText).toContain("Alpha Wolves");
    });

    broadcastMock.mockClear();

    // Switch host locale Hebrew -> English
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();

    await vi.waitFor(() => {
      expect(getLocale()).toBe("en");
      const listText = root.querySelector("#player-list")?.textContent ?? "";
      expect(listText).toContain("Team Crimson");
      expect(listText).toContain("Alpha Wolves");
      expect(listText).not.toContain("קבוצת ארגמן");
    });

    expect(broadcastMock).toHaveBeenCalled();
    const roomAfterEn = broadcastMock.mock.calls.at(-1)?.[0] as RoomState | undefined;
    expect(roomAfterEn?.teams?.["team_1"]?.name).toBe("Team Crimson");
    expect(roomAfterEn?.teams?.["team_2"]?.name).toBe("Alpha Wolves");

    broadcastMock.mockClear();

    // Switch host locale English -> Hebrew
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();

    await vi.waitFor(() => {
      expect(getLocale()).toBe("he");
      const listText = root.querySelector("#player-list")?.textContent ?? "";
      expect(listText).toContain("קבוצת ארגמן");
      expect(listText).toContain("Alpha Wolves");
      expect(listText).not.toContain("Team Crimson");
    });

    expect(broadcastMock).toHaveBeenCalled();
    const roomAfterHe = broadcastMock.mock.calls.at(-1)?.[0] as RoomState | undefined;
    expect(roomAfterHe?.teams?.["team_1"]?.name).toBe("קבוצת ארגמן");
    expect(roomAfterHe?.teams?.["team_2"]?.name).toBe("Alpha Wolves");
  });
});
