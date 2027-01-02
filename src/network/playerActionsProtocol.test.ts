import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeRoomForPeer } from "@/engine/room";
import {
  loadPlayerAvatar,
  loadPlayerProfile,
  savePlayerAvatar,
  savePlayerProfile,
} from "@/network/storage/profile";
import {
  getFallbackAvatar,
  type HostToClientMessage,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  REACTION_EMOJIS,
  type ReactionBurst,
  type RoomState,
  resolvePlayerAvatar,
} from "@/types";
import { isValidClientMessage, isValidHostMessage } from "@/typesWire";
import relayHandler, { resetMemoryStoreForTests } from "../../server/room";
import {
  flushMicrotasks,
  MockBroadcastChannelHub,
  MockDataConnection,
  MockPeer,
  MockPeerNetwork,
  makeTestRoom,
} from "../../tests/helpers/peerTestHarness";
import { createClientTransport } from "./clientTransport";
import { createHostTransport, type HostTransportCallbacks } from "./hostTransport";
import {
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  peerIdForRoom,
  SOLO_NICKNAME_STORAGE_KEY,
} from "./protocol";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Avatar allowlist validation, storage, fallback & UPDATE_AVATAR throttling", () => {
  it("strictly validates curated emojis and colors on JOIN, REJOIN, and UPDATE_AVATAR", () => {
    expect(isValidAvatarEmoji("🦁")).toBe(true);
    expect(isValidAvatarEmoji("🚀")).toBe(true);
    expect(isValidAvatarEmoji("💩")).toBe(false);
    expect(isValidAvatarEmoji("evil")).toBe(false);

    expect(isValidAvatarColor("amber")).toBe(true);
    expect(isValidAvatarColor("teal")).toBe(true);
    expect(isValidAvatarColor("red")).toBe(false);
    expect(isValidAvatarColor("#ff0000")).toBe(false);

    // Valid JOIN / REJOIN / UPDATE_AVATAR
    expect(
      isValidClientMessage({
        type: "JOIN",
        playerId: "p_1",
        nickname: "יעל",
        avatarEmoji: "🦁",
        avatarColor: "amber",
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "REJOIN",
        playerId: "p_1",
        avatarEmoji: "🦊",
        avatarColor: "violet",
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "UPDATE_AVATAR",
        playerId: "p_1",
        avatarEmoji: "🚀",
        avatarColor: "sky",
      }),
    ).toBe(true);

    // Rejected arbitrary emojis/colors or missing fields
    expect(
      isValidClientMessage({
        type: "JOIN",
        playerId: "p_1",
        nickname: "יעל",
        avatarEmoji: "💩",
        avatarColor: "amber",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "JOIN",
        playerId: "p_1",
        nickname: "יעל",
        avatarEmoji: "🦁",
        avatarColor: "neon",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_AVATAR",
        playerId: "p_1",
        avatarEmoji: "🦁",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_AVATAR",
        playerId: "p_1",
        avatarEmoji: "<script>",
        avatarColor: "amber",
      }),
    ).toBe(false);
  });

  it("persists valid avatar preferences in localStorage and ignores corrupted data", () => {
    localStorage.removeItem(PLAYER_AVATAR_STORAGE_KEY);
    expect(loadPlayerAvatar()).toBeNull();

    savePlayerAvatar({ emoji: "🦄", color: "pink" });
    expect(loadPlayerAvatar()).toEqual({ emoji: "🦄", color: "pink" });

    localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, JSON.stringify({ emoji: "💩", color: "pink" }));
    expect(loadPlayerAvatar()).toBeNull();

    localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, "{bad-json");
    expect(loadPlayerAvatar()).toBeNull();
  });

  it("persists unified player profile with trimming, 18-char cap, and legacy key migration", () => {
    localStorage.removeItem(PLAYER_PROFILE_STORAGE_KEY);
    localStorage.removeItem(SOLO_NICKNAME_STORAGE_KEY);
    localStorage.removeItem(PLAYER_AVATAR_STORAGE_KEY);

    expect(loadPlayerProfile()).toEqual({ nickname: null, avatar: null });

    // Legacy fallback when unified key is absent
    localStorage.setItem(SOLO_NICKNAME_STORAGE_KEY, "  נועה  ");
    localStorage.setItem(
      PLAYER_AVATAR_STORAGE_KEY,
      JSON.stringify({ emoji: "🐸", color: "emerald" }),
    );
    expect(loadPlayerProfile()).toEqual({
      nickname: "נועה",
      avatar: { emoji: "🐸", color: "emerald" },
    });
    expect(loadPlayerAvatar()).toEqual({ emoji: "🐸", color: "emerald" });

    // Partial save migrates legacy fields into unified profile without data loss
    savePlayerProfile({ nickname: "   אביגיל12345678901234567890   " });
    expect(loadPlayerProfile()).toEqual({
      nickname: "אביגיל123456789012",
      avatar: { emoji: "🐸", color: "emerald" },
    });
    expect(localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).not.toBeNull();

    // savePlayerProfile and savePlayerAvatar keep unified profile and legacy key synchronized
    savePlayerProfile({ nickname: "רוני" });
    expect(loadPlayerProfile().nickname).toBe("רוני");
    expect(localStorage.getItem(SOLO_NICKNAME_STORAGE_KEY)).toBe("רוני");

    savePlayerAvatar({ emoji: "🦊", color: "amber" });
    expect(loadPlayerProfile()).toEqual({
      nickname: "רוני",
      avatar: { emoji: "🦊", color: "amber" },
    });

    // Clearing nickname removes SOLO_NICKNAME_STORAGE_KEY but keeps avatar intact
    savePlayerProfile({ nickname: "   " });
    expect(loadPlayerProfile()).toEqual({
      nickname: null,
      avatar: { emoji: "🦊", color: "amber" },
    });
    expect(localStorage.getItem(SOLO_NICKNAME_STORAGE_KEY)).toBeNull();

    // Corrupted unified JSON falls back to legacy keys safely
    localStorage.setItem(PLAYER_PROFILE_STORAGE_KEY, "{broken-json");
    localStorage.setItem(SOLO_NICKNAME_STORAGE_KEY, "דנה");
    expect(loadPlayerProfile()).toEqual({
      nickname: "דנה",
      avatar: { emoji: "🦊", color: "amber" },
    });

    // Private-browsing SecurityError / QuotaExceededError fail silently
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    expect(() => savePlayerProfile({ nickname: "איתן" })).not.toThrow();
    setItemSpy.mockRestore();

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("SecurityError");
    });
    expect(() => loadPlayerProfile()).not.toThrow();
    expect(loadPlayerProfile()).toEqual({ nickname: null, avatar: null });
    getItemSpy.mockRestore();

    localStorage.removeItem(PLAYER_PROFILE_STORAGE_KEY);
    localStorage.removeItem(SOLO_NICKNAME_STORAGE_KEY);
    localStorage.removeItem(PLAYER_AVATAR_STORAGE_KEY);
  });

  it("resolves deterministic fallback avatars for players without avatar fields and preserves botEmoji", () => {
    const fallbackA = getFallbackAvatar("p_legacy_42");
    const fallbackB = getFallbackAvatar("p_legacy_42");
    expect(fallbackA).toEqual(fallbackB);
    expect(isValidAvatarEmoji(fallbackA.emoji)).toBe(true);
    expect(isValidAvatarColor(fallbackA.color)).toBe(true);

    expect(
      resolvePlayerAvatar({
        id: "p_human",
        isBot: false,
        avatarEmoji: "🦉",
        avatarColor: "indigo",
      }),
    ).toEqual({ emoji: "🦉", color: "indigo" });

    expect(
      resolvePlayerAvatar({
        id: "bot_1",
        isBot: true,
        botEmoji: "🤖",
        avatarColor: "orange",
      }),
    ).toEqual({ emoji: "🤖", color: "orange" });
  });

  it("forwards avatar on JOIN, enforces lobby-only + auth + throttling on UPDATE_AVATAR", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>((_id, nick) => ({
      accepted: true,
      assignedNickname: nick,
    }));
    const onClientUpdateAvatar = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientUpdateAvatar,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        avatarUpdateThrottleMs: 250,
      },
    );

    host.start("AVT01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("AVT01"))!;

    // Unbound connection sending UPDATE_AVATAR -> UNAUTHORIZED
    const connUnbound = new MockDataConnection("peer-unbound");
    hostPeer.emit("connection", connUnbound);
    connUnbound.simulateOpen();
    connUnbound.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_alice",
      avatarEmoji: "🐼",
      avatarColor: "emerald",
    });
    expect(connUnbound.sent[0]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
    expect(onClientUpdateAvatar).not.toHaveBeenCalled();

    // Alice joins with curated avatar
    const connAlice = new MockDataConnection("peer-alice");
    hostPeer.emit("connection", connAlice);
    connAlice.simulateOpen();
    connAlice.simulateData({
      type: "JOIN",
      playerId: "p_alice",
      nickname: "אליס",
      avatarEmoji: "🦁",
      avatarColor: "amber",
    });
    expect(onClientJoin).toHaveBeenCalledWith("p_alice", "אליס", false, {
      emoji: "🦁",
      color: "amber",
    });

    // Spoofing another playerId on UPDATE_AVATAR -> FORBIDDEN
    connAlice.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_bob",
      avatarEmoji: "🐼",
      avatarColor: "emerald",
    });
    expect(connAlice.sent.at(-1)).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });
    expect(onClientUpdateAvatar).not.toHaveBeenCalled();

    // Valid UPDATE_AVATAR in lobby succeeds
    connAlice.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_alice",
      avatarEmoji: "🐼",
      avatarColor: "emerald",
    });
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(1);
    expect(onClientUpdateAvatar).toHaveBeenLastCalledWith("p_alice", "🐼", "emerald");

    // Rapid second UPDATE_AVATAR within 250ms throttle window is silently ignored
    connAlice.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_alice",
      avatarEmoji: "🚀",
      avatarColor: "sky",
    });
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(1);

    // After throttle window passes, UPDATE_AVATAR succeeds again
    vi.advanceTimersByTime(300);
    connAlice.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_alice",
      avatarEmoji: "🚀",
      avatarColor: "sky",
    });
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(2);

    // Outside lobby phase -> returns AVATAR_LOBBY_ONLY error
    host.broadcast(makeTestRoom({ code: "AVT01", phase: "input" }), sanitizeRoomForPeer);
    vi.advanceTimersByTime(300);
    connAlice.simulateData({
      type: "UPDATE_AVATAR",
      playerId: "p_alice",
      avatarEmoji: "🦊",
      avatarColor: "orange",
    });
    expect(connAlice.sent.at(-1)).toMatchObject({ type: "ERROR", code: "AVATAR_LOBBY_ONLY" });
    expect(onClientUpdateAvatar).toHaveBeenCalledTimes(2);

    host.dispose();
  });
});

