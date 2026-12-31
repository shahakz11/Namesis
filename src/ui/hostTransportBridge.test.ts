import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as roomEngine from "@/engine/room";
import type { createHostTransport, HostTransport } from "@/network/hostTransport";
import {
  type AppRole,
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  getFallbackAvatar,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type Player,
  REACTION_EMOJIS,
  type RoomState,
} from "@/types";
import {
  type AppHostTransportContext,
  createAppHostTransportWithBridge,
} from "./hostTransportBridge";
import { roomEngineLoader } from "./loaders/engineLoaders";

type HostCallbacks = Parameters<typeof createHostTransport>[0];

function createPlayer(overrides: Partial<Player> = {}): Player {
  const id = overrides.id ?? "p_alice";
  const fallback = getFallbackAvatar(id);
  return {
    id,
    nickname: "Alice",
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

function createHostHarness(options?: {
  room?: RoomState | null;
  role?: AppRole;
  hostBatchDepth?: number;
  isBlocked?: (playerId: string, nickname: string) => boolean;
  loadRoomEngine?: boolean;
}) {
  let room: RoomState | null =
    options && "room" in options ? (options.room ?? null) : roomEngine.createRoomState("ABCDE");
  if (room && !room.players.host_ABCDE) {
    room.players.host_ABCDE = createPlayer({
      id: "host_ABCDE",
      nickname: "Host",
      isHost: true,
      ready: true,
    });
  }

  let role: AppRole = options?.role ?? "host";
  let hostBatchDepth = options?.hostBatchDepth ?? 0;

  if (options?.loadRoomEngine === false) {
    roomEngineLoader.reset();
  } else {
    roomEngineLoader.register(roomEngine);
  }

  const ctx: AppHostTransportContext = {
    isDisposed: vi.fn(() => false),
    getRoom: vi.fn(() => room),
    getRole: vi.fn(() => role),
    isSoloSession: vi.fn(() => false),
    getHostBatchDepth: vi.fn(() => hostBatchDepth),
    setHostBatchDepth: vi.fn((depth) => {
      hostBatchDepth = depth;
    }),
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
    hostPlayerIdFor: vi.fn((code: string) => `host_${code}`),
    setLocalPlayerId: vi.fn(),
    broadcastHostRoom: vi.fn(),
    patchActiveRoomView: vi.fn(),
    localizeJoinRejectCode: vi.fn((code, canSpectate) => `${code}:${String(canSpectate)}`),
    isPlayerBlockedFromRoom: vi.fn((playerId, nickname) =>
      options?.isBlocked ? options.isBlocked(playerId, nickname) : false,
    ),
    getDefaultSpectatorNickname: vi.fn(() => "Spectator"),
    getActiveUiLocale: vi.fn(() => "en" as const),
    playCue: vi.fn(),
    recordHostSubmission: vi.fn(),
    dispatchHostReactionBurst: vi.fn(),
    syncHostAfterPlayerDeparture: vi.fn(),
  };

  let capturedCallbacks: HostCallbacks | undefined;
  const fakeCreateTransport = vi.fn((callbacks: HostCallbacks) => {
    capturedCallbacks = callbacks;
    return {
      dispose: vi.fn(),
    } as unknown as HostTransport;
  });

  const transport = createAppHostTransportWithBridge(
    fakeCreateTransport as unknown as typeof createHostTransport,
    ctx,
  );

  if (
    !capturedCallbacks?.onClientUpdateAvatar ||
    !capturedCallbacks.onClientUpdateNickname ||
    !capturedCallbacks.onClientSetReady ||
    !capturedCallbacks.onClientClaimSeat ||
    !capturedCallbacks.onClientReaction
  ) {
    throw new Error("Expected createHostTransport to receive all nine host room callbacks");
  }

  const callbacks = {
    ...capturedCallbacks,
    onClientUpdateAvatar: capturedCallbacks.onClientUpdateAvatar,
    onClientUpdateNickname: capturedCallbacks.onClientUpdateNickname,
    onClientSetReady: capturedCallbacks.onClientSetReady,
    onClientClaimSeat: capturedCallbacks.onClientClaimSeat,
    onClientReaction: capturedCallbacks.onClientReaction,
  };

  return {
    callbacks,
    ctx,
    transport,
    getRoom: () => room,
    setRoom: (next: RoomState | null) => {
      room = next;
    },
    setRole: (next: AppRole) => {
      role = next;
    },
    setHostBatchDepth: (next: number) => {
      hostBatchDepth = next;
    },
  };
}

describe("createAppHostTransportWithBridge host room callbacks", () => {
  const validEmoji = AVATAR_EMOJIS[0] ?? "🦊";
  const validColor = AVATAR_COLORS[0] ?? "indigo";
  const altEmoji = AVATAR_EMOJIS[1] ?? "🐼";
  const altColor = AVATAR_COLORS[1] ?? "emerald";
  const validReaction = REACTION_EMOJIS[0] ?? "🔥";

  beforeEach(() => {
    roomEngineLoader.reset();
  });

  afterEach(() => {
    roomEngineLoader.reset();
  });

  describe("onClientJoin", () => {
    it("registers a new human player in lobby and preserves fallback/explicit avatar rules", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");

      const res = callbacks.onClientJoin("p_dana", "Dana", false, {
        emoji: validEmoji,
        color: validColor,
      });

      expect(res.accepted).toBe(true);
      if (res.accepted) {
        expect(res.role).toBe("player");
        expect(res.assignedNickname).toBe("Dana");
        expect(res.room?.code).toBe("ABCDE");
      }
      expect(room.players.p_dana).toEqual({
        id: "p_dana",
        nickname: "Dana",
        score: 0,
        isBot: false,
        isHost: false,
        avatarEmoji: validEmoji,
        avatarColor: validColor,
        connected: true,
        joinedMidRound: false,
        ready: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      });
      expect(ctx.playCue).toHaveBeenCalledWith("join");
      expect(ctx.broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(1);
    });

    it("marks joinedMidRound true during active rounds and falls back on invalid avatar", () => {
      const { callbacks, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.phase = "input";

      const res = callbacks.onClientJoin("p_mid", "Noam", false, {
        emoji: "not-valid-emoji" as unknown as AvatarEmoji,
        color: "not-valid-color" as unknown as AvatarColor,
      });

      expect(res.accepted).toBe(true);
      const fallback = getFallbackAvatar("p_mid");
      expect(room.players.p_mid?.joinedMidRound).toBe(true);
      expect(room.players.p_mid?.avatarEmoji).toBe(fallback.emoji);
      expect(room.players.p_mid?.avatarColor).toBe(fallback.color);
    });

    it("handles returning player rejoin and rejects duplicate or reserved IDs", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_ret = createPlayer({
        id: "p_ret",
        nickname: "Yael",
        score: 42,
        streak: 3,
        connected: false,
        ready: true,
        joinedMidRound: true,
      });

      const dup = callbacks.onClientJoin("p_ret", "Yael", false);
      expect(dup).toMatchObject({ accepted: false, reasonCode: "DUPLICATE_PLAYER_ID" });

      const rejoin = callbacks.onClientJoin("p_ret", "Other", true, {
        emoji: altEmoji,
        color: altColor,
      });
      expect(rejoin.accepted).toBe(true);
      expect(room.players.p_ret?.connected).toBe(true);
      expect(room.players.p_ret?.ready).toBe(false);
      expect(room.players.p_ret?.score).toBe(42);
      expect(room.players.p_ret?.streak).toBe(3);
      expect(room.players.p_ret?.joinedMidRound).toBe(true);
      expect(room.players.p_ret?.avatarEmoji).toBe(altEmoji);
      expect(room.players.p_ret?.avatarColor).toBe(altColor);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(1);

      expect(callbacks.onClientJoin("host_ABCDE", "Spoof", true)).toMatchObject({
        accepted: false,
        reasonCode: "RESERVED_PLAYER_ID",
      });
      expect(callbacks.onClientJoin("x", "Short", false)).toMatchObject({
        accepted: false,
        reasonCode: "INVALID_PLAYER_ID",
      });
    });

    it("handles explicit spectator joins, spectator rejoins, and room/spectator capacity rejections", () => {
      const blockedIds = new Set<string>();
      const { callbacks, ctx, getRoom, setHostBatchDepth } = createHostHarness({
        isBlocked: (id) => blockedIds.has(id),
      });
      const room = getRoom();
      if (!room) throw new Error("expected room");

      const specJoin = callbacks.onClientJoin("s_one", "Watcher", false, undefined, true);
      expect(specJoin).toMatchObject({
        accepted: true,
        role: "spectator",
        assignedNickname: "Watcher",
      });
      expect(room.spectators?.s_one?.connected).toBe(true);
      expect(ctx.syncHeaderChrome).toHaveBeenCalledTimes(1);

      // Rejoin spectator while inside a host batch skips syncHeaderChrome
      if (room.spectators?.s_one) {
        room.spectators.s_one.connected = false;
      }
      setHostBatchDepth(1);
      const specRejoin = callbacks.onClientJoin("s_one", "Watcher", true);
      expect(specRejoin).toMatchObject({ accepted: true, role: "spectator" });
      expect(room.spectators?.s_one?.connected).toBe(true);
      expect(ctx.syncHeaderChrome).toHaveBeenCalledTimes(1);

      // Blocked spectator rejoin
      blockedIds.add("s_one");
      expect(callbacks.onClientJoin("s_one", "Watcher", true)).toMatchObject({
        accepted: false,
        reasonCode: "PLAYER_BLOCKED",
        canSpectate: false,
      });

      // Locked room exposes canSpectate metadata
      room.isLocked = true;
      expect(callbacks.onClientJoin("p_new", "Newbie", false)).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_LOCKED",
        canSpectate: true,
        spectatorCount: 1,
      });
      room.isLocked = false;

      // Spectators disabled
      room.settings.allowSpectators = false;
      expect(callbacks.onClientJoin("s_two", "Two", false, undefined, true)).toMatchObject({
        accepted: false,
        reasonCode: "SPECTATORS_DISABLED",
        canSpectate: false,
      });
      room.settings.allowSpectators = true;

      // Spectators full
      for (let i = 0; i < MAX_SPECTATORS_PER_ROOM; i++) {
        room.spectators = room.spectators ?? {};
        room.spectators[`s_fill_${i}`] = {
          id: `s_fill_${i}`,
          nickname: `Spec ${i}`,
          connected: true,
          joinedAt: 1,
        };
      }
      expect(callbacks.onClientJoin("s_over", "Over", false, undefined, true)).toMatchObject({
        accepted: false,
        reasonCode: "SPECTATORS_FULL",
      });

      // Players full
      for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) {
        room.players[`p_fill_${i}`] = createPlayer({ id: `p_fill_${i}`, nickname: `P${i}` });
      }
      expect(callbacks.onClientJoin("p_over", "Over", false)).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_FULL",
      });
    });

    it("returns ROOM_INACTIVE fallback when roomEngineLoader.get() is null", () => {
      const { callbacks, getRoom } = createHostHarness({ loadRoomEngine: false });
      const room = getRoom();
      if (!room) throw new Error("expected room");

      expect(callbacks.onClientJoin("p_fresh", "Fresh", false)).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_INACTIVE",
      });
      expect(room.players.p_fresh).toBeUndefined();

      room.players.p_existing = createPlayer({
        id: "p_existing",
        nickname: "Existing",
        connected: false,
      });
      expect(callbacks.onClientJoin("p_existing", "Existing", true)).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_INACTIVE",
      });

      room.spectators = {
        s_existing: { id: "s_existing", nickname: "Spec", connected: false, joinedAt: 1 },
      };
      expect(callbacks.onClientJoin("s_existing", "Spec", true)).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_INACTIVE",
      });
    });
  });

  describe("onClientClaimSeat", () => {
    it("creates an identical Player record to onClientJoin and removes the spectator entry", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");

      const joinRes = callbacks.onClientJoin("p_joined", "SharedName", false, {
        emoji: validEmoji,
        color: validColor,
      });
      expect(joinRes.accepted).toBe(true);

      room.spectators = {
        p_claimed: { id: "p_claimed", nickname: "OldSpec", connected: true, joinedAt: 1 },
      };
      const claimRes = callbacks.onClientClaimSeat("p_claimed", "ClaimedName", {
        emoji: validEmoji,
        color: validColor,
      });
      expect(claimRes).toMatchObject({
        accepted: true,
        role: "player",
        assignedNickname: "ClaimedName",
      });
      expect(room.spectators.p_claimed).toBeUndefined();

      const joinedPlayer = room.players.p_joined;
      const claimedPlayer = room.players.p_claimed;
      expect(joinedPlayer).toBeDefined();
      expect(claimedPlayer).toBeDefined();
      expect({
        ...claimedPlayer,
        id: joinedPlayer?.id,
        nickname: joinedPlayer?.nickname,
      }).toEqual(joinedPlayer);
      expect(ctx.playCue).toHaveBeenCalledWith("join");
      expect(ctx.broadcastHostRoom).toHaveBeenLastCalledWith({ immediateStorage: true });
      expect(ctx.syncHeaderChrome).toHaveBeenCalledTimes(1);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(2);
    });

    it("preserves ROOM_INACTIVE fallback when roomEngineLoader.get() returns null and enforces claim guards", () => {
      const unloaded = createHostHarness({ loadRoomEngine: false });
      const unloadedRoom = unloaded.getRoom();
      if (!unloadedRoom) throw new Error("expected room");
      unloadedRoom.spectators = {
        s_one: { id: "s_one", nickname: "Spec", connected: true, joinedAt: 1 },
      };
      expect(unloaded.callbacks.onClientClaimSeat("s_one", "Player")).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_INACTIVE",
      });
      expect(unloadedRoom.spectators.s_one).toBeDefined();
      expect(unloadedRoom.players.s_one).toBeUndefined();

      const { callbacks, getRoom } = createHostHarness({
        isBlocked: (id) => id === "s_blocked",
      });
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.spectators = {
        s_ok: { id: "s_ok", nickname: "SpecOk", connected: true, joinedAt: 1 },
        s_blocked: { id: "s_blocked", nickname: "Blocked", connected: true, joinedAt: 1 },
      };

      expect(callbacks.onClientClaimSeat("x")).toMatchObject({
        accepted: false,
        reasonCode: "INVALID_PLAYER_ID",
      });
      expect(callbacks.onClientClaimSeat("host_ABCDE")).toMatchObject({
        accepted: false,
        reasonCode: "RESERVED_PLAYER_ID",
      });
      expect(callbacks.onClientClaimSeat("p_not_spec")).toMatchObject({
        accepted: false,
        reasonCode: "CLAIM_SEAT_SPECTATORS_ONLY",
      });
      expect(callbacks.onClientClaimSeat("s_blocked")).toMatchObject({
        accepted: false,
        reasonCode: "PLAYER_BLOCKED",
      });

      for (const blockedPhase of ["countdown", "finalizing"] as const) {
        room.phase = blockedPhase;
        expect(callbacks.onClientClaimSeat("s_ok")).toMatchObject({
          accepted: false,
          reasonCode: "CLAIM_SEAT_REJECTED",
        });
      }

      // Mid-match phases succeed: input sets joinedMidRound=true, results/podium set joinedMidRound=false
      room.spectators.s_input = {
        id: "s_input",
        nickname: "SpecInput",
        connected: true,
        joinedAt: 2,
      };
      room.phase = "input";
      expect(callbacks.onClientClaimSeat("s_input")).toMatchObject({
        accepted: true,
        role: "player",
      });
      expect(room.players.s_input?.joinedMidRound).toBe(true);
      expect(room.spectators.s_input).toBeUndefined();

      room.spectators.s_results = {
        id: "s_results",
        nickname: "SpecResults",
        connected: true,
        joinedAt: 3,
      };
      room.phase = "results";
      expect(callbacks.onClientClaimSeat("s_results")).toMatchObject({
        accepted: true,
        role: "player",
      });
      expect(room.players.s_results?.joinedMidRound).toBe(false);
      expect(room.spectators.s_results).toBeUndefined();

      room.spectators.s_podium = {
        id: "s_podium",
        nickname: "SpecPodium",
        connected: true,
        joinedAt: 4,
      };
      room.phase = "podium";
      expect(callbacks.onClientClaimSeat("s_podium")).toMatchObject({
        accepted: true,
        role: "player",
      });
      expect(room.players.s_podium?.joinedMidRound).toBe(false);
      expect(room.spectators.s_podium).toBeUndefined();

      room.phase = "lobby";

      room.isLocked = true;
      expect(callbacks.onClientClaimSeat("s_ok")).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_LOCKED",
      });
      room.isLocked = false;

      for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) {
        room.players[`p_fill_${i}`] = createPlayer({ id: `p_fill_${i}`, nickname: `P${i}` });
      }
      expect(callbacks.onClientClaimSeat("s_ok")).toMatchObject({
        accepted: false,
        reasonCode: "ROOM_FULL",
      });
    });
  });

  describe("onClientUpdateAvatar, onClientUpdateNickname, and onClientSetReady", () => {
    it("updates avatar in lobby and rejects invalid values, bots, spectators, and non-lobby phases", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_alice = createPlayer({
        id: "p_alice",
        avatarEmoji: validEmoji,
        avatarColor: validColor,
      });
      room.players.p_bot = createPlayer({ id: "p_bot", isBot: true });
      room.spectators = {
        s_one: { id: "s_one", nickname: "Spec", connected: true, joinedAt: 1 },
      };

      callbacks.onClientUpdateAvatar("p_alice", altEmoji, altColor);
      expect(room.players.p_alice.avatarEmoji).toBe(altEmoji);
      expect(room.players.p_alice.avatarColor).toBe(altColor);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(1);

      // Unchanged, invalid, bot, spectator, host, and non-lobby (including podium) calls are ignored
      callbacks.onClientUpdateAvatar("p_alice", altEmoji, altColor);
      callbacks.onClientUpdateAvatar(
        "p_alice",
        "bad-emoji" as unknown as AvatarEmoji,
        "bad-color" as unknown as AvatarColor,
      );
      callbacks.onClientUpdateAvatar("p_bot", validEmoji, validColor);
      callbacks.onClientUpdateAvatar("s_one", validEmoji, validColor);
      callbacks.onClientUpdateAvatar("host_ABCDE", validEmoji, validColor);
      room.phase = "podium";
      callbacks.onClientUpdateAvatar("p_alice", validEmoji, validColor);
      room.phase = "input";
      callbacks.onClientUpdateAvatar("p_alice", validEmoji, validColor);

      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
    });

    it("updates nickname in lobby, disambiguates collisions, and ignores podium or unloaded roomEngine", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_alice = createPlayer({ id: "p_alice", nickname: "Alice" });
      room.players.p_bob = createPlayer({ id: "p_bob", nickname: "Bob" });

      callbacks.onClientUpdateNickname("p_alice", "  Bob  ");
      expect(room.players.p_alice.nickname).not.toBe("Bob");
      expect(room.players.p_alice.nickname).toContain("Bob");
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);

      // Too short is ignored
      callbacks.onClientUpdateNickname("p_alice", "A");
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);

      // Podium phase keeps nickname updates lobby-only
      room.phase = "podium";
      callbacks.onClientUpdateNickname("p_alice", "PodiumName");
      expect(room.players.p_alice.nickname).toContain("Bob");
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
      room.phase = "lobby";

      // Unloaded roomEngineLoader is safely ignored
      roomEngineLoader.reset();
      callbacks.onClientUpdateNickname("p_alice", "Charlie");
      expect(room.players.p_alice.nickname).toContain("Bob");
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
    });

    it("accepts onClientSetReady toggles in lobby and podium phases while rejecting gameplay phases and ineligible targets", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_alice = createPlayer({ id: "p_alice", connected: true, ready: false });
      room.players.p_offline = createPlayer({ id: "p_offline", connected: false, ready: false });
      room.players.p_bot = createPlayer({ id: "p_bot", isBot: true, connected: true, ready: true });
      room.spectators = {
        s_one: { id: "s_one", nickname: "Spec", connected: true, joinedAt: 1 },
      };

      callbacks.onClientSetReady("p_alice", true);
      expect(room.players.p_alice.ready).toBe(true);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(1);

      callbacks.onClientSetReady("p_alice", false);
      expect(room.players.p_alice.ready).toBe(false);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(2);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(2);

      // Disconnected player cannot toggle ready
      callbacks.onClientSetReady("p_offline", true);
      expect(room.players.p_offline.ready).toBe(false);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(2);

      // Podium phase accepts ready toggles for connected human guests
      room.phase = "podium";
      callbacks.onClientSetReady("p_alice", true);
      expect(room.players.p_alice.ready).toBe(true);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(3);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(3);

      // Duplicate value in podium is a no-op
      callbacks.onClientSetReady("p_alice", true);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(3);

      // Toggle back off in podium
      callbacks.onClientSetReady("p_alice", false);
      expect(room.players.p_alice.ready).toBe(false);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(4);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(4);

      // Guards still apply in podium (disconnected, bots, spectators, host/reserved IDs)
      callbacks.onClientSetReady("p_offline", true);
      callbacks.onClientSetReady("p_bot", false);
      callbacks.onClientSetReady("s_one", true);
      callbacks.onClientSetReady("host_ABCDE", false);
      expect(room.players.p_offline.ready).toBe(false);
      expect(room.players.p_bot.ready).toBe(true);
      expect(room.players.host_ABCDE?.ready).toBe(true);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(4);

      // Active gameplay phases must ignore ready toggles
      for (const gameplayPhase of ["countdown", "input", "finalizing", "results"] as const) {
        room.phase = gameplayPhase;
        callbacks.onClientSetReady("p_alice", true);
        expect(room.players.p_alice.ready).toBe(false);
      }
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(4);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(4);
    });
  });

  describe("onClientSubmit, onClientReaction, onClientLeave, and onPeerDisconnected", () => {
    it("forwards valid human submissions and reactions while ignoring bots, spectators, and reserved IDs", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_alice = createPlayer({ id: "p_alice" });
      room.players.p_bot = createPlayer({ id: "p_bot", isBot: true });
      room.spectators = {
        s_one: { id: "s_one", nickname: "Spec", connected: true, joinedAt: 1 },
      };

      callbacks.onClientSubmit("p_alice", 1, "Noa");
      callbacks.onClientSubmit("p_bot", 1, "BotGuess");
      callbacks.onClientSubmit("s_one", 1, "SpecGuess");
      callbacks.onClientSubmit("host_ABCDE", 1, "HostGuess");
      expect(ctx.recordHostSubmission).toHaveBeenCalledTimes(1);
      expect(ctx.recordHostSubmission).toHaveBeenCalledWith("p_alice", 1, "Noa");

      callbacks.onClientReaction("p_alice", validReaction);
      callbacks.onClientReaction("host_ABCDE", validReaction);
      expect(ctx.dispatchHostReactionBurst).toHaveBeenCalledTimes(1);
      expect(ctx.dispatchHostReactionBurst).toHaveBeenCalledWith("p_alice", validReaction);
    });

    it("handles onClientLeave and onPeerDisconnected for both players and spectators", () => {
      const { callbacks, ctx, getRoom } = createHostHarness();
      const room = getRoom();
      if (!room) throw new Error("expected room");
      room.players.p_leave = createPlayer({ id: "p_leave" });
      room.players.p_drop = createPlayer({ id: "p_drop", connected: true, ready: true });
      room.submittedPlayerIds = ["p_leave", "p_drop"];
      room.spectators = {
        s_leave: { id: "s_leave", nickname: "SpecLeave", connected: true, joinedAt: 1 },
        s_drop: { id: "s_drop", nickname: "SpecDrop", connected: true, joinedAt: 1 },
      };

      callbacks.onClientLeave("s_leave");
      expect(room.spectators.s_leave).toBeUndefined();
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(1);
      expect(ctx.syncHeaderChrome).toHaveBeenCalledTimes(1);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(1);

      callbacks.onClientLeave("p_leave");
      expect(room.players.p_leave).toBeUndefined();
      expect(room.submittedPlayerIds).toEqual(["p_drop"]);
      expect(ctx.syncHostAfterPlayerDeparture).toHaveBeenCalledTimes(1);

      callbacks.onPeerDisconnected("s_drop");
      expect(room.spectators.s_drop?.connected).toBe(false);
      expect(ctx.broadcastHostRoom).toHaveBeenCalledTimes(2);
      expect(ctx.syncHeaderChrome).toHaveBeenCalledTimes(2);
      expect(ctx.patchActiveRoomView).toHaveBeenCalledTimes(2);

      callbacks.onPeerDisconnected("p_drop");
      expect(room.players.p_drop?.connected).toBe(false);
      expect(room.players.p_drop?.ready).toBe(false);
      expect(ctx.syncHostAfterPlayerDeparture).toHaveBeenCalledTimes(2);
    });
  });
});
