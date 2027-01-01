import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as roomEngine from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import {
  isCuratedFriendlyNickname,
  MAX_FRIENDLY_NICKNAME_LENGTH,
  MAX_NICKNAME_REROLLS,
  MIN_FRIENDLY_NICKNAME_LENGTH,
} from "@/i18n/friendlyNicknames";
import { createClientTransport } from "@/network/clientTransport";
import {
  createHostTransport,
  type HostTransport,
  isWithinPeerPayloadLimits,
} from "@/network/hostTransport";
import { BROADCAST_CHANNEL_NAME } from "@/network/protocol";
import {
  clearHostSettings,
  loadHostSettings,
  saveHostSettings,
} from "@/network/storage/hostSettings";
import {
  DEFAULT_GAME_SETTINGS,
  DEFAULT_PLAYER_AVATAR,
  getFallbackAvatar,
  isValidClientMessage,
  isValidRoomState,
  type Player,
  type RoomState,
  type UiLocale,
} from "@/types";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import {
  type AppHostTransportContext,
  createAppHostTransportWithBridge,
} from "./hostTransportBridge";
import { roomEngineLoader } from "./loaders/engineLoaders";
import { createHomeScreen } from "./screens/home";
import { createLobbyScreen } from "./screens/lobby";
import { createModerationController } from "./session/moderationController";
import { createInitialSessionState } from "./session/types";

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