describe("Ephemeral Emoji Reactions Protocol, Rate Limiting & Phase Gating", () => {
  it("validates SEND_REACTION and REACTION_BURST against the fixed emoji allowlist", () => {
    for (const emoji of REACTION_EMOJIS) {
      expect(isValidReactionEmoji(emoji)).toBe(true);
      expect(
        isValidClientMessage({
          type: "SEND_REACTION",
          playerId: "p_valid_1",
          emoji,
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "REACTION_BURST",
          playerId: "host_ABC12",
          nickname: "מארח",
          avatarEmoji: "🦁",
          avatarColor: "amber",
          emoji,
          sentAt: 1_700_000_000_000,
        }),
      ).toBe(true);
    }

    // Reject unknown/arbitrary emojis and malformed payloads
    expect(isValidReactionEmoji("🚀")).toBe(false);
    expect(isValidReactionEmoji("hello")).toBe(false);
    expect(
      isValidClientMessage({
        type: "SEND_REACTION",
        playerId: "p_valid_1",
        emoji: "❤️",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "SEND_REACTION",
        playerId: "host_spoof",
        emoji: "🔥",
      }),
    ).toBe(false);
    expect(
      isValidHostMessage({
        type: "REACTION_BURST",
        playerId: "p_valid_1",
        nickname: "יעל",
        avatarEmoji: "🦊",
        avatarColor: "orange",
        emoji: "❤️",
        sentAt: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(
      isValidHostMessage({
        type: "REACTION_BURST",
        playerId: "p_valid_1",
        nickname: "יעל",
        avatarEmoji: "NOT_VALID",
        avatarColor: "orange",
        emoji: "🔥",
        sentAt: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(
      isValidHostMessage({
        type: "REACTION_BURST",
        playerId: "p_valid_1",
        nickname: "יעל",
        avatarEmoji: "🦊",
        avatarColor: "orange",
        emoji: "🔥",
        sentAt: -5,
      }),
    ).toBe(false);
  });

  it("enforces phase gating, auth/spoof rejection, and per-player rate limiting (700ms & 6/10s) silently", () => {
    vi.useFakeTimers();
    try {
      const net = new MockPeerNetwork();
      const hostPeer = new MockPeer("namesis-room-RCT01", net);
      const onClientReaction = vi.fn();
      const makePhaseRoom = (phase: RoomState["phase"]): RoomState =>
        makeTestRoom({ code: "RCT01", phase });
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(makePhaseRoom("results"), null),
          }),
          onClientSubmit: vi.fn(),
          onClientReaction,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => hostPeer,
          relayFetch: null,
        },
      );
      host.start("RCT01");
      hostPeer.emit("open", "namesis-room-RCT01");

      // 1. Unauthenticated peer reaction is silently ignored (no ERROR emitted)
      const unauthConn = new MockDataConnection("peer-unauth");
      hostPeer.emit("connection", unauthConn);
      unauthConn.simulateOpen();
      unauthConn.simulateData({ type: "SEND_REACTION", playerId: "p_unauth", emoji: "🔥" });
      expect(onClientReaction).not.toHaveBeenCalled();
      expect(unauthConn.sent).toHaveLength(0);
      unauthConn.close();

      // 2. Authenticated guest joins while room is in "input" phase
      const guestConn = new MockDataConnection("peer-guest-1");
      hostPeer.emit("connection", guestConn);
      guestConn.simulateOpen();
      guestConn.simulateData({ type: "JOIN", playerId: "p_guest_1", nickname: "יעל" });
      const inputRoom = makePhaseRoom("input");
      host.broadcast(inputRoom, (r) => sanitizeRoomForPeer(r, null));
      const sentCountBefore = guestConn.sent.length;

      // Reaction during "input" phase is silently dropped
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🔥" });
      expect(onClientReaction).not.toHaveBeenCalled();
      expect(guestConn.sent.length).toBe(sentCountBefore);
      expect(guestConn.open).toBe(true);

      // 3. Transition to "results" phase -> spoofing another playerId is silently dropped
      const resultsRoom = makePhaseRoom("results");
      host.broadcast(resultsRoom, (r) => sanitizeRoomForPeer(r, null));
      const sentCountAfterResults = guestConn.sent.length;

      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_other", emoji: "🔥" });
      expect(onClientReaction).not.toHaveBeenCalled();
      expect(guestConn.sent.length).toBe(sentCountAfterResults);

      // 4. Valid reaction succeeds, rapid tap within 700ms is dropped silently
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🔥" });
      expect(onClientReaction).toHaveBeenCalledTimes(1);
      expect(onClientReaction).toHaveBeenLastCalledWith("p_guest_1", "🔥");

      vi.advanceTimersByTime(300);
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "😂" });
      expect(onClientReaction).toHaveBeenCalledTimes(1);
      expect(guestConn.sent.length).toBe(sentCountAfterResults);
      expect(guestConn.open).toBe(true);

      // 5. Send 5 more reactions spaced 800ms apart (total 6 in 10s window) -> all accepted
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(800);
        guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "👏" });
      }
      expect(onClientReaction).toHaveBeenCalledTimes(6);

      // 7th reaction within 10s window (even after 800ms) is dropped silently
      vi.advanceTimersByTime(800);
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "💎" });
      expect(onClientReaction).toHaveBeenCalledTimes(6);
      expect(guestConn.sent.length).toBe(sentCountAfterResults);
      expect(guestConn.open).toBe(true);

      // After 10s window expires from first reaction, next reaction succeeds on podium phase too
      const podiumRoom = makePhaseRoom("podium");
      host.broadcast(podiumRoom, (r) => sanitizeRoomForPeer(r, null));
      vi.advanceTimersByTime(6_000);
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🤯" });
      expect(onClientReaction).toHaveBeenCalledTimes(7);
      expect(onClientReaction).toHaveBeenLastCalledWith("p_guest_1", "🤯");

      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts and rate-limits SEND_REACTION during lobby phase while still dropping countdown and input reactions", () => {
    vi.useFakeTimers();
    try {
      const net = new MockPeerNetwork();
      const hostPeer = new MockPeer("namesis-room-LBY01", net);
      const onClientReaction = vi.fn();

      const makePhaseRoom = (phase: RoomState["phase"]): RoomState =>
        makeTestRoom({
          code: "LBY01",
          phase,
          players: {
            p_guest_1: {
              id: "p_guest_1",
              nickname: "יעל",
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
          },
        });

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: makePhaseRoom("lobby"),
          }),
          onClientSubmit: vi.fn(),
          onClientReaction,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => hostPeer,
          relayFetch: null,
        },
      );
      host.start("LBY01");
      hostPeer.emit("open", "namesis-room-LBY01");

      const guestConn = new MockDataConnection("peer-lobby-guest");
      hostPeer.emit("connection", guestConn);
      guestConn.simulateOpen();
      guestConn.simulateData({ type: "JOIN", playerId: "p_guest_1", nickname: "יעל" });
      host.broadcast(makePhaseRoom("lobby"), (r) => sanitizeRoomForPeer(r, null));
      const sentAfterJoin = guestConn.sent.length;

      // Accepted in lobby phase
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🔥" });
      expect(onClientReaction).toHaveBeenCalledTimes(1);
      expect(onClientReaction).toHaveBeenLastCalledWith("p_guest_1", "🔥");

      // Rapid tap within 700ms min interval is dropped silently
      vi.advanceTimersByTime(300);
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "😂" });
      expect(onClientReaction).toHaveBeenCalledTimes(1);
      expect(guestConn.sent.length).toBe(sentAfterJoin);

      // 5 more reactions spaced 800ms apart (total 6 in 10s window) succeed
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(800);
        guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "👏" });
      }
      expect(onClientReaction).toHaveBeenCalledTimes(6);

      // 7th reaction within 10s window is dropped silently
      vi.advanceTimersByTime(800);
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "💎" });
      expect(onClientReaction).toHaveBeenCalledTimes(6);

      // Advance past 10s window, then verify countdown and input phases still drop silently
      vi.advanceTimersByTime(10_500);
      host.broadcast(makePhaseRoom("countdown"), (r) => sanitizeRoomForPeer(r, null));
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🔥" });
      expect(onClientReaction).toHaveBeenCalledTimes(6);

      host.broadcast(makePhaseRoom("input"), (r) => sanitizeRoomForPeer(r, null));
      guestConn.simulateData({ type: "SEND_REACTION", playerId: "p_guest_1", emoji: "🤯" });
      expect(onClientReaction).toHaveBeenCalledTimes(6);

      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("relays REACTION_BURST across PeerJS, BroadcastChannel, and Netlify relay outbox with zero RoomState version increments or snapshot writes", async () => {
    resetMemoryStoreForTests();
    const net = new MockPeerNetwork();
    const channelBus = new MockBroadcastChannelHub();
    const hostPeer = new MockPeer("namesis-room-RLY01", net);
    const room: RoomState = makeTestRoom({ code: "RLY01", phase: "results" });
    const initialVersion = room.version;

    let hostBroadcastActionCount = 0;
    const relayFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "host_broadcast") {
        hostBroadcastActionCount += 1;
      }
      const req = new Request("https://namesis.test/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: String(init?.body ?? "{}"),
      });
      return relayHandler(req, {} as never);
    });

    const receivedBurstsPeer: ReactionBurst[] = [];
    const receivedBurstsLocal: ReactionBurst[] = [];
    const receivedBurstsRelay: ReactionBurst[] = [];

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_pid, nickname) => ({
          accepted: true,
          assignedNickname: nickname,
          room: sanitizeRoomForPeer(room, null),
        }),
        onClientSubmit: vi.fn(),
        onClientReaction: (playerId, emoji) => {
          host.broadcastReaction?.({
            playerId,
            nickname: "יעל",
            avatarEmoji: "🦊",
            avatarColor: "orange",
            emoji,
            sentAt: Date.now(),
          });
        },
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: () => hostPeer,
        eagerPeerFallback: true,
        broadcastChannelFactory: (name) => channelBus.create(name),
        relayFetch,
        relayPollIntervalMs: 25,
      },
    );

    host.start("RLY01");
    hostPeer.emit("open", "namesis-room-RLY01");
    // Allow relay host_open to settle
    await vi.advanceTimersByTimeAsync(40);

    // 1. PeerJS guest
    const peerGuestConn = new MockDataConnection("peer-guest-rly");
    hostPeer.emit("connection", peerGuestConn);
    peerGuestConn.simulateOpen();
    peerGuestConn.simulateData({ type: "JOIN", playerId: "p_peer_1", nickname: "פיר" });

    // 2. BroadcastChannel guest
    const localClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onReactionBurst: (burst) => receivedBurstsLocal.push(burst),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => new MockPeer("unused-local", net),
        broadcastChannelFactory: (name) => channelBus.create(name),
        relayFetch: null,
      },
    );
    localClient.connect("RLY01", "p_local_1", "לוקאל");

    // 3. Relay guest
    const relayClient = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onReactionBurst: (burst) => receivedBurstsRelay.push(burst),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: () => new MockPeer("unused-relay", net),
        relayFetch,
        relayPollIntervalMs: 25,
        localProbeTimeoutMs: 10,
      },
    );
    relayClient.connect("RLY01", "p_relay_1", "ריליי");

    // Allow relay JOIN handshake to settle through host_poll + client_poll
    await vi.advanceTimersByTimeAsync(200);
    // Trigger one host broadcast so host knows phase is "results" and baseline snapshot count is recorded
    host.broadcast(room, (r) => sanitizeRoomForPeer(r, null));
    await vi.advanceTimersByTimeAsync(60);

    const broadcastCountBeforeReaction = hostBroadcastActionCount;

    // Local guest sends a reaction -> host relays via broadcastReaction
    expect(localClient.sendReaction?.("🔥")).toBe(true);
    await vi.advanceTimersByTimeAsync(150);

    // Verify PeerJS guest received REACTION_BURST
    for (const msg of peerGuestConn.sent) {
      if ((msg as HostToClientMessage).type === "REACTION_BURST") {
        receivedBurstsPeer.push(msg as unknown as ReactionBurst);
      }
    }
    expect(receivedBurstsPeer).toHaveLength(1);
    expect(receivedBurstsPeer[0]).toMatchObject({
      playerId: "p_local_1",
      emoji: "🔥",
      avatarEmoji: "🦊",
      avatarColor: "orange",
    });

    // Verify BroadcastChannel guest received REACTION_BURST
    expect(receivedBurstsLocal).toHaveLength(1);
    expect(receivedBurstsLocal[0]?.emoji).toBe("🔥");

    // Verify Relay guest received REACTION_BURST via outbox
    expect(relayClient.status).toBe("ready");
    expect(receivedBurstsRelay.length).toBeGreaterThanOrEqual(1);
    expect(receivedBurstsRelay[0]).toMatchObject({
      playerId: "p_local_1",
      emoji: "🔥",
    });

    // Verify zero RoomState version increments and zero host_broadcast snapshot writes
    expect(room.version).toBe(initialVersion);
    expect(hostBroadcastActionCount).toBe(broadcastCountBeforeReaction);

    relayClient.dispose();
    localClient.dispose();
    host.dispose();
  });

  it("broadcasts 5 reactions across 40 relay peers in <= 5 host_broadcast_reaction POSTs with zero host_send reaction fan-out and no KICKED delay", async () => {
    vi.useFakeTimers();
    try {
      resetMemoryStoreForTests();
      const code = "FAN40";
      const room: RoomState = makeTestRoom({ code, phase: "results" });
      const initialVersion = room.version;

      let hostBroadcastReactionPosts = 0;
      let hostSendReactionPosts = 0;
      let hostBroadcastPosts = 0;
      let kickDispatchedAt = 0;
      let kickCompletedAt = 0;
      let measuring = false;
      const RTT_MS = 50;

      const makeRelayFetch = (ip: string) =>
        vi.fn(async (_url: string, init?: RequestInit) => {
          const rawBody = String(init?.body ?? "{}");
          const body = JSON.parse(rawBody) as {
            action?: string;
            payload?: { type?: string };
          };
          const isMeasuredHostWrite =
            measuring &&
            (body.action === "host_broadcast_reaction" ||
              body.action === "host_send" ||
              body.action === "host_broadcast");

          if (isMeasuredHostWrite) {
            if (body.action === "host_broadcast_reaction") {
              hostBroadcastReactionPosts += 1;
            } else if (body.action === "host_send" && body.payload?.type === "REACTION_BURST") {
              hostSendReactionPosts += 1;
            } else if (body.action === "host_broadcast") {
              hostBroadcastPosts += 1;
            }
            await new Promise((resolve) => setTimeout(resolve, RTT_MS));
          }

          const req = new Request("https://namesis.test/api/room", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: rawBody,
          });
          const res = await relayHandler(req, { ip } as never);

          if (
            isMeasuredHostWrite &&
            body.action === "host_send" &&
            body.payload?.type === "KICKED"
          ) {
            kickCompletedAt = Date.now();
          }
          return res;
        });

      const hostRelayFetch = makeRelayFetch("192.0.2.1");

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_pid, nickname, _isRejoin, _avatar, asSpectator) => ({
            accepted: true,
            assignedNickname: nickname,
            role: (asSpectator ? "spectator" : "player") as "player" | "spectator",
            room: sanitizeRoomForPeer(room, null),
          }),
          onClientSubmit: vi.fn(),
          onClientReaction: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("no peer in relay-only fanout test");
          },
          relayFetch: hostRelayFetch,
          relayPollIntervalMs: 25,
        },
      );

      host.start(code);
      await vi.advanceTimersByTimeAsync(40);

      // Attach 2 real relay clients (1 player + 1 spectator) to verify end-to-end delivery
      const playerBursts: ReactionBurst[] = [];
      const spectatorBursts: ReactionBurst[] = [];

      const playerClient = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onReactionBurst: (burst) => playerBursts.push(burst),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("no peer");
          },
          relayFetch: makeRelayFetch("198.51.100.1"),
          relayPollIntervalMs: 25,
          localProbeTimeoutMs: 5,
        },
      );
      playerClient.connect(code, "p_fan_1", "Player1");

      const spectatorClient = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onReactionBurst: (burst) => spectatorBursts.push(burst),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            throw new Error("no peer");
          },
          relayFetch: makeRelayFetch("198.51.100.2"),
          relayPollIntervalMs: 25,
          localProbeTimeoutMs: 5,
        },
      );
      spectatorClient.connect(code, "p_fan_2", "Spec2", false, undefined, undefined, true);

      // Register 38 additional relay peers directly (total = 40 peers: 24 players + 16 spectators)
      for (let i = 3; i <= 40; i += 1) {
        const req = new Request("https://namesis.test/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_send",
            code,
            senderId: `sender_fan_${i}`,
            payload: {
              type: "JOIN",
              playerId: `p_fan_${i}`,
              nickname: `Peer${i}`,
              asSpectator: i > 25,
            },
          }),
        });
        const res = await relayHandler(req, { ip: `198.51.100.${i}` } as never);
        expect(res.status).toBe(200);
      }

      // Let all 40 joins settle through host_poll + client_poll
      await vi.advanceTimersByTimeAsync(200);
      expect(playerClient.status).toBe("ready");
      expect(spectatorClient.status).toBe("ready");

      // Measure 5 reactions + 1 queued KICKED control message at 50 ms RTT
      measuring = true;
      const emojis = ["🔥", "😂", "🤯", "👏", "💎"] as const;
      for (let i = 0; i < emojis.length; i += 1) {
        host.broadcastReaction?.({
          playerId: "p_fan_1",
          nickname: "Player1",
          avatarEmoji: "🦊",
          avatarColor: "orange",
          emoji: emojis[i]!,
          sentAt: Date.now() + i,
        });
      }

      kickDispatchedAt = Date.now();
      host.kickPeer("p_fan_40", "bench-kick");

      // Advance past 2 RTTs + client poll intervals
      await vi.advanceTimersByTimeAsync(250);
      measuring = false;

      expect(hostBroadcastReactionPosts).toBeGreaterThanOrEqual(1);
      expect(hostBroadcastReactionPosts).toBeLessThanOrEqual(5);
      expect(hostSendReactionPosts).toBe(0);
      expect(hostBroadcastPosts).toBe(0);
      expect(room.version).toBe(initialVersion);

      // KICKED completed in exactly 1 RTT (not queued behind 200 reaction host_send calls)
      expect(kickCompletedAt).toBeGreaterThan(0);
      expect(kickCompletedAt - kickDispatchedAt).toBeLessThanOrEqual(RTT_MS + 10);

      // Both player and spectator received all 5 REACTION_BURSTs in order
      expect(playerBursts.map((b) => b.emoji)).toEqual(["🔥", "😂", "🤯", "👏", "💎"]);
      expect(spectatorBursts.map((b) => b.emoji)).toEqual(["🔥", "😂", "🤯", "👏", "💎"]);

      playerClient.dispose();
      spectatorClient.dispose();
      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("UPDATE_NICKNAME validation, auth, lobby-only, throttling & reconnect sync", () => {
  it("strictly validates UPDATE_NICKNAME payloads in isValidClientMessage", () => {
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "נועה",
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "AB",
      }),
    ).toBe(true);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "א".repeat(24),
      }),
    ).toBe(true);

    // Invalid nicknames (< 2 trimmed chars, > 24 chars, non-string)
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "א",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "   א  ",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: "א".repeat(25),
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "p_noa",
        nickname: 1234,
      }),
    ).toBe(false);

    // Invalid playerIds (reserved host_/bot_, prototype keys)
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "host_ABC12",
        nickname: "נועה",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "bot_1",
        nickname: "נועה",
      }),
    ).toBe(false);
    expect(
      isValidClientMessage({
        type: "UPDATE_NICKNAME",
        playerId: "__proto__",
        nickname: "נועה",
      }),
    ).toBe(false);
  });

  it("enforces bound-player auth, spectator ignore, lobby-only phase, and per-player throttling on UPDATE_NICKNAME", async () => {
    const peerNet = new MockPeerNetwork();
    const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
      (_id, nick, _rejoin, _avatar, asSpectator) => ({
        accepted: true,
        role: asSpectator ? "spectator" : "player",
        assignedNickname: nick,
      }),
    );
    const onClientUpdateNickname = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin,
        onClientUpdateNickname,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        nicknameUpdateThrottleMs: 250,
      },
    );

    host.start("NCK01");
    await flushMicrotasks();
    const hostPeer = peerNet.getPeer(peerIdForRoom("NCK01"))!;

    // Unbound connection -> UNAUTHORIZED
    const connUnbound = new MockDataConnection("peer-unbound");
    hostPeer.emit("connection", connUnbound);
    connUnbound.simulateOpen();
    connUnbound.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_noa",
      nickname: "דנה",
    });
    expect(connUnbound.sent[0]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
    expect(onClientUpdateNickname).not.toHaveBeenCalled();

    // Guest joins
    const connNoa = new MockDataConnection("peer-noa");
    hostPeer.emit("connection", connNoa);
    connNoa.simulateOpen();
    connNoa.simulateData({
      type: "JOIN",
      playerId: "p_noa",
      nickname: "נועה",
    });

    // Spectator joins
    const connSpec = new MockDataConnection("peer-spec");
    hostPeer.emit("connection", connSpec);
    connSpec.simulateOpen();
    connSpec.simulateData({
      type: "JOIN",
      playerId: "spec_1",
      nickname: "צופה",
      asSpectator: true,
    });

    // Spoofing another playerId -> FORBIDDEN
    connNoa.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_other",
      nickname: "דנה",
    });
    expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });
    expect(onClientUpdateNickname).not.toHaveBeenCalled();

    // Spectator UPDATE_NICKNAME is silently ignored
    connSpec.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "spec_1",
      nickname: "צופה חדש",
    });
    expect(onClientUpdateNickname).not.toHaveBeenCalled();

    // Valid UPDATE_NICKNAME in lobby succeeds
    connNoa.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_noa",
      nickname: "דנה",
    });
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);
    expect(onClientUpdateNickname).toHaveBeenLastCalledWith("p_noa", "דנה");

    // Rapid second UPDATE_NICKNAME within 250ms throttle window is silently ignored
    connNoa.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_noa",
      nickname: "שירה",
    });
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);

    // After throttle window passes, UPDATE_NICKNAME succeeds again
    vi.advanceTimersByTime(300);
    connNoa.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_noa",
      nickname: "שירה",
    });
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(2);
    expect(onClientUpdateNickname).toHaveBeenLastCalledWith("p_noa", "שירה");

    // Outside lobby phase -> returns NICKNAME_LOBBY_ONLY error
    host.broadcast(makeTestRoom({ code: "NCK01", phase: "input" }), sanitizeRoomForPeer);
    vi.advanceTimersByTime(300);
    connNoa.simulateData({
      type: "UPDATE_NICKNAME",
      playerId: "p_noa",
      nickname: "יעל",
    });
    expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "NICKNAME_LOBBY_ONLY" });
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(2);

    host.dispose();
  });

  it("clientTransport.updateNickname sends UPDATE_NICKNAME, trims to 18 chars, rejects <2 chars, and updates reconnect nickname", async () => {
    const peerNet = new MockPeerNetwork();
    const seenRejoinNicks: string[] = [];
    const onClientUpdateNickname = vi.fn();

    const host = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: (_id, nick, isRejoin) => {
          if (isRejoin) seenRejoinNicks.push(nick);
          return { accepted: true, assignedNickname: nick };
        },
        onClientUpdateNickname,
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
        nicknameUpdateThrottleMs: 0,
      },
    );

    host.start("NCK02");
    await flushMicrotasks();

    const client = createClientTransport(
      {
        onStatusChange: vi.fn(),
        onRoomSync: vi.fn(),
        onJoinAck: vi.fn(),
        onKicked: vi.fn(),
        onError: vi.fn(),
        onHostDisconnected: vi.fn(),
      },
      {
        peerFactory: peerNet.createPeer,
        broadcastChannelFactory: () => null,
      },
    );

    client.connect("NCK02", "p_guest", "נועה");
    await flushMicrotasks();
    vi.advanceTimersByTime(20);
    await flushMicrotasks();

    // Rejects < 2 trimmed characters
    expect(client.updateNickname?.("א")).toBe(false);
    expect(client.updateNickname?.("   ")).toBe(false);
    expect(onClientUpdateNickname).not.toHaveBeenCalled();

    // Trims to 18 characters and forwards to host
    const longNick = "  שםארוךמאודיותרמשמונהעשרהתווים  ";
    expect(client.updateNickname?.(longNick)).toBe(true);
    await flushMicrotasks();
    expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);
    expect(onClientUpdateNickname).toHaveBeenLastCalledWith(
      "p_guest",
      longNick.trim().slice(0, 18),
    );

    // Reconnecting carries the updated nickname
    expect(client.reconnect()).toBe(true);
    await flushMicrotasks();
    vi.advanceTimersByTime(20);
    await flushMicrotasks();
    expect(seenRejoinNicks.at(-1)).toBe(longNick.trim().slice(0, 18));

    // Host SYNC_ROOM with disambiguated nickname updates stored reconnect nickname too
    const syncedRoom = makeTestRoom({ code: "NCK02", phase: "lobby" });
    syncedRoom.version = 5;
    syncedRoom.updatedAt = Date.now() + 100;
    syncedRoom.players["p_guest"] = {
      id: "p_guest",
      nickname: "נועה 2",
      score: 0,
      isHost: false,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    host.broadcast(syncedRoom, sanitizeRoomForPeer);
    await flushMicrotasks();

    expect(client.reconnect()).toBe(true);
    await flushMicrotasks();
    vi.advanceTimersByTime(20);
    await flushMicrotasks();
    expect(seenRejoinNicks.at(-1)).toBe("נועה 2");

    client.dispose();
    host.dispose();
  });
});
