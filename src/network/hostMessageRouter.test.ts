import { describe, expect, it, vi } from "vitest";
import type { HostToClientMessage, RoomState } from "@/types";
import { DEFAULT_GAME_SETTINGS } from "@/types";
import {
  createHostMessageRouter,
  type HostMessageRouterCallbacks,
  type HostMessageTransportContext,
} from "./hostMessageRouter";
import { INVALID_REJOIN_REASON } from "./protocol";

function makeRoom(phase: RoomState["phase"] = "lobby"): RoomState {
  return {
    phase,
    players: {},
    spectators: {},
    settings: { ...DEFAULT_GAME_SETTINGS },
  } as RoomState;
}

function createMockContext(initialBoundId?: string) {
  let boundPlayerId = initialBoundId;
  const replies: HostToClientMessage[] = [];
  let hijacking = false;
  const afterJoinAccepted = vi.fn();
  const afterLeave = vi.fn();
  const onJoinRejected = vi.fn();

  const ctx: HostMessageTransportContext = {
    sendReply: (reply) => replies.push(reply),
    getBoundPlayerId: () => boundPlayerId,
    isHijackingPlayer: () => hijacking,
    bindPlayer: (id) => {
      boundPlayerId = id;
    },
    afterJoinAccepted,
    unbindLeavingPlayer: (id) => {
      if (boundPlayerId === id) boundPlayerId = undefined;
    },
    afterLeave,
    onJoinRejected,
  };

  return {
    ctx,
    replies,
    getBoundPlayerId: () => boundPlayerId,
    setHijacking: (value: boolean) => {
      hijacking = value;
    },
    afterJoinAccepted,
    afterLeave,
    onJoinRejected,
  };
}

