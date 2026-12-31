import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as roomEngine from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  isCuratedFriendlyNickname,
  MAX_FRIENDLY_NICKNAME_LENGTH,
  MAX_NICKNAME_REROLLS,
  MIN_FRIENDLY_NICKNAME_LENGTH,
} from "@/i18n/friendlyNicknames";
import { createHostTransport, type HostTransport } from "@/network/hostTransport";
import { BROADCAST_CHANNEL_NAME } from "@/network/protocol";
import { clearHostSettings, loadHostSettings, saveHostSettings } from "@/network/storage";
import {
  DEFAULT_GAME_SETTINGS,
  DEFAULT_PLAYER_AVATAR,
  getFallbackAvatar,
  isValidClientMessage,
  isValidRoomState,
  type Player,
  type RoomState,
} from "@/types";
import {
  type AppHostTransportContext,
  createAppHostTransportWithBridge,
} from "./hostTransportBridge";
import { roomEngineLoader } from "./lazyModules";
import { createHomeScreen } from "./screens/home";
import { createLobbyScreen } from "./screens/lobby";

function makePlayer(overrides: Partial<Player> = {}): Player {
  const id = overrides.id ?? "p_guest";
  const fallback = getFallbackAvatar(id);
  return {
    id,
    nickname: overrides.nickname ?? "Alex",
    score: 0,
    isBot: false,
    isHost: false,
    avatarEmoji: fallback.emoji,
    avatarColor: fallback.color,
    connected: true,
    joinedMidRound: false,
    ready: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = roomEngine.createRoomState("FRND1", {
    country: "IL",
    friendlyNicknames: false,
    ...overrides.settings,
  });
  room.players = overrides.players ?? {
    host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true, ready: true }),
    p_guest: makePlayer({ id: "p_guest", nickname: "Alex" }),
  };
  return {
    ...room,
    ...overrides,
    settings: {
      ...room.settings,
      ...overrides.settings,
    },
  };
}