function createHostBridgeHarness(initialRoom: RoomState, locale: UiLocale = "en") {
  roomEngineLoader.register(roomEngine);
  const room = initialRoom;
  const guestLocales = new Map<string, UiLocale>();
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
    getGuestLocale: vi.fn((playerId) => guestLocales.get(playerId)),
    setGuestLocale: vi.fn((playerId, nextLocale) => {
      guestLocales.set(playerId, nextLocale);
    }),
    deleteGuestLocale: vi.fn((playerId) => {
      guestLocales.delete(playerId);
    }),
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
    guestLocales,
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
    expect(randomAvatarBtn).toBeNull();
    expect(rollNickBtn?.className).toContain("min-h-[44px]");
    expect(rollNickBtn?.className).toContain("min-w-[44px]");
    expect(rollNickBtn?.querySelector("svg")).not.toBeNull();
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

  it("validates optional locale on JOIN, REJOIN, REROLL_NICKNAME, and CLAIM_SEAT and keeps full REJOIN within peer payload limits", () => {
    const validToken = "A".repeat(32);

    // Valid locales ("he", "en") and omitted locale
    for (const locale of ["he", "en", undefined] as const) {
      const opt = locale ? { locale } : {};
      expect(
        isValidClientMessage({ type: "JOIN", playerId: "p_guest", nickname: "Alex", ...opt }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "p_guest",
          nickname: "Alex",
          reconnectToken: validToken,
          avatarEmoji: "🦁",
          avatarColor: "amber",
          asSpectator: false,
          ...opt,
        }),
      ).toBe(true);
      expect(isValidClientMessage({ type: "REROLL_NICKNAME", playerId: "p_guest", ...opt })).toBe(
        true,
      );
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "p_guest",
          nickname: "Alex",
          avatarEmoji: "🦊",
          avatarColor: "sky",
          ...opt,
        }),
      ).toBe(true);
    }

    // Invalid locale values are rejected across all four message types
    for (const badLocale of ["fr", "", "HE", 123, true, {}]) {
      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "p_guest",
          nickname: "Alex",
          locale: badLocale,
        }),
      ).toBe(false);
      expect(isValidClientMessage({ type: "REJOIN", playerId: "p_guest", locale: badLocale })).toBe(
        false,
      );
      expect(
        isValidClientMessage({ type: "REROLL_NICKNAME", playerId: "p_guest", locale: badLocale }),
      ).toBe(false);
      expect(
        isValidClientMessage({ type: "CLAIM_SEAT", playerId: "p_guest", locale: badLocale }),
      ).toBe(false);
    }

    // Full 8-key REJOIN payload with locale passes isWithinPeerPayloadLimits (MAX_PEER_MESSAGE_KEYS = 8)
    const fullRejoinPayload = {
      type: "REJOIN",
      playerId: "p_guest_full",
      nickname: "Alex",
      reconnectToken: validToken,
      avatarEmoji: "🦁",
      avatarColor: "amber",
      asSpectator: false,
      locale: "en",
    };
    expect(Object.keys(fullRejoinPayload)).toHaveLength(8);
    expect(isValidClientMessage(fullRejoinPayload)).toBe(true);
    expect(isWithinPeerPayloadLimits(fullRejoinPayload, 4_096)).toBe(true);
  });

  it("emits FRIENDLY_NICKNAMES_INACTIVE on inactive reroll, NICKNAME_REROLLS_EXHAUSTED at 0, and forwards guest locale through transports", () => {
    class LocalFakeBroadcastChannel {
      static channels = new Map<string, Set<LocalFakeBroadcastChannel>>();
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        const group = LocalFakeBroadcastChannel.channels.get(name) ?? new Set();
        group.add(this);
        LocalFakeBroadcastChannel.channels.set(name, group);
      }
      postMessage(data: unknown) {
        const group = LocalFakeBroadcastChannel.channels.get(this.name);
        if (!group) return;
        for (const ch of group) {
          if (ch !== this && ch.onmessage) {
            ch.onmessage({ data: structuredClone(data) } as MessageEvent);
          }
        }
      }
      close() {
        LocalFakeBroadcastChannel.channels.get(this.name)?.delete(this);
      }
    }

    vi.stubGlobal("BroadcastChannel", LocalFakeBroadcastChannel);

    const room = makeRoom({
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: false },
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true }),
      },
      spectators: {},
    });

    const onClientJoin = vi.fn(
      (
        playerId: string,
        _nickname: string,
        _isRejoin: boolean,
        _avatar?: Partial<typeof DEFAULT_PLAYER_AVATAR>,
        asSpectator?: boolean,
      ) => {
        if (asSpectator) {
          room.spectators = {
            ...room.spectators,
            [playerId]: { id: playerId, nickname: "Spec", connected: true, joinedAt: Date.now() },
          };
          return {
            accepted: true as const,
            role: "spectator" as const,
            assignedNickname: "Spec",
            room,
          };
        }
        room.players[playerId] = makePlayer({
          id: playerId,
          nickname: "Lucky Falcon",
          nicknameRerollsRemaining: 0,
        });
        return {
          accepted: true as const,
          role: "player" as const,
          assignedNickname: "Lucky Falcon",
          room,
        };
      },
    );
    const onClientRerollNickname = vi.fn();
    const onClientClaimSeat = vi.fn((playerId: string) => {
      room.players[playerId] = makePlayer({ id: playerId, nickname: "Brave Fox" });
      return {
        accepted: true as const,
        role: "player" as const,
        assignedNickname: "Brave Fox",
        room,
      };
    });

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientRerollNickname,
        onClientClaimSeat,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      { nicknameUpdateThrottleMs: 0 },
    );
    host.start("FRND1");
    host.broadcast(room, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));

    let clientLocale: UiLocale = "en";
    const clientErrors: Array<{ code: string; message: string }> = [];
    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onJoinAck: vi.fn(),
        onRoomSync: vi.fn(),
        onKicked: vi.fn(),
        onError: (code, message) => {
          clientErrors.push({ code, message });
        },
        onHostDisconnected: vi.fn(),
      },
      {
        getLocale: () => clientLocale,
        localProbeTimeoutMs: 50,
      },
    );

    // 1. Client joins as spectator with locale "en"
    client.connect("FRND1", "p_mixed", "Guest", false, undefined, DEFAULT_PLAYER_AVATAR, true);
    expect(onClientJoin).toHaveBeenCalledWith(
      "p_mixed",
      "Guest",
      false,
      DEFAULT_PLAYER_AVATAR,
      true,
      "en",
    );

    // 2. Spectator switches UI locale to "he" and claims a seat -> forwards "he"
    clientLocale = "he";
    expect(client.claimSeat?.("Guest", DEFAULT_PLAYER_AVATAR)).toBe(true);
    expect(onClientClaimSeat).toHaveBeenCalledWith("p_mixed", "Guest", DEFAULT_PLAYER_AVATAR, "he");

    // 3. Reroll while friendlyNicknames is false -> emits FRIENDLY_NICKNAMES_INACTIVE (not ENFORCED)
    expect(client.rerollNickname?.()).toBe(true);
    expect(clientErrors.some((e) => e.code === "FRIENDLY_NICKNAMES_INACTIVE")).toBe(true);
    expect(clientErrors.some((e) => e.code === "FRIENDLY_NICKNAMES_ENFORCED")).toBe(false);

    // 4. Enable friendlyNicknames with 0 rerolls remaining -> emits NICKNAME_REROLLS_EXHAUSTED
    room.settings.friendlyNicknames = true;
    room.players["p_mixed"] = makePlayer({
      id: "p_mixed",
      nickname: "Brave Fox",
      nicknameRerollsRemaining: 0,
    });
    host.broadcast(room, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));
    expect(client.rerollNickname?.()).toBe(true);
    expect(clientErrors.some((e) => e.code === "NICKNAME_REROLLS_EXHAUSTED")).toBe(true);

    // 5. Give player rerolls and switch locale to "en" -> forwards "en" to onClientRerollNickname
    room.players["p_mixed"].nicknameRerollsRemaining = 2;
    host.broadcast(room, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));
    clientLocale = "en";
    expect(client.rerollNickname?.()).toBe(true);
    expect(onClientRerollNickname).toHaveBeenCalledWith("p_mixed", "en");

    client.dispose();
    host.dispose();
  });

  it("assigns curated nicknames in each guest's UI locale in mixed-locale rooms and falls back to host locale when omitted", () => {
    // Host UI is Hebrew ("he")
    const room = makeRoom({
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "מארח", isHost: true, ready: true }),
      },
      spectators: {},
    });
    const { callbacks, guestLocales } = createHostBridgeHarness(room, "he");

    // 1. English guest joins Hebrew host room -> receives English curated nickname
    const enJoin = callbacks.onClientJoin("p_en_guest", "CustomEn", false, undefined, false, "en");
    expect(enJoin.accepted).toBe(true);
    expect(isCuratedFriendlyNickname(enJoin.assignedNickname ?? "", "en")).toBe(true);
    expect(guestLocales.get("p_en_guest")).toBe("en");

    // 2. Legacy guest omits locale -> falls back to host locale ("he")
    const legacyJoin = callbacks.onClientJoin("p_legacy", "CustomLegacy", false);
    expect(legacyJoin.accepted).toBe(true);
    expect(isCuratedFriendlyNickname(legacyJoin.assignedNickname ?? "", "he")).toBe(true);
    expect(guestLocales.has("p_legacy")).toBe(false);

    // 3. English spectator joins Hebrew host room -> receives English curated nickname
    const enSpecJoin = callbacks.onClientJoin(
      "p_en_spec",
      "CustomSpec",
      false,
      undefined,
      true,
      "en",
    );
    expect(enSpecJoin.accepted).toBe(true);
    expect(isCuratedFriendlyNickname(enSpecJoin.assignedNickname ?? "", "en")).toBe(true);
    expect(guestLocales.get("p_en_spec")).toBe("en");

    // 4. Spectator claims seat without explicit locale -> uses stored "en" locale
    const claimDecision = callbacks.onClientClaimSeat?.("p_en_spec", "CustomClaim");
    expect(claimDecision?.accepted).toBe(true);
    expect(isCuratedFriendlyNickname(claimDecision?.assignedNickname ?? "", "en")).toBe(true);

    // 5. English guest rerolls without explicit locale -> uses stored "en" locale
    const prevEnNick = room.players["p_en_guest"]?.nickname ?? "";
    callbacks.onClientRerollNickname?.("p_en_guest");
    const nextEnNick = room.players["p_en_guest"]?.nickname ?? "";
    expect(nextEnNick).not.toBe(prevEnNick);
    expect(isCuratedFriendlyNickname(nextEnNick, "en")).toBe(true);

    // 6. English guest switches to Hebrew on reroll -> receives Hebrew curated nickname & updates stored locale
    callbacks.onClientRerollNickname?.("p_en_guest", "he");
    expect(isCuratedFriendlyNickname(room.players["p_en_guest"]?.nickname ?? "", "he")).toBe(true);
    expect(guestLocales.get("p_en_guest")).toBe("he");

    // 7. Leaving clears stored guest locale
    callbacks.onClientLeave("p_en_guest");
    expect(guestLocales.has("p_en_guest")).toBe(false);
  });

  it("retroactively reassigns lobby nicknames using each guest's tracked UI locale and localizes all three wire error toasts in Hebrew and English", async () => {
    class SharedBroadcastChannel {
      static channels = new Map<string, Set<SharedBroadcastChannel>>();
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        const group = SharedBroadcastChannel.channels.get(name) ?? new Set();
        group.add(this);
        SharedBroadcastChannel.channels.set(name, group);
      }
      postMessage(data: unknown) {
        const group = SharedBroadcastChannel.channels.get(this.name);
        if (!group) return;
        for (const ch of group) {
          if (ch !== this && ch.onmessage) {
            ch.onmessage({ data: structuredClone(data) } as MessageEvent);
          }
        }
      }
      close() {
        SharedBroadcastChannel.channels.get(this.name)?.delete(this);
      }
    }

    vi.stubGlobal("BroadcastChannel", SharedBroadcastChannel);
    window.history.replaceState({}, "", "/");

    // Host mounts in Hebrew ("he") with Friendly Nicknames initially OFF
    await setLocale("he", { persist: false });
    const hostRoot = document.createElement("div");
    document.body.appendChild(hostRoot);
    const unmountHost = mountNamesisApp(hostRoot);

    try {
      hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
      await vi.waitFor(() => {
        expect(hostRoot.querySelector("#btn-toggle-friendly-nicknames")).not.toBeNull();
      });

      const hostSession = JSON.parse(
        window.localStorage.getItem("namesis_host_session_v1") ?? "{}",
      ) as { room?: { code?: string } };
      const roomCode = hostSession.room?.code ?? "";
      expect(roomCode.length).toBeGreaterThanOrEqual(4);

      // Connect an English guest ("en") and a legacy guest (no locale) via BroadcastChannel
      const guestChannel = new SharedBroadcastChannel(BROADCAST_CHANNEL_NAME);
      const receivedByGuest: Array<{ type?: string; code?: string; room?: RoomState }> = [];
      guestChannel.onmessage = (ev) => {
        const env = ev.data as { direction?: string; payload?: unknown };
        if (env.direction === "h2c" && env.payload && typeof env.payload === "object") {
          receivedByGuest.push(env.payload as { type?: string; code?: string; room?: RoomState });
        }
      };

      guestChannel.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        direction: "c2h",
        roomCode,
        senderId: "sender_en",
        payload: {
          type: "JOIN",
          playerId: "p_en_retro",
          nickname: "CustomEnglish",
          locale: "en",
        },
      });
      guestChannel.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        direction: "c2h",
        roomCode,
        senderId: "sender_legacy",
        payload: {
          type: "JOIN",
          playerId: "p_legacy_retro",
          nickname: "CustomLegacy",
        },
      });

      await vi.waitFor(() => {
        const latestSync = [...receivedByGuest].reverse().find((m) => m.type === "SYNC_ROOM");
        expect(latestSync?.room?.players["p_en_retro"]).toBeDefined();
        expect(latestSync?.room?.players["p_legacy_retro"]).toBeDefined();
      });

      // Host toggles Friendly Nicknames ON -> retroactive lobby reassignment
      hostRoot.querySelector<HTMLButtonElement>("#btn-toggle-friendly-nicknames")?.click();

      await vi.waitFor(() => {
        const latestSync = [...receivedByGuest].reverse().find((m) => m.type === "SYNC_ROOM");
        const enNick = latestSync?.room?.players["p_en_retro"]?.nickname ?? "";
        const legacyNick = latestSync?.room?.players["p_legacy_retro"]?.nickname ?? "";
        expect(isCuratedFriendlyNickname(enNick, "en")).toBe(true);
        expect(isCuratedFriendlyNickname(legacyNick, "he")).toBe(true);
      });

      guestChannel.close();
    } finally {
      unmountHost();
      SharedBroadcastChannel.channels.clear();
    }

    // Verify localizeWireError toast output in Hebrew and English for all 3 codes
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?room=ERR11");
    const errRoom = makeRoom({
      code: "ERR11",
      settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
      players: {
        host_ERR11: makePlayer({ id: "host_ERR11", nickname: "מארח", isHost: true }),
      },
    });
    const errHost = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (playerId) => {
          errRoom.players[playerId] = makePlayer({
            id: playerId,
            nickname: "שועל מהיר",
            nicknameRerollsRemaining: 0,
          });
          return {
            accepted: true,
            role: "player",
            assignedNickname: "שועל מהיר",
            room: errRoom,
          };
        },
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      { nicknameUpdateThrottleMs: 0 },
    );
    errHost.start("ERR11");
    errHost.broadcast(errRoom, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));

    const hostCh = new SharedBroadcastChannel(BROADCAST_CHANNEL_NAME);
    let guestSenderId: string | undefined;
    let guestPlayerId: string | undefined;
    hostCh.onmessage = (ev) => {
      const env = ev.data as {
        direction?: string;
        senderId?: string;
        roomCode?: string;
        payload?: { playerId?: string };
      };
      if (env.roomCode === "ERR11" && env.direction === "c2h" && env.senderId) {
        guestSenderId = env.senderId;
        if (env.payload?.playerId) {
          guestPlayerId = env.payload.playerId;
        }
      }
    };
    const guestRoot = document.createElement("div");
    document.body.appendChild(guestRoot);
    await setLocale("he", { persist: false });
    const unmountGuest = mountNamesisApp(guestRoot);

    try {
      const nickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick");
      if (nickInput) {
        nickInput.value = "דני";
        nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

      await vi.waitFor(() => {
        expect(guestRoot.querySelector("#btn-reroll-guest-nickname")).not.toBeNull();
      });

      const sendFromGuest = (payload: Record<string, unknown>) => {
        hostCh.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode: "ERR11",
          direction: "c2h",
          senderId: guestSenderId,
          payload,
        });
      };

      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });

        // 1. FRIENDLY_NICKNAMES_ENFORCED
        errRoom.settings.friendlyNicknames = true;
        errHost.broadcast(errRoom, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));
        sendFromGuest({
          type: "UPDATE_NICKNAME",
          playerId: guestPlayerId,
          nickname: "BlockedName",
        });
        await vi.waitFor(() => {
          expect(document.querySelector("#toast-banner")?.textContent?.trim()).toBe(
            t("we.FRIENDLY_NICKNAMES_ENFORCED"),
          );
        });

        // 2. NICKNAME_REROLLS_EXHAUSTED
        sendFromGuest({
          type: "REROLL_NICKNAME",
          playerId: guestPlayerId,
          locale,
        });
        await vi.waitFor(() => {
          expect(document.querySelector("#toast-banner")?.textContent?.trim()).toBe(
            t("we.NICKNAME_REROLLS_EXHAUSTED"),
          );
        });

        // 3. FRIENDLY_NICKNAMES_INACTIVE
        errRoom.settings.friendlyNicknames = false;
        errHost.broadcast(errRoom, (r, peerId) => roomEngine.sanitizeRoomForPeer(r, peerId));
        sendFromGuest({
          type: "REROLL_NICKNAME",
          playerId: guestPlayerId,
          locale,
        });
        await vi.waitFor(() => {
          expect(document.querySelector("#toast-banner")?.textContent?.trim()).toBe(
            t("we.FRIENDLY_NICKNAMES_INACTIVE"),
          );
        });
      }
    } finally {
      unmountGuest();
      errHost.dispose();
      hostCh.close();
      SharedBroadcastChannel.channels.clear();
    }
  });

  it("uses singular, plural, and zero copy for reroll button ARIA and SR announcements in EN and HE (clamping negative counts to 0)", async () => {
    const cases: ReadonlyArray<{
      locale: UiLocale;
      ariaPlural: string;
      ariaOne: string;
      ariaZero: string;
      srPlural: string;
      srOne: string;
      srZero: string;
      srNegative: string;
    }> = [
      {
        locale: "en",
        ariaPlural: "Reroll (2) — 2 spins remaining",
        ariaOne: "Reroll (1) — 1 spin remaining",
        ariaZero: "Reroll (0) — no spins remaining",
        srPlural: "Your nickname changed to Brave Fox. 2 spins remaining",
        srOne: "Your nickname changed to Clever Owl. 1 spin remaining",
        srZero: "Your nickname changed to Swift Hawk. No spins remaining",
        srNegative: "Your nickname changed to Quiet Bear. No spins remaining",
      },
      {
        locale: "he",
        ariaPlural: "הגרל שוב (2) — נותרו 2 הגרלות",
        ariaOne: "הגרל שוב (1) — נותרה הגרלה אחת",
        ariaZero: "הגרל שוב (0) — לא נותרו הגרלות",
        srPlural: "הכינוי שלך עודכן ל־Brave Fox. נותרו 2 הגרלות",
        srOne: "הכינוי שלך עודכן ל־Clever Owl. נותרה הגרלה אחת",
        srZero: "הכינוי שלך עודכן ל־Swift Hawk. לא נותרו הגרלות",
        srNegative: "הכינוי שלך עודכן ל־Quiet Bear. לא נותרו הגרלות",
      },
    ];

    for (const c of cases) {
      await setLocale(c.locale, { persist: false });

      const initialRoom = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true, ready: true }),
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Initial Nick",
            nicknameRerollsRemaining: 3,
          }),
        },
      });

      const lobby = createLobbyScreen(
        initialRoom,
        "player",
        "p_guest",
        "ready",
        "https://namesis.app/",
        "Initial Nick",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
          onRerollNickname: vi.fn(),
        },
      );
      document.body.replaceChildren(lobby.element);

      // Baseline patch sets lastFriendlySelfNickname without announcing
      lobby.patch(initialRoom, "ready");

      // 2 spins remaining (plural)
      const room2 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Brave Fox",
            nicknameRerollsRemaining: 2,
          }),
        },
      });
      lobby.patch(room2, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaPlural);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srPlural);

      // 1 spin remaining (singular)
      const room1 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Clever Owl",
            nicknameRerollsRemaining: 1,
          }),
        },
      });
      lobby.patch(room1, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaOne);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srOne);

      // 0 spins remaining (zero)
      const room0 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Swift Hawk",
            nicknameRerollsRemaining: 0,
          }),
        },
      });
      lobby.patch(room0, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaZero);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srZero);

      // Negative count clamped to 0
      const roomNeg = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Quiet Bear",
            nicknameRerollsRemaining: -2,
          }),
        },
      });
      lobby.patch(roomNeg, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaZero);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srNegative);

      lobby.dispose?.();
    }
  });

  it("moderationController renamePlayerInRoom and rerollPlayerNicknameInRoom validate, disambiguate, lock, broadcast, and toast", async () => {
    await setLocale("en", { persist: false });
    roomEngineLoader.register(roomEngine);

    const state = createInitialSessionState();
    state.screen = "room";
    state.role = "host";
    state.room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_fox: makePlayer({ id: "p_fox", nickname: "CosmicFox" }),
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99" }),
        bot_1: makePlayer({ id: "bot_1", nickname: "BotOne", isBot: true }),
      },
    });
    state.guestUiLocales.set("p_bad", "en");

    const broadcastHostRoom = vi.fn();
    const patchLobby = vi.fn();
    const patchActiveRoomView = vi.fn();
    const showToast = vi.fn();
    state.mountedView = {
      key: "lobby",
      screen: "room",
      phase: "lobby",
      round: 0,
      lobby: { patch: patchLobby } as never,
    };

    const moderation = createModerationController({
      state,
      dom: {
        screenMount: document.createElement("div"),
        modalRoot: document.createElement("div"),
        headerBlockedPlayersBtn: document.createElement("button"),
        headerBlockedPlayersLabel: document.createElement("span"),
      },
      services: {
        toastController: {
          showToast,
          syncBottomOffset: vi.fn(),
          getActiveTag: () => null,
          dismiss: vi.fn(),
        } as never,
        publicBaseUrl: "https://example.test",
        isDisposed: () => false,
        getActiveUiLocale: () => "en",
      },
      profile: { updateUrlRoomParam: vi.fn() },
      chrome: { syncHeaderChrome: vi.fn(), syncHeaderStatusStrip: vi.fn() },
      modals: {
        openDeferredModal: vi.fn(),
        getActiveModal: () => null,
        setActiveModal: vi.fn(),
        clearActiveModalState: vi.fn(),
      },
      getEffectiveRoomPeerStatus: () => "ready",
      broadcastHostRoom,
      patchActiveRoomView,
      syncRoomHeaderChrome: vi.fn(),
      deletePendingBotGuess: vi.fn(),
      stopResultsAutoAdvanceIfIneligible: () => false,
      getResultsAutoAdvancePauseReason: () => null,
      clearResultsAutoAdvanceKickPauseReason: vi.fn(),
      maybeAdvanceInputRound: vi.fn(),
    });

    // Ignores host, bots, and short names (< 2 trimmed chars)
    moderation.renamePlayerInRoom("host_FRND1", "NewHost");
    moderation.renamePlayerInRoom("bot_1", "NewBot");
    moderation.renamePlayerInRoom("p_bad", " x ");
    expect(broadcastHostRoom).not.toHaveBeenCalled();
    expect(state.room.players.p_bad?.nickname).toBe("BadName99");

    // Disambiguates colliding custom name, sets nicknameLockedByHost, broadcasts with immediateStorage, patches & toasts
    moderation.renamePlayerInRoom("p_bad", "  CosmicFox  ");
    expect(state.room.players.p_bad?.nickname).toBe("CosmicFox 2");
    expect(state.room.players.p_bad?.nicknameLockedByHost).toBe(true);
    expect(broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
    expect(patchLobby).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("lobby.hostRenameToast", { nickname: "CosmicFox 2" }));

    // Caps custom names at 18 chars
    moderation.renamePlayerInRoom("p_bad", "VeryLongNicknameExceedingLimit");
    expect(state.room.players.p_bad?.nickname.length).toBeLessThanOrEqual(18);

    // Safe-name reroll picks a curated friendly nickname, locks, broadcasts, patches & toasts
    const beforeSafe = state.room.players.p_bad?.nickname;
    moderation.rerollPlayerNicknameInRoom("p_bad");
    const afterSafe = state.room.players.p_bad?.nickname ?? "";
    expect(afterSafe).not.toBe(beforeSafe);
    expect(isCuratedFriendlyNickname(afterSafe, "en")).toBe(true);
    expect(state.room.players.p_bad?.nicknameLockedByHost).toBe(true);
    expect(showToast).toHaveBeenLastCalledWith(
      t("lobby.hostSafeNameToast", { nickname: afterSafe }),
    );

    // Rejects edits outside lobby phase
    state.room.phase = "input";
    const callsBefore = broadcastHostRoom.mock.calls.length;
    moderation.renamePlayerInRoom("p_fox", "BlockedPhase");
    moderation.rerollPlayerNicknameInRoom("p_fox");
    expect(broadcastHostRoom.mock.calls.length).toBe(callsBefore);
  });

  it("hostTransportBridge rejects onClientUpdateNickname when player is locked by host", async () => {
    await setLocale("en", { persist: false });
    const room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_locked: makePlayer({
          id: "p_locked",
          nickname: "SafeFox",
          nicknameLockedByHost: true,
        }),
      },
    });
    const harness = createHostBridgeHarness(room, "en");
    harness.callbacks.onClientUpdateNickname?.("p_locked", "SneakyEdit");
    expect(room.players.p_locked?.nickname).toBe("SafeFox");
    expect(harness.ctx.broadcastHostRoom).not.toHaveBeenCalled();
  });

  it("lobby roster supports inline host rename, safe-name reroll, mutual exclusivity, focus preservation, and auto-close", async () => {
    await setLocale("en", { persist: false });
    const room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_fox: makePlayer({ id: "p_fox", nickname: "CosmicFox" }),
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99" }),
        bot_1: makePlayer({ id: "bot_1", nickname: "BotOne", isBot: true }),
      },
    });

    const onRenamePlayer = vi.fn();
    const onRerollPlayerNickname = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_FRND1",
      "ready",
      "https://namesis.app/",
      "Maya",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onRenamePlayer,
        onRerollPlayerNickname,
        onTransferHost: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { locale: "en", relayFailoverActive: true },
    );
    document.body.appendChild(lobby.element);

    // Compact 44px rename button appears only on non-host human rows
    expect(lobby.element.querySelector('[data-host-rename-player-id="host_FRND1"]')).toBeNull();
    expect(lobby.element.querySelector('[data-host-rename-player-id="bot_1"]')).toBeNull();
    const badRenameBtn = lobby.element.querySelector<HTMLButtonElement>(
      '[data-host-rename-player-id="p_bad"]',
    );
    expect(badRenameBtn).not.toBeNull();
    expect(badRenameBtn?.className).toContain("min-h-[44px]");
    expect(badRenameBtn?.className).toContain("min-w-[44px]");

    // Clicking rename opens inline editor, focuses input, and hides kick/transfer buttons on that row
    badRenameBtn?.click();
    const input = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    expect(input).not.toBeNull();
    expect(input?.value).toBe("BadName99");
    expect(document.activeElement).toBe(input);
    const badRow = lobby.element.querySelector('[data-lobby-player-id="p_bad"]');
    expect(badRow?.querySelector('[data-kick-btn="true"]')).toBeNull();
    expect(badRow?.querySelector('[data-transfer-host-btn="true"]')).toBeNull();

    // Preserves focus and selection when another player joins while editing
    if (input) {
      input.value = "Sunny";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.setSelectionRange(2, 5);
    }
    const roomWithExtra = makeRoom({
      players: {
        ...room.players,
        p_new: makePlayer({ id: "p_new", nickname: "NewGuest" }),
      },
    });
    lobby.patch(roomWithExtra, "ready");
    const restoredInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    expect(restoredInput).not.toBeNull();
    expect(restoredInput?.value).toBe("Sunny");
    expect(document.activeElement).toBe(restoredInput);
    expect(restoredInput?.selectionStart).toBe(2);
    expect(restoredInput?.selectionEnd).toBe(5);

    // Rejects < 2 trimmed chars and keeps focus on input
    if (restoredInput) {
      restoredInput.value = " a ";
      restoredInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-save-btn="true"]')?.click();
    expect(onRenamePlayer).not.toHaveBeenCalled();
    expect(lobby.element.querySelector("#host-rename-error")?.hasAttribute("hidden")).toBe(false);
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player"),
    );

    // Valid Save calls onRenamePlayer, closes editor, and restores focus to row's rename button
    const errorInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    if (errorInput) {
      errorInput.value = "SunnyFox";
      errorInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-save-btn="true"]')?.click();
    expect(onRenamePlayer).toHaveBeenCalledWith("p_bad", "SunnyFox");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]'),
    );

    // Reopen and tap Safe name button
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    lobby.element.querySelector<HTMLButtonElement>('[data-host-safe-name-btn="true"]')?.click();
    expect(onRerollPlayerNickname).toHaveBeenCalledWith("p_bad");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]'),
    );

    // Mutual exclusivity: arming host transfer on another row closes open rename editor
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    lobby.element
      .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p_fox"]')
      ?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(
      lobby.element
        .querySelector('[data-lobby-player-id="p_fox"]')
        ?.getAttribute("data-transfer-armed"),
    ).toBe("true");
    // Rename button hidden on transfer-armed row
    expect(lobby.element.querySelector('[data-host-rename-player-id="p_fox"]')).toBeNull();

    // Auto-closes inline editor when player disconnects
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    const roomDisconnected = makeRoom({
      players: {
        ...room.players,
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99", connected: false }),
      },
    });
    lobby.patch(roomDisconnected, "ready");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();

    // Auto-closes inline editor when room exits lobby phase
    lobby.patch(room, "ready");
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    lobby.patch({ ...room, phase: "input" }, "ready");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();

    lobby.dispose?.();
    lobby.element.remove();
  });

  it("hides guest self-edit nickname button when nicknameLockedByHost is true", async () => {
    await setLocale("en", { persist: false });
    const unlockedRoom = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_guest: makePlayer({ id: "p_guest", nickname: "Alex" }),
      },
    });

    const lobby = createLobbyScreen(
      unlockedRoom,
      "player",
      "p_guest",
      "ready",
      "https://namesis.app/",
      "Alex",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateNickname: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { locale: "en" },
    );
    document.body.appendChild(lobby.element);

    expect(lobby.element.querySelector("#btn-edit-guest-nickname")).not.toBeNull();

    // Open guest editor, then host locks nickname -> editor closes and button is hidden
    lobby.element.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.click();
    expect(lobby.element.querySelector("#inp-guest-nick")).not.toBeNull();

    const lockedRoom = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_guest: makePlayer({
          id: "p_guest",
          nickname: "SafeFox",
          nicknameLockedByHost: true,
        }),
      },
    });
    lobby.patch(lockedRoom, "ready");
    expect(lobby.element.querySelector("#inp-guest-nick")).toBeNull();
    expect(lobby.element.querySelector("#btn-edit-guest-nickname")).toBeNull();

    lobby.dispose?.();
    lobby.element.remove();
  });
});