describe("hostMessageRouter (isolated)", () => {
  it("accepts JOIN, mints a reconnectToken, and rejects hijacking or reserved IDs", () => {
    const onClientJoin = vi.fn().mockReturnValue({ accepted: true, role: "player" as const });
    const callbacks: HostMessageRouterCallbacks = {
      onClientJoin,
      onClientSubmit: vi.fn(),
      onClientLeave: vi.fn(),
    };

    const router = createHostMessageRouter({
      callbacks,
      getLatestRoom: () => makeRoom("lobby"),
      getActiveBoundPlayerIds: () => [],
    });

    // Reserved local ID rejected
    const reserved = createMockContext();
    router.handleMessage({ type: "JOIN", playerId: "bot_1", nickname: "Bot" }, reserved.ctx);
    expect(reserved.replies[0]).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "RESERVED_PLAYER_ID",
    });
    expect(reserved.onJoinRejected).toHaveBeenCalledTimes(1);

    // Valid JOIN accepted and mints token
    const valid = createMockContext();
    router.handleMessage({ type: "JOIN", playerId: "p1", nickname: "Alice" }, valid.ctx);
    expect(valid.getBoundPlayerId()).toBe("p1");
    expect(valid.afterJoinAccepted).toHaveBeenCalledTimes(1);
    const ack = valid.replies[0];
    expect(ack).toMatchObject({ type: "JOIN_ACK", playerId: "p1", accepted: true, role: "player" });
    const token = ack?.type === "JOIN_ACK" ? ack.reconnectToken : undefined;
    expect(typeof token).toBe("string");
    expect(router.getReconnectTokensSnapshot().p1).toBe(token);

    // Hijack rejected without invoking onClientJoin again
    const hijacker = createMockContext();
    hijacker.setHijacking(true);
    router.handleMessage({ type: "JOIN", playerId: "p1", nickname: "Mallory" }, hijacker.ctx);
    expect(hijacker.replies[0]).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "DUPLICATE_PLAYER_ID",
    });
    expect(onClientJoin).toHaveBeenCalledTimes(1);
  });

  it("validates REJOIN tokens and rejects missing or mismatched tokens with INVALID_REJOIN_REASON", () => {
    const callbacks: HostMessageRouterCallbacks = {
      onClientJoin: vi.fn().mockReturnValue({ accepted: true, role: "player" as const }),
      onClientSubmit: vi.fn(),
      onClientLeave: vi.fn(),
    };
    const router = createHostMessageRouter({
      callbacks,
      getLatestRoom: () => makeRoom("input"),
      getActiveBoundPlayerIds: () => [],
    });

    const joinConn = createMockContext();
    router.handleMessage({ type: "JOIN", playerId: "p1", nickname: "Alice" }, joinConn.ctx);
    const token =
      joinConn.replies[0]?.type === "JOIN_ACK" ? joinConn.replies[0].reconnectToken : undefined;
    expect(token).toBeTruthy();

    // Wrong token rejected
    const badRejoin = createMockContext();
    router.handleMessage(
      { type: "REJOIN", playerId: "p1", reconnectToken: "0000000000000000" },
      badRejoin.ctx,
    );
    expect(badRejoin.replies[0]).toMatchObject({
      type: "JOIN_ACK",
      accepted: false,
      reasonCode: "INVALID_REJOIN",
      reason: INVALID_REJOIN_REASON,
    });

    // Matching token accepted
    const goodRejoin = createMockContext();
    router.handleMessage({ type: "REJOIN", playerId: "p1", reconnectToken: token }, goodRejoin.ctx);
    expect(goodRejoin.replies[0]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p1",
      accepted: true,
      reconnectToken: token,
    });
  });

  it("enforces bound-player auth, CLAIM_SEAT promotion, throttles, and LEAVE cleanup", () => {
    const onClientUpdateAvatar = vi.fn();
    const onClientUpdateNickname = vi.fn();
    const onClientReaction = vi.fn();
    const onClientLeave = vi.fn();
    const onClientClaimSeat = vi.fn().mockReturnValue({ accepted: true, role: "player" as const });

    let phase: RoomState["phase"] = "lobby";
    const router = createHostMessageRouter({
      callbacks: {
        onClientJoin: vi.fn().mockReturnValue({ accepted: true, role: "spectator" as const }),
        onClientClaimSeat,
        onClientUpdateAvatar,
        onClientUpdateNickname,
        onClientReaction,
        onClientSubmit: vi.fn(),
        onClientLeave,
      },
      avatarUpdateThrottleMs: 1_000,
      nicknameUpdateThrottleMs: 1_000,
      reactionMinIntervalMs: 1_000,
      getLatestRoom: () => makeRoom(phase),
      getActiveBoundPlayerIds: () => ["p_spec"],
    });

    // Unbound message returns UNAUTHORIZED
    const unbound = createMockContext();
    router.handleMessage(
      { type: "SUBMIT_GUESS", playerId: "p_spec", round: 1, guess: "אבא" },
      unbound.ctx,
    );
    expect(unbound.replies[0]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });

    // Join as spectator
    const conn = createMockContext();
    router.handleMessage(
      { type: "JOIN", playerId: "p_spec", nickname: "Spec", asSpectator: true },
      conn.ctx,
    );
    const token = conn.replies[0]?.type === "JOIN_ACK" ? conn.replies[0].reconnectToken : undefined;

    // Claim seat promotes spectator and preserves reconnectToken
    router.handleMessage(
      { type: "CLAIM_SEAT", playerId: "p_spec", nickname: "PlayerNow" },
      conn.ctx,
    );
    expect(onClientClaimSeat).toHaveBeenCalledTimes(1);
    expect(conn.replies[1]).toMatchObject({
      type: "JOIN_ACK",
      playerId: "p_spec",
      accepted: true,
      role: "player",
      reconnectToken: token,
    });

    // Throttles allow first update and drop rapid second update
    router.handleMessage(
      { type: "UPDATE_AVATAR", playerId: "p_spec", avatarEmoji: "🦊", avatarColor: "sky" },
      conn.ctx,
    );
    router.handleMessage(
      { type: "UPDATE_AVATAR", playerId: "p_spec", avatarEmoji: "🐼", avatarColor: "pink" },
      conn.ctx,
    );
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(1);

    router.handleMessage(
      { type: "UPDATE_NICKNAME", playerId: "p_spec", nickname: "First" },
      conn.ctx,
    );
    router.handleMessage(
      { type: "UPDATE_NICKNAME", playerId: "p_spec", nickname: "Second" },
      conn.ctx,
    );
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);

    phase = "results";
    router.handleMessage({ type: "SEND_REACTION", playerId: "p_spec", emoji: "🔥" }, conn.ctx);
    router.handleMessage({ type: "SEND_REACTION", playerId: "p_spec", emoji: "😂" }, conn.ctx);
    expect(onClientReaction).toHaveBeenCalledTimes(1);

    // LEAVE unbinds and invokes callbacks + afterLeave
    router.handleMessage({ type: "LEAVE", playerId: "p_spec" }, conn.ctx);
    expect(onClientLeave).toHaveBeenCalledWith("p_spec");
    expect(conn.getBoundPlayerId()).toBeUndefined();
    expect(conn.afterLeave).toHaveBeenCalledTimes(1);
    expect(router.getReconnectTokensSnapshot().p_spec).toBeUndefined();
  });

  it("rejects UPDATE_NICKNAME with NICKNAME_LOCKED_BY_HOST when player nickname is locked by host", () => {
    const onClientUpdateNickname = vi.fn();
    const room = makeRoom("lobby");
    room.players = {
      p_locked: {
        id: "p_locked",
        nickname: "SafeFox",
        score: 0,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        nicknameLockedByHost: true,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
      p_unlocked: {
        id: "p_unlocked",
        nickname: "OpenOwl",
        score: 0,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
    };

    const router = createHostMessageRouter({
      callbacks: {
        onClientJoin: vi.fn().mockReturnValue({ accepted: true, role: "player" as const }),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onClientUpdateNickname,
      },
      getLatestRoom: () => room,
      getActiveBoundPlayerIds: () => ["p_locked", "p_unlocked"],
      nicknameUpdateThrottleMs: 0,
    });

    const lockedConn = createMockContext("p_locked");
    router.handleMessage(
      { type: "UPDATE_NICKNAME", playerId: "p_locked", nickname: "BypassName" },
      lockedConn.ctx,
    );
    expect(lockedConn.replies[0]).toMatchObject({
      type: "ERROR",
      code: "NICKNAME_LOCKED_BY_HOST",
    });
    expect(onClientUpdateNickname).not.toHaveBeenCalled();

    const unlockedConn = createMockContext("p_unlocked");
    router.handleMessage(
      { type: "UPDATE_NICKNAME", playerId: "p_unlocked", nickname: "NewName" },
      unlockedConn.ctx,
    );
    expect(unlockedConn.replies).toHaveLength(0);
    expect(onClientUpdateNickname).toHaveBeenCalledWith("p_unlocked", "NewName");
  });
});