function createHostBridgeHarness(initialRoom: RoomState, locale: "he" | "en" = "en") {
  roomEngineLoader.register(roomEngine);
  const room = initialRoom;
  let capturedCallbacks: Parameters<typeof createHostTransport>[0] | null = null;
  const fakeCreateTransport = vi.fn((cbs: Parameters<typeof createHostTransport>[0]) => {
    capturedCallbacks = cbs;
    return {
      status: "ready",
      roomCode: room.code,
      relayHostToken: "tok",
      relayPlayerSenders: {},
      playerReconnectTokens: {},
      start: vi.fn(),
      broadcastRoom: vi.fn(),
      broadcastReaction: vi.fn(),
      kickPlayer: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostTransport;
  });

  const ctx: AppHostTransportContext = {
    isDisposed: vi.fn(() => false),
    getRoom: vi.fn(() => room),
    getRole: vi.fn(() => "host" as const),
    isSoloSession: vi.fn(() => false),
    getHostBatchDepth: vi.fn(() => 0),
    setHostBatchDepth: vi.fn(),
    consumeHostBatchFlags: vi.fn(() => ({
      shouldPersistImmediately: false,
      shouldScheduleStorage: false,
      shouldPatchView: false,
    })),
    persistHostSessionNow: vi.fn(),
    scheduleHostStorageSave: vi.fn(),
    applyActiveRoomViewPatch: vi.fn(),
    getPeerStatus: vi.fn(() => "ready" as const),
    setPeerStatus: vi.fn(),
    getHostHadConnectionDrop: vi.fn(() => false),
    setHostHadConnectionDrop: vi.fn(),
    isHostAlertStatus: vi.fn(() => false),
    showToast: vi.fn(),
    syncHeaderChrome: vi.fn(),
    syncHostStatusBanner: vi.fn(),
    patchLobbyView: vi.fn(),
    hostPlayerIdFor: vi.fn((code) => `host_${code}`),
    setLocalPlayerId: vi.fn(),
    broadcastHostRoom: vi.fn(),
    patchActiveRoomView: vi.fn(),
    localizeJoinRejectCode: vi.fn((code) => code),
    isPlayerBlockedFromRoom: vi.fn(() => false),
    getDefaultSpectatorNickname: vi.fn(() => "Spectator"),
    getActiveUiLocale: vi.fn(() => locale),
    playCue: vi.fn(),
    recordHostSubmission: vi.fn(),
    dispatchHostReactionBurst: vi.fn(),
    syncHostAfterPlayerDeparture: vi.fn(),
  };

  createAppHostTransportWithBridge(fakeCreateTransport as typeof createHostTransport, ctx);
  if (!capturedCallbacks) {
    throw new Error("Expected host transport callbacks to be captured");
  }
  return {
    room,
    ctx,
    callbacks: capturedCallbacks as Parameters<typeof createHostTransport>[0],
  };
}

describe("Friendly Nicknames end-to-end flow", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    resetI18nForTests();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("Home nickname roll button populates localized 2-18 char nickname, persists it, clears errors, announces SR, and preserves avatar", async () => {
    await setLocale("en");
    const onNicknameChange = vi.fn();
    const onAvatarChange = vi.fn();

    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: { ...DEFAULT_PLAYER_AVATAR },
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        errorField: null,
      },
      {
        onCreateHostRoom: vi.fn(),
        onSoloQuickPlay: vi.fn(),
        onJoinRoom: vi.fn(),
        onCountryChange: vi.fn(),
        onClearDeepLink: vi.fn(),
        onNicknameChange,
        onAvatarChange,
      },
    );
    document.body.appendChild(home.element);

    const nickInput = document.querySelector<HTMLInputElement>("#inp-nick");
    const rollNickBtn = document.querySelector<HTMLButtonElement>("#btn-home-nick-random");
    const randomAvatarBtn = document.querySelector<HTMLButtonElement>("#btn-home-avatar-random");

    expect(nickInput).not.toBeNull();
    expect(rollNickBtn).not.toBeNull();
    expect(randomAvatarBtn).not.toBeNull();
    expect(rollNickBtn?.className).toContain("min-h-[48px]");
    expect(rollNickBtn?.className).toContain("min-w-[48px]");
    expect(rollNickBtn?.getAttribute("aria-label")).toBe("Roll random nickname");

    // Set an error on nick field, then roll nickname
    home.updateJoinStatus(false, "Nickname required", "nick");
    expect(nickInput?.getAttribute("aria-invalid")).toBe("true");

    rollNickBtn?.click();
    const firstRolled = nickInput?.value ?? "";
    expect(firstRolled.length).toBeGreaterThanOrEqual(MIN_FRIENDLY_NICKNAME_LENGTH);
    expect(firstRolled.length).toBeLessThanOrEqual(MAX_FRIENDLY_NICKNAME_LENGTH);
    expect(isCuratedFriendlyNickname(firstRolled, "en")).toBe(true);
    expect(onNicknameChange).toHaveBeenCalledWith(firstRolled);
    expect(onAvatarChange).not.toHaveBeenCalled();
    expect(nickInput?.getAttribute("aria-invalid")).toBeNull();

    // Consecutive roll must produce a different nickname
    rollNickBtn?.click();
    const secondRolled = nickInput?.value ?? "";
    expect(secondRolled).not.toBe(firstRolled);
    expect(isCuratedFriendlyNickname(secondRolled, "en")).toBe(true);
    expect(onAvatarChange).not.toHaveBeenCalled();

    home.dispose?.();
  });

  it("defaults friendlyNicknames to false, validates RoomState, and persists in host settings storage", () => {
    expect(DEFAULT_GAME_SETTINGS.friendlyNicknames).toBe(false);

    const validRoom = makeRoom({ settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true } });
    expect(isValidRoomState(validRoom)).toBe(true);

    const invalidRoom = makeRoom();
    (invalidRoom.settings as unknown as Record<string, unknown>)["friendlyNicknames"] = "yes";
    expect(isValidRoomState(invalidRoom)).toBe(false);

    clearHostSettings();
    expect(saveHostSettings({ friendlyNicknames: true })).toBe(true);
    expect(loadHostSettings()?.friendlyNicknames).toBe(true);
    expect(saveHostSettings({ friendlyNicknames: false })).toBe(true);
    expect(loadHostSettings()?.friendlyNicknames).toBe(false);

    expect(isValidClientMessage({ type: "REROLL_NICKNAME", playerId: "p_guest" })).toBe(true);
    expect(
      isValidClientMessage({ type: "REROLL_NICKNAME", playerId: "p_guest", extra: true }),
    ).toBe(false);
  });

  it("host ignores arbitrary join/claim nicknames, rejects UPDATE_NICKNAME, and enforces 3 reroll spins", () => {
    const room = makeRoom({
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true, ready: true }),
      },
    });
    const { callbacks } = createHostBridgeHarness(room, "en");

    // 1. Client joins with custom text -> host assigns curated nickname + 3 rerolls
    const joinDecision = callbacks.onClientJoin("p_alice", "OffensiveCustom", false);
    expect(joinDecision.accepted).toBe(true);
    expect(joinDecision.assignedNickname).toBeDefined();
    expect(joinDecision.assignedNickname).not.toBe("OffensiveCustom");
    expect(isCuratedFriendlyNickname(joinDecision.assignedNickname ?? "", "en")).toBe(true);
    expect(room.players["p_alice"]?.nicknameRerollsRemaining).toBe(MAX_NICKNAME_REROLLS);

    // 2. Direct UPDATE_NICKNAME is ignored on bridge
    const beforeCustomUpdate = room.players["p_alice"]?.nickname;
    callbacks.onClientUpdateNickname?.("p_alice", "BypassedName");
    expect(room.players["p_alice"]?.nickname).toBe(beforeCustomUpdate);

    // 3. Spectator joins and claims seat with custom text -> host assigns curated nickname
    const specJoin = callbacks.onClientJoin("p_spec", "BadSpecName", false, undefined, true);
    expect(specJoin.accepted).toBe(true);
    expect(specJoin.assignedNickname).not.toBe("BadSpecName");
    expect(isCuratedFriendlyNickname(specJoin.assignedNickname ?? "", "en")).toBe(true);

    const claimDecision = callbacks.onClientClaimSeat?.("p_spec", "AnotherBadName");
    expect(claimDecision?.accepted).toBe(true);
    expect(claimDecision?.assignedNickname).not.toBe("AnotherBadName");
    expect(isCuratedFriendlyNickname(claimDecision?.assignedNickname ?? "", "en")).toBe(true);
    expect(room.players["p_spec"]?.nicknameRerollsRemaining).toBe(MAX_NICKNAME_REROLLS);

    // 4. Reroll decrements 3 -> 2 -> 1 -> 0 and stops at 0
    let prevNick = room.players["p_alice"]?.nickname ?? "";
    for (let expectedRemaining = 2; expectedRemaining >= 0; expectedRemaining -= 1) {
      callbacks.onClientRerollNickname?.("p_alice");
      const nextNick = room.players["p_alice"]?.nickname ?? "";
      expect(nextNick).not.toBe(prevNick);
      expect(isCuratedFriendlyNickname(nextNick, "en")).toBe(true);
      expect(room.players["p_alice"]?.nicknameRerollsRemaining).toBe(expectedRemaining);
      prevNick = nextNick;
    }

    // 4th reroll attempt is blocked
    callbacks.onClientRerollNickname?.("p_alice");
    expect(room.players["p_alice"]?.nickname).toBe(prevNick);
    expect(room.players["p_alice"]?.nicknameRerollsRemaining).toBe(0);
  });

  it("hostTransport rejects UPDATE_NICKNAME with FRIENDLY_NICKNAMES_ENFORCED and routes REROLL_NICKNAME", () => {
    const sentToClient: unknown[] = [];
    const onClientUpdateNickname = vi.fn();
    const onClientRerollNickname = vi.fn();
    const room = makeRoom({
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true }),
      },
    });

    class FakeBroadcastChannel {
      static channels = new Map<string, Set<FakeBroadcastChannel>>();
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        const group = FakeBroadcastChannel.channels.get(name) ?? new Set();
        group.add(this);
        FakeBroadcastChannel.channels.set(name, group);
      }
      postMessage(data: unknown) {
        const group = FakeBroadcastChannel.channels.get(this.name);
        if (!group) return;
        for (const ch of group) {
          if (ch !== this && ch.onmessage) {
            ch.onmessage({ data } as MessageEvent);
          }
        }
      }
      close() {
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
      }
    }

    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    const transport = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId) => {
          room.players[playerId] = makePlayer({
            id: playerId,
            nickname: "Lucky Falcon",
            nicknameRerollsRemaining: 3,
          });
          return {
            accepted: true,
            role: "player",
            assignedNickname: "Lucky Falcon",
            room,
          };
        },
        onClientUpdateNickname,
        onClientRerollNickname,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      { nicknameUpdateThrottleMs: 0 },
    );

    transport.start("FRND1");
    transport.broadcast(room, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));

    const clientCh = new FakeBroadcastChannel(BROADCAST_CHANNEL_NAME);
    clientCh.onmessage = (ev) => {
      const env = ev.data as { direction?: string; payload?: unknown };
      if (env.direction === "h2c") {
        sentToClient.push(env.payload);
      }
    };

    // Join first
    clientCh.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      direction: "c2h",
      roomCode: "FRND1",
      senderId: "sender_1",
      payload: { type: "JOIN", playerId: "p_guest1", nickname: "CustomBad" },
    });

    // Attempt direct UPDATE_NICKNAME -> rejected
    clientCh.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      direction: "c2h",
      roomCode: "FRND1",
      senderId: "sender_1",
      payload: { type: "UPDATE_NICKNAME", playerId: "p_guest1", nickname: "Hacked" },
    });

    expect(onClientUpdateNickname).not.toHaveBeenCalled();
    expect(
      sentToClient.some(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string; code?: string }).type === "ERROR" &&
          (m as { code?: string }).code === "FRIENDLY_NICKNAMES_ENFORCED",
      ),
    ).toBe(true);

    // Send REROLL_NICKNAME -> routed to callback
    clientCh.postMessage({
      channel: BROADCAST_CHANNEL_NAME,
      direction: "c2h",
      roomCode: "FRND1",
      senderId: "sender_1",
      payload: { type: "REROLL_NICKNAME", playerId: "p_guest1" },
    });
    expect(onClientRerollNickname).toHaveBeenCalledWith("p_guest1");

    clientCh.close();
    transport.dispose();
  });

  it("renders Host Friendly Nicknames switch, Guest active badge, and Guest Reroll button with WCAG 2.5.3 Label in Name", async () => {
    await setLocale("en");
    const room = makeRoom({
      phase: "lobby",
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: false },
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true, ready: true }),
        p_guest: makePlayer({
          id: "p_guest",
          nickname: "Lucky Falcon",
          nicknameRerollsRemaining: 3,
        }),
      },
    });
    const onUpdateSettings = vi.fn((patch: Partial<RoomState["settings"]>) => {
      room.settings = { ...room.settings, ...patch };
    });

    const hostLobby = createLobbyScreen(
      room,
      "host",
      "host_FRND1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    document.body.appendChild(hostLobby.element);

    const toggleSwitch = hostLobby.element.querySelector<HTMLButtonElement>(
      "#btn-toggle-friendly-nicknames",
    );
    expect(toggleSwitch).not.toBeNull();
    expect(toggleSwitch?.getAttribute("role")).toBe("switch");
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(toggleSwitch?.className).toContain("min-h-[44px]");
    expect(toggleSwitch?.getAttribute("aria-label")).toBe("Friendly Nicknames");

    toggleSwitch?.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ friendlyNicknames: true });
    hostLobby.patch(room, "ready");
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("true");
    hostLobby.dispose();

    // Guest lobby view with friendlyNicknames enabled
    const onRerollNickname = vi.fn();
    const guestLobby = createLobbyScreen(
      room,
      "player",
      "p_guest",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onRerollNickname,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    document.body.appendChild(guestLobby.element);

    const badge = guestLobby.element.querySelector("#guest-friendly-nicknames-badge");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("Friendly Nicknames");

    expect(guestLobby.element.querySelector("#btn-edit-guest-nickname")).toBeNull();
    const rerollBtn = guestLobby.element.querySelector<HTMLButtonElement>(
      "#btn-reroll-guest-nickname",
    );
    expect(rerollBtn).not.toBeNull();
    expect(rerollBtn?.disabled).toBe(false);
    expect(rerollBtn?.className).toContain("min-h-[44px]");
    expect(rerollBtn?.className).toContain("min-w-[44px]");
    // WCAG 2.2 SC 2.5.3: visible label must be contained in aria-label
    const visibleText = rerollBtn?.textContent?.trim() ?? "";
    expect(visibleText).toBe("Reroll (3)");
    expect(rerollBtn?.getAttribute("aria-label")).toContain(visibleText);

    rerollBtn?.click();
    expect(onRerollNickname).toHaveBeenCalledTimes(1);

    // Patch to 0 remaining spins -> button disables
    const guestPlayer = room.players["p_guest"];
    if (guestPlayer) {
      guestPlayer.nickname = "Brave Fox";
      guestPlayer.nicknameRerollsRemaining = 0;
    }
    guestLobby.patch(room, "ready");
    const exhaustedBtn = guestLobby.element.querySelector<HTMLButtonElement>(
      "#btn-reroll-guest-nickname",
    );
    expect(exhaustedBtn?.disabled).toBe(true);
    expect(exhaustedBtn?.textContent?.trim()).toBe("Reroll (0)");
    expect(exhaustedBtn?.getAttribute("aria-label")).toContain("Reroll (0)");

    guestLobby.dispose();
  });
});
