import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import { sanitizeRoomForPeer } from "@/engine/room";
import {
  recordSoloGameResult,
  saveHostSession,
  saveSoloCareerStats,
} from "@/network/matchRecorder";
import {
  clearHostSettings,
  loadHostSettings,
  saveHostSettings,
} from "@/network/storage/hostSettings";
import {
  hasPriorGameplayHistory,
  hasSeenHowToPlay,
  loadHomeCountry,
  loadUiLanguage,
  markHowToPlaySeen,
  saveHomeCountry,
  saveUiLanguage,
} from "@/network/storage/preferences";
import {
  loadPlayerAvatar,
  loadPlayerProfile,
  savePlayerAvatar,
  savePlayerProfile,
} from "@/network/storage/profile";
import {
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import { loadSoloCareerStats, type SoloCareerStats } from "@/network/storage/soloStats";
import { type DiagnosticRecord, registerDiagnosticSink } from "@/telemetry/diagnostics";
import { createTransportDiagnosticBridge } from "@/telemetry/transportDiagnostics";
import type { HostToClientMessage, PeerStatus, RoomState, SanitizedRoomState } from "@/types";
import {
  DEFAULT_GAME_SETTINGS,
  getFallbackAvatar,
  isReservedLocalPlayerId,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidClientMessage,
  isValidHostMessage,
  isValidReactionEmoji,
  isValidRoomCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  REACTION_EMOJIS,
  type ReactionBurst,
  resolvePlayerAvatar,
} from "@/types";
import relayHandler, { resetMemoryStoreForTests } from "../../server/room";
import { buildSocialPreviewMetadata } from "../../server/socialPreview";
import { createClientTransport } from "./clientTransport";
import { createHostTransport, type HostTransportCallbacks } from "./hostTransport";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelLike,
  type BroadcastChannelMessageEventLike,
  CUSTOM_RULE_PRESETS_STORAGE_KEY,
  type DataConnectionLike,
  getCustomRulePresetsStorageKey,
  getSoloCareerStatsStorageKey,
  HOME_COUNTRY_STORAGE_KEY,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  type PeerConnectionLike,
  type PeerErrorLike,
  type PeerLike,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  PLAYER_SESSION_STORAGE_KEY,
  peerIdForRoom,
  SOLO_CAREER_STATS_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
  type TransportDiagnosticEvent,
  UI_LANG_STORAGE_KEY,
} from "./protocol";
import {
  buildRulePresetUrl,
  deleteRulePreset,
  extractRulePresetFromUrl,
  getActiveConstraintIdsForCountry,
  loadRulePresets,
  MAX_RULE_PRESET_NAME_LENGTH,
  MAX_RULE_PRESET_URL_LENGTH,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  sanitizeRulePresetName,
  saveRulePreset,
} from "./rulePresets";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  getDailyChallengeStorageKey,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
} from "./storageKeys";
import { createTransportDiagnosticBus } from "./transportHelpers";
import {
  buildCountryShareUrl,
  buildDailyChallengeUrl,
  buildInviteUrl,
  detectSafeBaseUrl,
  extractCountryFromUrl,
  extractDailyChallengeFromUrl,
  extractLaunchModeFromUrl,
  extractLocaleFromUrl,
  extractQueryParams,
  extractRoomCodeFromUrl,
  getDefaultLocaleForCountry,
  isLocalhostUrl,
  MAX_CHALLENGER_NAME_LENGTH,
  MAX_DAILY_CHALLENGE_TARGET_SCORE,
  resolveShareLocaleParam,
  sanitizeBaseUrl,
  sanitizeChallengerName,
  sanitizeUrlLabel,
} from "./url";

/* -------------------------------------------------------------------------- */
/* Hermetic In-Memory Mocks for PeerJS & BroadcastChannel                     */
/* -------------------------------------------------------------------------- */

type Listener = (...args: never[]) => void;

class MiniEmitter {
  private listeners: Record<string, Listener[]> = {};

  on(event: string, cb: Listener): this {
    const list = this.listeners[event] ?? [];
    list.push(cb);
    this.listeners[event] = list;
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners[event] ?? [];
    for (const cb of [...list]) {
      (cb as (...a: unknown[]) => void)(...args);
    }
  }
}

class MockDataConnection extends MiniEmitter implements DataConnectionLike {
  readonly peer: string;
  open = false;
  closed = false;
  sent: unknown[] = [];
  remote: MockDataConnection | null = null;
  peerConnection?: PeerConnectionLike | null;

  constructor(remotePeerId: string) {
    super();
    this.peer = remotePeerId;
  }

  send(data: unknown): void {
    if (!this.open || this.closed) {
      throw new Error("Connection is not open");
    }
    this.sent.push(data);
    if (this.remote?.open && !this.remote.closed) {
      this.remote.emit("data", data);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.emit("close");
    if (this.remote && !this.remote.closed) {
      const other = this.remote;
      other.closed = true;
      other.open = false;
      other.emit("close");
    }
  }

  /** Simulates abrupt one-sided drop or error */
  simulateOpen(): void {
    this.open = true;
    this.emit("open");
  }

  simulateData(payload: unknown): void {
    this.emit("data", payload);
  }

  simulateError(err: PeerErrorLike): void {
    this.emit("error", err);
  }
}

class MockPeer extends MiniEmitter implements PeerLike {
  readonly id: string;
  destroyed = false;
  disconnected = false;
  readonly connections: MockDataConnection[] = [];
  lastConnectOptions: { reliable?: boolean; serialization?: string } | undefined;
  private readonly network: MockPeerNetwork;

  constructor(id: string, network: MockPeerNetwork) {
    super();
    this.id = id;
    this.network = network;
  }

  connect(
    targetPeerId: string,
    options?: { reliable?: boolean; serialization?: string },
  ): DataConnectionLike {
    this.lastConnectOptions = options;
    const clientSide = new MockDataConnection(targetPeerId);
    const hostPeer = this.network.getPeer(targetPeerId);
    this.connections.push(clientSide);

    if (!hostPeer || hostPeer.destroyed) {
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit("error", { type: "peer-unavailable", message: "Peer unavailable" });
        }
      });
      return clientSide;
    }

    const hostSide = new MockDataConnection(this.id);
    clientSide.remote = hostSide;
    hostSide.remote = clientSide;
    hostPeer.connections.push(hostSide);

    queueMicrotask(() => {
      if (this.destroyed || hostPeer.destroyed) return;
      hostPeer.emit("connection", hostSide);
      hostSide.simulateOpen();
      clientSide.simulateOpen();
    });

    return clientSide;
  }

  reconnect(): void {
    this.disconnected = false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.network.unregister(this.id, this);
    for (const conn of this.connections) {
      if (!conn.closed) {
        conn.close();
      }
    }
    this.emit("close");
  }
}

class MockPeerNetwork {
  private readonly peers = new Map<string, MockPeer>();
  readonly createdPeers: MockPeer[] = [];
  private nextAutoId = 1;
  unavailableIds = new Set<string>();
  autoOpen = true;

  createPeer = (requestedId?: string): MockPeer => {
    const id = requestedId ?? `client-peer-${this.nextAutoId++}`;
    const peer = new MockPeer(id, this);
    this.createdPeers.push(peer);

    if (requestedId && (this.unavailableIds.has(requestedId) || this.peers.has(requestedId))) {
      queueMicrotask(() => {
        if (!peer.destroyed) {
          peer.emit("error", { type: "unavailable-id", message: `ID ${requestedId} is taken` });
        }
      });
      return peer;
    }

    this.peers.set(id, peer);
    if (this.autoOpen) {
      queueMicrotask(() => {
        if (!peer.destroyed) {
          peer.emit("open", id);
        }
      });
    }
    return peer;
  };

  getPeer(id: string): MockPeer | undefined {
    return this.peers.get(id);
  }

  unregister(id: string, peer: MockPeer): void {
    if (this.peers.get(id) === peer) {
      this.peers.delete(id);
    }
  }
}

class MockBroadcastChannelHub {
  private channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly allCreated: MockBroadcastChannel[] = [];

  create = (name: string): BroadcastChannelLike => {
    const ch = new MockBroadcastChannel(name, this);
    let set = this.channels.get(name);
    if (!set) {
      set = new Set();
      this.channels.set(name, set);
    }
    set.add(ch);
    this.allCreated.push(ch);
    return ch;
  };

  dispatch(sender: MockBroadcastChannel, data: unknown): void {
    const peers = this.channels.get(sender.name);
    if (!peers) return;
    // Clone via JSON to mimic structured clone isolation
    const cloned: unknown = JSON.parse(JSON.stringify(data));
    for (const target of [...peers]) {
      if (target === sender || target.closed) continue;
      target.onmessage?.({ data: cloned });
    }
  }

  remove(ch: MockBroadcastChannel): void {
    this.channels.get(ch.name)?.delete(ch);
  }
}

class MockBroadcastChannel implements BroadcastChannelLike {
  readonly name: string;
  onmessage: ((ev: BroadcastChannelMessageEventLike) => void) | null = null;
  closed = false;
  private readonly hub: MockBroadcastChannelHub;

  constructor(name: string, hub: MockBroadcastChannelHub) {
    this.name = name;
    this.hub = hub;
  }

  postMessage(message: unknown): void {
    if (this.closed) {
      throw new Error("BroadcastChannel is closed");
    }
    this.hub.dispatch(this, message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onmessage = null;
    this.hub.remove(this);
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeTestRoom(overrides: Partial<RoomState> = {}): RoomState {
  const now = Date.now();
  return {
    code: "ABCDE",
    phase: "input",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    settings: { ...DEFAULT_GAME_SETTINGS },
    phaseStartedAt: now,
    roundEndsAt: now + 30_000,
    roundRemainingMs: 30_000,
    roundTotalDurationMs: 30_000,
    isPaused: false,
    roundToken: 1,
    isFinalizingRound: false,
    players: {
      p_alice: {
        id: "p_alice",
        nickname: "אליס",
        score: 100,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 42,
      },
      p_bob: {
        id: "p_bob",
        nickname: "בוב",
        score: 70,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 300,
      },
    },
    submissions: {
      1: {
        p_alice: {
          playerId: "p_alice",
          rawName: "אחיתופל",
          normalizedName: "אחיתופל",
          submittedAt: now,
        },
        p_bob: {
          playerId: "p_bob",
          rawName: "עתליה",
          normalizedName: "עתליה",
          submittedAt: now,
        },
      },
    },
    submittedPlayerIds: ["p_alice", "p_bob"],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    version: 3,
    updatedAt: now,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/* -------------------------------------------------------------------------- */
/* Test Suites                                                                */
/* -------------------------------------------------------------------------- */

describe("network module", () => {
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

  describe("HostTransport security, binding, sanitization & lifecycle", () => {
    it("does NOT send SYNC_ROOM on conn.open and rejects unauthenticated or malformed messages", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(() => ({
        accepted: true,
        assignedNickname: "אליס",
      }));
      const onClientSubmit = vi.fn();
      const onClientLeave = vi.fn();
      const onPeerDisconnected = vi.fn();
      const onPeerStatusChange = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange,
          onClientJoin,
          onClientSubmit,
          onClientLeave,
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("K7P2M");
      await flushMicrotasks();
      expect(host.status).toBe("ready");

      const hostPeer = peerNet.getPeer(peerIdForRoom("K7P2M"))!;
      const rawConn = new MockDataConnection("attacker");
      hostPeer.emit("connection", rawConn);
      rawConn.simulateOpen();

      // Fix #6 P1-9: Zero messages sent on open before JOIN
      expect(rawConn.sent).toHaveLength(0);

      // Malformed payload dropped with INVALID_MESSAGE
      rawConn.simulateData({ type: "SUBMIT_GUESS", playerId: "x" });
      expect(onClientSubmit).not.toHaveBeenCalled();
      expect(rawConn.sent[0]).toMatchObject({ type: "ERROR", code: "INVALID_MESSAGE" });

      // Valid shape but unauthenticated SUBMIT_GUESS rejected with UNAUTHORIZED
      rawConn.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_alice",
        round: 1,
        guess: "דוד",
      });
      expect(onClientSubmit).not.toHaveBeenCalled();
      expect(rawConn.sent[1]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });

      // Unauthenticated LEAVE rejected
      rawConn.simulateData({ type: "LEAVE", playerId: "p_alice" });
      expect(onClientLeave).not.toHaveBeenCalled();
      expect(rawConn.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });

      host.dispose();
    });

    it("enforces conn -> playerId binding and blocks spoofing & seat hijacking (Fix #6 P0-7)", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const onClientLeave = vi.fn();
      const onPeerDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
          }),
          onClientSubmit,
          onClientLeave,
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("ROOM1");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("ROOM1"))!;

      // Peer A joins as p_alice
      const connA = new MockDataConnection("peer-a");
      hostPeer.emit("connection", connA);
      connA.simulateOpen();
      connA.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
      expect(connA.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
        assignedNickname: "אליס",
      });

      // Peer B tries to hijack p_alice with JOIN (not REJOIN) while Peer A is open -> rejected!
      const connHijack = new MockDataConnection("peer-hijack");
      hostPeer.emit("connection", connHijack);
      connHijack.simulateOpen();
      connHijack.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "מתחזה" });
      expect(connHijack.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });

      // Peer A tries to submit as p_bob -> FORBIDDEN!
      connA.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_bob",
        round: 1,
        guess: "נועם",
      });
      expect(onClientSubmit).not.toHaveBeenCalled();
      expect(connA.sent[1]).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });

      // Peer A tries to LEAVE as p_bob -> FORBIDDEN!
      connA.simulateData({ type: "LEAVE", playerId: "p_bob" });
      expect(onClientLeave).not.toHaveBeenCalled();
      expect(connA.sent[2]).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });

      // Peer A tries to re-JOIN as p_bob on the same bound connection -> ALREADY_BOUND!
      connA.simulateData({ type: "JOIN", playerId: "p_bob", nickname: "בוב" });
      expect(connA.sent[3]).toMatchObject({ type: "ERROR", code: "ALREADY_BOUND" });

      // Peer A submitting as itself succeeds!
      connA.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_alice",
        round: 1,
        guess: "אחיתופל",
      });
      expect(onClientSubmit).toHaveBeenCalledTimes(1);
      expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

      host.dispose();
    });

    it("sanitizes SYNC_ROOM individually per peer so secret guesses never leak (Fix #6 P0-7)", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("ABCDE");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("ABCDE"))!;

      const connAlice = new MockDataConnection("peer-alice");
      const connBob = new MockDataConnection("peer-bob");
      hostPeer.emit("connection", connAlice);
      hostPeer.emit("connection", connBob);
      connAlice.simulateOpen();
      connBob.simulateOpen();

      connAlice.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
      connBob.simulateData({ type: "JOIN", playerId: "p_bob", nickname: "בוב" });

      const room = makeTestRoom({ code: "ABCDE", phase: "input" });
      const sanitizeSpy = vi.fn(sanitizeRoomForPeer);

      host.broadcast(room, sanitizeSpy);

      // Called only for connected peers (Alice and Bob), never for an anonymous snapshot
      expect(sanitizeSpy).toHaveBeenCalledTimes(2);
      expect(sanitizeSpy).toHaveBeenCalledWith(room, "p_alice");
      expect(sanitizeSpy).toHaveBeenCalledWith(room, "p_bob");
      expect(sanitizeSpy).not.toHaveBeenCalledWith(room, null);

      const aliceSync = connAlice.sent.find(
        (m): m is Extract<HostToClientMessage, { type: "SYNC_ROOM" }> =>
          typeof m === "object" && m !== null && (m as { type?: string }).type === "SYNC_ROOM",
      );
      const bobSync = connBob.sent.find(
        (m): m is Extract<HostToClientMessage, { type: "SYNC_ROOM" }> =>
          typeof m === "object" && m !== null && (m as { type?: string }).type === "SYNC_ROOM",
      );

      expect(aliceSync).toBeDefined();
      expect(bobSync).toBeDefined();
      expect(Object.keys(aliceSync!.room.submissions[1] ?? {})).toEqual(["p_alice"]);
      expect(aliceSync!.room.submissions[1]?.["p_bob"]).toBeUndefined();
      expect(Object.keys(bobSync!.room.submissions[1] ?? {})).toEqual(["p_bob"]);
      expect(bobSync!.room.submissions[1]?.["p_alice"]).toBeUndefined();

      // broadcast() must not write any namesis_room_* snapshot keys to localStorage
      const roomKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key?.startsWith("namesis_room_")) {
          roomKeys.push(key);
        }
      }
      expect(roomKeys).toEqual([]);

      host.dispose();
    });

    it("supports REJOIN (after disconnect or half-open refresh), disconnect callback, and kickPeer", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>((_id, nick) => ({
        accepted: true,
        assignedNickname: nick || "אליס",
      }));
      const onPeerDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          kickCloseDelayMs: 50,
        },
      );

      host.start("REJ01");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("REJ01"))!;

      // Initial JOIN
      const conn1 = new MockDataConnection("p1-old");
      hostPeer.emit("connection", conn1);
      conn1.simulateOpen();
      conn1.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

      const initialAck = conn1.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(initialAck.accepted).toBe(true);
      expect(typeof initialAck.reconnectToken).toBe("string");
      expect(initialAck.reconnectToken!.length).toBeGreaterThanOrEqual(32);

      // Mobile refresh sends REJOIN on a new connection while old socket is still half-open
      const conn2 = new MockDataConnection("p1-new");
      hostPeer.emit("connection", conn2);
      conn2.simulateOpen();
      conn2.simulateData({
        type: "REJOIN",
        playerId: "p_alice",
        nickname: "אליס",
        reconnectToken: initialAck.reconnectToken,
      });

      expect(onClientJoin).toHaveBeenLastCalledWith("p_alice", "אליס", true);
      expect(conn1.closed).toBe(true);
      // Old socket closing during REJOIN replacement must NOT mark player disconnected
      expect(onPeerDisconnected).not.toHaveBeenCalled();
      expect(conn2.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
        reconnectToken: initialAck.reconnectToken,
      });

      // Unexpected close on active connection triggers onPeerDisconnected
      conn2.close();
      expect(onPeerDisconnected).toHaveBeenCalledTimes(1);
      expect(onPeerDisconnected).toHaveBeenCalledWith("p_alice");

      // Rejoin again on conn3, then host kicks peer
      const conn3 = new MockDataConnection("p1-third");
      hostPeer.emit("connection", conn3);
      conn3.simulateOpen();
      conn3.simulateData({
        type: "REJOIN",
        playerId: "p_alice",
        reconnectToken: initialAck.reconnectToken,
      });

      host.kickPeer("p_alice", "הוסרת על ידי המארח");
      expect(conn3.sent.at(-1)).toEqual({
        type: "KICKED",
        playerId: "p_alice",
        reason: "הוסרת על ידי המארח",
      });
      expect(conn3.closed).toBe(false);

      // Flush tick closes socket without triggering onPeerDisconnected again
      vi.advanceTimersByTime(60);
      expect(conn3.closed).toBe(true);
      expect(onPeerDisconnected).toHaveBeenCalledTimes(1);

      // After kickPeer, the revoked reconnectToken MUST be rejected on REJOIN
      const connAfterKick = new MockDataConnection("p1-after-kick");
      hostPeer.emit("connection", connAfterKick);
      connAfterKick.simulateOpen();
      connAfterKick.simulateData({
        type: "REJOIN",
        playerId: "p_alice",
        reconnectToken: initialAck.reconnectToken,
      });
      expect(connAfterKick.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });

      host.dispose();
    });

    it("blocks unauthenticated REJOIN seat hijacking, secret guess exfiltration, and disconnected playerId reclaim across PeerJS & BroadcastChannel", async () => {
      const peerNet = new MockPeerNetwork();
      const bcNet = new MockBroadcastChannelHub();
      const room = makeTestRoom({ code: "SEC01", phase: "input" });
      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
        (playerId, nickname, _isRejoin) => {
          const existing = room.players[playerId];
          if (existing) {
            existing.connected = true;
            return {
              accepted: true,
              assignedNickname: existing.nickname,
              room: sanitizeRoomForPeer(room, playerId),
            };
          }
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: true,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
      );
      const onClientSubmit = vi.fn();
      const onPeerDisconnected = vi.fn((playerId: string) => {
        const p = room.players[playerId];
        if (p) p.connected = false;
      });

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit,
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: bcNet.create,
        },
      );

      host.start("SEC01");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("SEC01"))!;

      // Victim (p_alice) joins and receives host-issued secret reconnectToken
      const victimConn = new MockDataConnection("victim-peer");
      hostPeer.emit("connection", victimConn);
      victimConn.simulateOpen();
      victimConn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

      const victimAck = victimConn.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(victimAck.accepted).toBe(true);
      expect(victimAck.reconnectToken).toBeDefined();
      host.broadcast(room, sanitizeRoomForPeer);

      const joinCallsBeforeAttack = onClientJoin.mock.calls.length;

      // Attacker tries REJOIN without reconnectToken -> rejected, no room/guess leaked, victim untouched
      const attackerConn = new MockDataConnection("attacker-peer");
      hostPeer.emit("connection", attackerConn);
      attackerConn.simulateOpen();
      attackerConn.simulateData({ type: "REJOIN", playerId: "p_alice", nickname: "אליס" });

      expect(attackerConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });
      const missingTokenAck = attackerConn.sent[0] as Extract<
        HostToClientMessage,
        { type: "JOIN_ACK" }
      >;
      expect(missingTokenAck.reason).toBeTruthy();
      expect(missingTokenAck.reason).not.toContain("אסימון");
      expect(missingTokenAck.room).toBeUndefined();
      expect(onClientJoin).toHaveBeenCalledTimes(joinCallsBeforeAttack);
      expect(victimConn.closed).toBe(false);

      // Attacker tries REJOIN with wrong valid-format reconnectToken -> rejected, victim untouched
      attackerConn.simulateData({
        type: "REJOIN",
        playerId: "p_alice",
        reconnectToken: "f".repeat(64),
      });
      expect(attackerConn.sent[1]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });
      const wrongTokenAck = attackerConn.sent[1] as Extract<
        HostToClientMessage,
        { type: "JOIN_ACK" }
      >;
      expect(wrongTokenAck.reason).toBeTruthy();
      expect(wrongTokenAck.reason).not.toContain("אסימון");
      expect(victimConn.closed).toBe(false);

      // Attacker tries to submit as victim -> UNAUTHORIZED
      attackerConn.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_alice",
        round: 1,
        guess: "גנוב",
      });
      expect(attackerConn.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
      expect(onClientSubmit).not.toHaveBeenCalled();

      // Victim connection is still bound and works
      victimConn.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_alice",
        round: 1,
        guess: "אחיתופל",
      });
      expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

      // Victim disconnects; attacker tries JOIN with disconnected p_alice -> rejected!
      victimConn.close();
      expect(room.players["p_alice"]!.connected).toBe(false);
      host.broadcast(room, sanitizeRoomForPeer);

      const reclaimConn = new MockDataConnection("attacker-reclaim");
      hostPeer.emit("connection", reclaimConn);
      reclaimConn.simulateOpen();
      reclaimConn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });
      expect(reclaimConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });

      // Local BroadcastChannel REJOIN without valid token is also rejected
      const attackerTab = bcNet.create(BROADCAST_CHANNEL_NAME);
      const attackerTabReplies: HostToClientMessage[] = [];
      attackerTab.onmessage = (ev) => {
        const env = ev.data as {
          direction?: string;
          targetId?: string;
          payload?: HostToClientMessage;
        };
        if (env.direction === "h2c" && env.targetId === "tab_attacker" && env.payload) {
          attackerTabReplies.push(env.payload);
        }
      };
      attackerTab.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode: "SEC01",
        direction: "c2h",
        senderId: "tab_attacker",
        payload: { type: "REJOIN", playerId: "p_alice", reconnectToken: "0".repeat(64) },
      });
      expect(attackerTabReplies[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: false,
      });

      // Legitimate victim REJOIN via BroadcastChannel with valid token succeeds
      const victimTab = bcNet.create(BROADCAST_CHANNEL_NAME);
      const victimTabReplies: HostToClientMessage[] = [];
      victimTab.onmessage = (ev) => {
        const env = ev.data as {
          direction?: string;
          targetId?: string;
          payload?: HostToClientMessage;
        };
        if (env.direction === "h2c" && env.targetId === "tab_victim" && env.payload) {
          victimTabReplies.push(env.payload);
        }
      };
      victimTab.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode: "SEC01",
        direction: "c2h",
        senderId: "tab_victim",
        payload: {
          type: "REJOIN",
          playerId: "p_alice",
          nickname: "אליס",
          reconnectToken: victimAck.reconnectToken,
        },
      });
      expect(victimTabReplies[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
        reconnectToken: victimAck.reconnectToken,
      });

      attackerTab.close();
      victimTab.close();
      host.dispose();
    });

    it("recovers disconnected player seat via authenticated REJOIN after tab close (localStorage) and does not allow unauthenticated nickname takeover", async () => {
      const peerNet = new MockPeerNetwork();
      const room = makeTestRoom({
        code: "REC01",
        phase: "input",
        players: {
          p_alice: {
            id: "p_alice",
            nickname: "אליס",
            score: 170,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 2,
            validRounds: 2,
            firstPlaceCount: 1,
            bestRarityCount: 42,
          },
          p_bot: {
            id: "p_bot",
            nickname: "בוט-דני",
            score: 50,
            isBot: true,
            isHost: false,
            connected: false,
            joinedMidRound: false,
            streak: 0,
            validRounds: 1,
            firstPlaceCount: 0,
            bestRarityCount: 500,
          },
        },
      });

      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
        (playerId, nickname, _isRejoin) => {
          const existing = room.players[playerId];
          if (existing) {
            existing.connected = true;
            return {
              accepted: true,
              assignedNickname: existing.nickname,
              room: sanitizeRoomForPeer(room, playerId),
            };
          }
          room.players[playerId] = {
            id: playerId,
            nickname,
            score: 0,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: true,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
          return {
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          };
        },
      );
      const onClientSubmit = vi.fn();
      const onPeerDisconnected = vi.fn((playerId: string) => {
        const p = room.players[playerId];
        if (p) p.connected = false;
      });

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit,
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("REC01");
      await flushMicrotasks();

      // Initial client joins and saves session in localStorage
      const client1 = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: (ack) => {
            if (ack.accepted) {
              savePlayerSession({
                playerId: ack.playerId,
                roomCode: "REC01",
                nickname: ack.assignedNickname ?? "אליס",
                reconnectToken: ack.reconnectToken,
                savedAt: Date.now(),
              });
            }
          },
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      client1.connect("REC01", "p_alice", "אליס");
      await flushMicrotasks();
      host.broadcast(room, sanitizeRoomForPeer);

      // Simulate accidental tab close: dispose client and wipe sessionStorage
      client1.dispose();
      sessionStorage.clear();
      expect(onPeerDisconnected).toHaveBeenCalledWith("p_alice");
      expect(room.players["p_alice"]!.connected).toBe(false);
      host.broadcast(room, sanitizeRoomForPeer);

      // Reopen tab: localStorage still holds the saved player session + secret reconnectToken!
      const recovered = loadPlayerSession();
      expect(recovered).toMatchObject({
        playerId: "p_alice",
        roomCode: "REC01",
        nickname: "אליס",
      });
      expect(typeof recovered!.reconnectToken).toBe("string");

      // Part A: Reconnect via authenticated REJOIN using saved playerId + reconnectToken
      const rejoinAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
      const client2 = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: (ack) => rejoinAcks.push(ack),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      client2.connect(
        recovered!.roomCode,
        recovered!.playerId,
        recovered!.nickname,
        true,
        recovered!.reconnectToken,
      );
      await flushMicrotasks();

      expect(client2.status).toBe("ready");
      expect(onClientJoin).toHaveBeenLastCalledWith("p_alice", "אליס", true);
      expect(room.players["p_alice"]!.connected).toBe(true);
      expect(room.players["p_alice"]!.score).toBe(170);
      expect(room.players["p_alice"]!.joinedMidRound).toBe(false);
      expect(rejoinAcks[0]).toMatchObject({
        playerId: "p_alice",
        accepted: true,
        assignedNickname: "אליס",
        reconnectToken: recovered!.reconnectToken,
      });

      // Part B: Disconnect again; JOIN with a fresh playerId & matching nickname MUST NOT hijack p_alice's seat
      client2.dispose();
      expect(room.players["p_alice"]!.connected).toBe(false);
      host.broadcast(room, sanitizeRoomForPeer);

      const joinNewAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
      const client3 = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: (ack) => joinNewAcks.push(ack),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      client3.connect("REC01", "p_fresh_device", "אליס", false);
      await flushMicrotasks();

      expect(client3.status).toBe("ready");
      expect(onClientJoin).toHaveBeenLastCalledWith("p_fresh_device", "אליס", false);
      expect(joinNewAcks[0]).toMatchObject({
        playerId: "p_fresh_device",
        accepted: true,
      });
      expect(room.players["p_alice"]!.connected).toBe(false);
      expect(room.players["p_alice"]!.score).toBe(170);
      expect(room.players["p_fresh_device"]).toBeDefined();
      expect(room.players["p_fresh_device"]!.score).toBe(0);

      // Submitting a guess from client3 submits as its own new playerId, NOT p_alice
      expect(await client3.submitGuess(1, "אחיתופל")).toBe(true);
      expect(onClientSubmit).toHaveBeenCalledWith("p_fresh_device", 1, "אחיתופל");

      // Joining with a disconnected BOT's nickname must NOT reclaim the bot's seat
      const clientBotName = createClientTransport(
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
      clientBotName.connect("REC01", "p_human_new", "בוט-דני", false);
      await flushMicrotasks();
      expect(onClientJoin).toHaveBeenLastCalledWith("p_human_new", "בוט-דני", false);

      client3.dispose();
      clientBotName.dispose();
      host.dispose();
    });

    it("retries unavailable-id with a fresh room code and reports offline/error accurately", async () => {
      const peerNet = new MockPeerNetwork();
      peerNet.unavailableIds.add(peerIdForRoom("TAKEN"));

      const statuses: Array<[PeerStatus, string]> = [];
      const onRoomCodeChanged = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: (status, code) => statuses.push([status, code]),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
          onRoomCodeChanged,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          generateRoomCode: () => "FRESH",
        },
      );

      host.start("TAKEN");
      await flushMicrotasks();

      expect(onRoomCodeChanged).toHaveBeenCalledWith("FRESH");
      expect(host.roomCode).toBe("FRESH");
      expect(host.status).toBe("ready");

      // Simulate network error on host peer -> offline
      const activePeer = peerNet.getPeer(peerIdForRoom("FRESH"))!;
      activePeer.emit("error", { type: "network", message: "Lost signalling server" });
      expect(host.status).toBe("offline");
      expect(statuses.at(-1)).toEqual(["offline", "FRESH"]);

      host.dispose();
    });

    it("uses canonical generateRoomCode for default collision retry and invalid initial code fallback", async () => {
      const peerNet = new MockPeerNetwork();
      peerNet.unavailableIds.add(peerIdForRoom("TAKEN"));

      const getRandomValuesSpy = vi.spyOn(crypto, "getRandomValues");
      const onRoomCodeChanged = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
          onRoomCodeChanged,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      // 1. Default unavailable-id collision retry without options.generateRoomCode
      host.start("TAKEN");
      await flushMicrotasks();

      expect(onRoomCodeChanged).toHaveBeenCalledTimes(1);
      const retryCode = host.roomCode;
      expect(retryCode).not.toBe("TAKEN");
      expect(retryCode).toHaveLength(5);
      expect(isValidRoomCode(retryCode)).toBe(true);
      expect(retryCode).not.toMatch(/[01IO]/);
      expect(host.status).toBe("ready");
      expect(getRandomValuesSpy).toHaveBeenCalled();

      // 2. Invalid initial room code fallback without options.generateRoomCode
      getRandomValuesSpy.mockClear();
      onRoomCodeChanged.mockClear();

      host.start("!!!");
      await flushMicrotasks();

      expect(onRoomCodeChanged).toHaveBeenCalledTimes(1);
      const fallbackCode = host.roomCode;
      expect(fallbackCode).toHaveLength(5);
      expect(isValidRoomCode(fallbackCode)).toBe(true);
      expect(fallbackCode).not.toMatch(/[01IO]/);
      expect(host.status).toBe("ready");
      expect(getRandomValuesSpy).toHaveBeenCalled();

      getRandomValuesSpy.mockRestore();
      host.dispose();
    });

    it("reports error when unavailable-id retries are exhausted and handles conn error + LEAVE", async () => {
      const peerNet = new MockPeerNetwork();
      peerNet.unavailableIds.add(peerIdForRoom("BUSY1"));
      peerNet.unavailableIds.add(peerIdForRoom("BUSY2"));

      const onPeerDisconnected = vi.fn();
      const onClientLeave = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave,
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          generateRoomCode: () => "BUSY2",
          maxUnavailableIdRetries: 1,
        },
      );

      host.start("BUSY1");
      await flushMicrotasks();
      expect(host.status).toBe("error");

      // Restart with an available code and verify conn error + LEAVE
      host.start("OKAY1");
      await flushMicrotasks();
      expect(host.status).toBe("ready");
      const hostPeer = peerNet.getPeer(peerIdForRoom("OKAY1"))!;

      const connErr = new MockDataConnection("p-err");
      hostPeer.emit("connection", connErr);
      connErr.simulateOpen();
      connErr.simulateData({ type: "JOIN", playerId: "p_err", nickname: "שגיא" });
      connErr.simulateError({ type: "network", message: "RTC drop" });
      expect(onPeerDisconnected).toHaveBeenCalledWith("p_err");

      const connLeave = new MockDataConnection("p-leave");
      hostPeer.emit("connection", connLeave);
      connLeave.simulateOpen();
      connLeave.simulateData({ type: "JOIN", playerId: "p_leave", nickname: "ליאור" });
      connLeave.simulateData({ type: "LEAVE", playerId: "p_leave" });
      expect(onClientLeave).toHaveBeenCalledWith("p_leave");
      expect(connLeave.closed).toBe(true);
      // Intentional LEAVE must not also emit onPeerDisconnected
      expect(onPeerDisconnected).toHaveBeenCalledTimes(1);

      host.dispose();
    });

    it("closes idle unauthenticated PeerJS connections after handshake timeout so 48 idle peers cannot exhaust slots", async () => {
      const peerNet = new MockPeerNetwork();
      const onPeerDisconnected = vi.fn();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("SLOT1");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("SLOT1"))!;

      const slotCap = MAX_PLAYERS_PER_ROOM * 2;
      const idleConns: MockDataConnection[] = [];
      for (let i = 0; i < slotCap; i += 1) {
        const conn = new MockDataConnection(`idle-peer-${i}`);
        hostPeer.emit("connection", conn);
        idleConns.push(conn);
      }

      // While all 48 slots are occupied, an extra incoming connection is rejected immediately
      const blockedConn = new MockDataConnection("blocked-while-full");
      hostPeer.emit("connection", blockedConn);
      expect(blockedConn.closed).toBe(true);

      // Before the default 10s handshake timeout elapses, idle sockets remain open
      vi.advanceTimersByTime(9_999);
      expect(idleConns.every((c) => !c.closed)).toBe(true);

      // Once the handshake timeout elapses, all 48 idle sockets are closed without disconnect callbacks
      vi.advanceTimersByTime(1);
      expect(idleConns.every((c) => c.closed)).toBe(true);
      expect(onPeerDisconnected).not.toHaveBeenCalled();

      // A 49th legitimate PeerJS player can now connect and JOIN successfully
      const legitConn = new MockDataConnection("legit-player-peer");
      hostPeer.emit("connection", legitConn);
      expect(legitConn.closed).toBe(false);
      legitConn.simulateOpen();
      legitConn.simulateData({ type: "JOIN", playerId: "p_legit", nickname: "שחקן" });
      expect(legitConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_legit",
        accepted: true,
        assignedNickname: "שחקן",
      });

      host.dispose();
    });

    it("cancels handshake timeout on authenticated PeerJS JOIN/REJOIN and keeps connection open past timeout", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname || "אליס",
          }),
          onClientSubmit,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          peerHandshakeTimeoutMs: 5_000,
        },
      );

      host.start("AUTH1");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("AUTH1"))!;

      const conn = new MockDataConnection("auth-peer");
      hostPeer.emit("connection", conn);
      conn.simulateOpen();
      conn.simulateData({ type: "JOIN", playerId: "p_alice", nickname: "אליס" });

      const ack = conn.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(ack.accepted).toBe(true);
      expect(typeof ack.reconnectToken).toBe("string");

      // Advance well past peerHandshakeTimeoutMs -> authenticated connection stays open
      vi.advanceTimersByTime(60_000);
      expect(conn.closed).toBe(false);

      conn.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "p_alice",
        round: 1,
        guess: "אחיתופל",
      });
      expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

      // REJOIN on a fresh connection also cancels its handshake timer
      const rejoinConn = new MockDataConnection("rejoin-peer");
      hostPeer.emit("connection", rejoinConn);
      rejoinConn.simulateOpen();
      rejoinConn.simulateData({
        type: "REJOIN",
        playerId: "p_alice",
        reconnectToken: ack.reconnectToken,
      });
      expect(rejoinConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_alice",
        accepted: true,
      });

      vi.advanceTimersByTime(60_000);
      expect(rejoinConn.closed).toBe(false);

      host.dispose();
    });

    it("closes unauthenticated PeerJS sockets promptly after rejected JOIN or REJOIN", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({
            accepted: false,
            reason: "המשחק כבר התחיל",
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          kickCloseDelayMs: 50,
          peerHandshakeTimeoutMs: 10_000,
        },
      );

      host.start("REJ02");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("REJ02"))!;

      const rejectedJoinConn = new MockDataConnection("rejected-join");
      hostPeer.emit("connection", rejectedJoinConn);
      rejectedJoinConn.simulateOpen();
      rejectedJoinConn.simulateData({ type: "JOIN", playerId: "p_denied", nickname: "חסום" });

      expect(rejectedJoinConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_denied",
        accepted: false,
      });
      expect(rejectedJoinConn.closed).toBe(false);

      const rejectedRejoinConn = new MockDataConnection("rejected-rejoin");
      hostPeer.emit("connection", rejectedRejoinConn);
      rejectedRejoinConn.simulateOpen();
      rejectedRejoinConn.simulateData({
        type: "REJOIN",
        playerId: "p_unknown",
        reconnectToken: "a".repeat(64),
      });
      expect(rejectedRejoinConn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_unknown",
        accepted: false,
      });
      expect(rejectedRejoinConn.closed).toBe(false);

      // After the brief flush delay (much shorter than 10s handshake timeout), both sockets close
      vi.advanceTimersByTime(60);
      expect(rejectedJoinConn.closed).toBe(true);
      expect(rejectedRejoinConn.closed).toBe(true);

      host.dispose();
    });

    it("clears pending handshake timers on dispose() and room-code rotation", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          peerHandshakeTimeoutMs: 5_000,
          generateRoomCode: () => "NEXT1",
        },
      );

      host.start("INIT1");
      await flushMicrotasks();
      const firstPeer = peerNet.getPeer(peerIdForRoom("INIT1"))!;

      const staleConn = new MockDataConnection("stale-before-rotation");
      const closeSpy = vi.spyOn(staleConn, "close");
      hostPeerEmit(firstPeer, staleConn);

      // Trigger room-code regeneration via unavailable-id on the active peer
      firstPeer.emit("error", { type: "unavailable-id", message: "ID collision" });
      await flushMicrotasks();
      expect(host.roomCode).toBe("NEXT1");
      expect(staleConn.closed).toBe(true);
      const closesAfterRotation = closeSpy.mock.calls.length;

      // Advancing timers must not trigger any stale handshake close callback
      vi.advanceTimersByTime(10_000);
      expect(closeSpy).toHaveBeenCalledTimes(closesAfterRotation);

      // Open an unauthenticated connection on the new peer, then dispose()
      const nextPeer = peerNet.getPeer(peerIdForRoom("NEXT1"))!;
      const connBeforeDispose = new MockDataConnection("before-dispose");
      const disposeCloseSpy = vi.spyOn(connBeforeDispose, "close");
      hostPeerEmit(nextPeer, connBeforeDispose);

      host.dispose();
      expect(connBeforeDispose.closed).toBe(true);
      const closesAfterDispose = disposeCloseSpy.mock.calls.length;

      vi.advanceTimersByTime(10_000);
      expect(disposeCloseSpy).toHaveBeenCalledTimes(closesAfterDispose);

      function hostPeerEmit(peer: MockPeer, conn: MockDataConnection): void {
        peer.emit("connection", conn);
      }
    });
  });

  describe("ClientTransport PeerJS handshake, reconnect backoff & heartbeat", () => {
    it("transitions connecting -> ready -> reconnecting -> ready and handles heartbeat timeout", async () => {
      const peerNet = new MockPeerNetwork();
      const hostStatuses: PeerStatus[] = [];
      const clientStatuses: PeerStatus[] = [];
      const roomSyncs: SanitizedRoomState[] = [];
      const onJoinAck = vi.fn();
      const onHostDisconnected = vi.fn();
      const onKicked = vi.fn();
      const onError = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: (s) => hostStatuses.push(s),
          onClientJoin: (_id, nick) => ({
            accepted: true,
            assignedNickname: nick || "נועם",
            room: sanitizeRoomForPeer(makeTestRoom({ code: "LIVE1" }), _id),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );
      host.start("LIVE1");
      await flushMicrotasks();

      const client = createClientTransport(
        {
          onStatusChange: (s) => clientStatuses.push(s),
          onRoomSync: (room) => roomSyncs.push(room),
          onJoinAck,
          onKicked,
          onError,
          onHostDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          reconnectBaseDelayMs: 500,
          maxReconnectAttempts: 3,
          heartbeatIntervalMs: 2000,
          heartbeatTimeoutMs: 1000,
        },
      );

      client.connect("LIVE1", "p_noam", "נועם");
      await flushMicrotasks();

      expect(client.status).toBe("ready");
      expect(clientStatuses).toEqual(["connecting", "ready"]);
      expect(onJoinAck).toHaveBeenCalledTimes(1);

      // Heartbeat PING -> host replies PONG -> stays ready
      vi.advanceTimersByTime(2500);
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // Simulate connection drop -> client enters reconnecting -> succeeds via REJOIN!
      const hostPeer = peerNet.getPeer(peerIdForRoom("LIVE1"))!;
      hostPeer.connections[0]!.close();
      expect(client.status).toBe("reconnecting");

      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(client.status).toBe("ready");
      expect(onJoinAck).toHaveBeenCalledTimes(2);
      expect(onHostDisconnected).not.toHaveBeenCalled();

      // Now host goes permanently away -> exhaust 3 retries -> offline + onHostDisconnected
      host.dispose();
      // Closing host closes conn -> starts retry 1 (500ms), retry 2 (1000ms), retry 3 (2000ms)
      expect(client.status).toBe("reconnecting");

      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(client.status).toBe("reconnecting");

      vi.advanceTimersByTime(1000);
      await flushMicrotasks();
      expect(client.status).toBe("reconnecting");

      vi.advanceTimersByTime(2000);
      await flushMicrotasks();

      expect(client.status).toBe("offline");
      expect(onHostDisconnected).toHaveBeenCalledTimes(1);

      client.dispose();
    });

    it("detects dead silent mobile socket via heartbeat timeout and triggers reconnect", async () => {
      const peerNet = new MockPeerNetwork();
      const silentHostPeer = peerNet.createPeer(peerIdForRoom("DEAD1"));
      await flushMicrotasks();

      // Custom silent host that accepts JOIN once, then drops all PINGS
      silentHostPeer.on("connection", (conn: unknown) => {
        const dc = conn as MockDataConnection;
        dc.on("data", (raw: unknown) => {
          const msg = raw as { type?: string; playerId?: string };
          if (msg.type === "JOIN") {
            dc.send({ type: "JOIN_ACK", playerId: msg.playerId, accepted: true });
          }
          // Intentionally ignore PING!
        });
      });

      const statuses: PeerStatus[] = [];
      const client = createClientTransport(
        {
          onStatusChange: (s) => statuses.push(s),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          heartbeatIntervalMs: 1000,
          heartbeatTimeoutMs: 500,
          reconnectBaseDelayMs: 500,
          maxReconnectAttempts: 1,
        },
      );

      client.connect("DEAD1", "p_mobile", "דנה");
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // Advance past heartbeat interval (1000ms) + pong deadline (500ms)
      vi.advanceTimersByTime(1500);
      expect(client.status).toBe("reconnecting");

      client.dispose();
    });

    it("rejects stale out-of-order SYNC_ROOM packets and handles KICKED without reconnecting", async () => {
      const peerNet = new MockPeerNetwork();
      const receivedVersions: number[] = [];
      const onKicked = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          kickCloseDelayMs: 20,
        },
      );
      host.start("VER01");
      await flushMicrotasks();

      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: (room) => receivedVersions.push(room.version),
          onJoinAck: vi.fn(),
          onKicked,
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      client.connect("VER01", "p_alice", "אליס");
      await flushMicrotasks();

      const now = Date.now();
      host.broadcast(
        makeTestRoom({ code: "VER01", version: 5, updatedAt: now + 5000 }),
        sanitizeRoomForPeer,
      );
      // Duplicate equal-version packet should be dropped
      host.broadcast(
        makeTestRoom({ code: "VER01", version: 5, updatedAt: now + 5000 }),
        sanitizeRoomForPeer,
      );
      // Stale older packet should be ignored
      host.broadcast(
        makeTestRoom({ code: "VER01", version: 3, updatedAt: now + 1000 }),
        sanitizeRoomForPeer,
      );
      host.broadcast(
        makeTestRoom({ code: "VER01", version: 6, updatedAt: now + 6000 }),
        sanitizeRoomForPeer,
      );

      expect(receivedVersions).toEqual([5, 6]);

      // Kick client -> client gets onKicked and never enters reconnecting
      host.kickPeer("p_alice", "ביי");
      vi.advanceTimersByTime(2000);
      expect(onKicked).toHaveBeenCalledWith("ביי");
      expect(client.status).toBe("offline");

      client.dispose();
      host.dispose();
    });
  });

  describe("Same-browser multi-tab BroadcastChannel (namesis_channel_v2)", () => {
    it("connects local tabs via message passing with per-peer sanitization and ignores stale localStorage", async () => {
      const hub = new MockBroadcastChannelHub();
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const onHostDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
        },
      );
      host.start("LOCAL");
      await flushMicrotasks();

      const aliceSyncs: SanitizedRoomState[] = [];
      const bobSyncs: SanitizedRoomState[] = [];

      const clientAlice = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: (r) => aliceSyncs.push(r),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
        },
      );

      const clientBob = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: (r) => bobSyncs.push(r),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
        },
      );

      clientAlice.connect("LOCAL", "p_alice", "אליס");
      clientBob.connect("LOCAL", "p_bob", "בוב");

      expect(clientAlice.isLocalTab).toBe(true);
      expect(clientAlice.status).toBe("ready");
      expect(clientBob.isLocalTab).toBe(true);
      expect(clientBob.status).toBe("ready");

      // Submit over BroadcastChannel
      expect(await clientAlice.submitGuess(1, "אחיתופל")).toBe(true);
      expect(onClientSubmit).toHaveBeenCalledWith("p_alice", 1, "אחיתופל");

      // Broadcast sanitized per-peer state over BroadcastChannel
      host.broadcast(makeTestRoom({ code: "LOCAL", phase: "input" }), sanitizeRoomForPeer);
      expect(Object.keys(aliceSyncs.at(-1)!.submissions[1] ?? {})).toEqual(["p_alice"]);
      expect(Object.keys(bobSyncs.at(-1)!.submissions[1] ?? {})).toEqual(["p_bob"]);

      // Host dispose notifies local tabs immediately
      host.dispose();
      expect(onHostDisconnected).toHaveBeenCalledTimes(1);
      expect(clientAlice.status).toBe("offline");

      // Stale localStorage entry MUST NOT hijack a new client join when no live host answers probe
      localStorage.setItem("namesis_room_STALE", JSON.stringify(makeTestRoom({ code: "STALE" })));
      const onError = vi.fn();
      const clientStale = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError,
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
          localProbeTimeoutMs: 50,
          maxPeerUnavailableRetries: 0,
        },
      );
      clientStale.connect("STALE", "p_test", "טסט");
      vi.advanceTimersByTime(60);
      await flushMicrotasks();

      expect(clientStale.isLocalTab).toBe(false);
      expect(onError).toHaveBeenCalledWith("PEER_UNAVAILABLE", expect.any(String));

      clientAlice.dispose();
      clientBob.dispose();
      clientStale.dispose();
    });
  });

  describe("Storage hardening (localStorage player session 2h TTL)", () => {
    it("persists player session in localStorage across simulated tab close, enforces 2h TTL, migrates legacy sessionStorage, and clears both", () => {
      const now = Date.now();
      savePlayerSession({
        playerId: "p_123",
        roomCode: "ab-12c",
        nickname: "יעל",
        savedAt: now,
      });

      // Stored in localStorage, not sessionStorage
      expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).not.toBeNull();
      expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

      // Simulate closing and reopening the tab (sessionStorage is completely wiped)
      sessionStorage.clear();

      // Still valid just before the 2-hour TTL
      vi.advanceTimersByTime(119 * 60 * 1000);
      const loaded = loadPlayerSession();
      expect(loaded).toEqual({
        playerId: "p_123",
        roomCode: "AB12C",
        nickname: "יעל",
        savedAt: now,
      });

      // Expired after 2-hour TTL -> returns null and cleans up key
      vi.advanceTimersByTime(2 * 60 * 1000);
      expect(loadPlayerSession()).toBeNull();
      expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

      // Corrupt JSON in localStorage is safely cleared
      localStorage.setItem(PLAYER_SESSION_STORAGE_KEY, "{not-valid-json");
      expect(loadPlayerSession()).toBeNull();
      expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();

      // Backward-compatible migration from legacy sessionStorage key
      const legacySavedAt = Date.now();
      sessionStorage.setItem(
        PLAYER_SESSION_STORAGE_KEY,
        JSON.stringify({
          playerId: "p_legacy",
          roomCode: "LEG01",
          nickname: "עומר",
          savedAt: legacySavedAt,
        }),
      );
      expect(loadPlayerSession()).toEqual({
        playerId: "p_legacy",
        roomCode: "LEG01",
        nickname: "עומר",
        savedAt: legacySavedAt,
      });
      expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).not.toBeNull();

      // Explicit clearPlayerSession clears both localStorage and legacy sessionStorage
      sessionStorage.setItem(PLAYER_SESSION_STORAGE_KEY, "stale");
      clearPlayerSession();
      expect(loadPlayerSession()).toBeNull();
      expect(localStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
      expect(sessionStorage.getItem(PLAYER_SESSION_STORAGE_KEY)).toBeNull();
    });

    it("handles localStorage/sessionStorage errors gracefully (private browsing mode)", () => {
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota", "QuotaExceededError");
      });
      const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });

      try {
        expect(() =>
          savePlayerSession({
            playerId: "p_priv",
            roomCode: "PRIV1",
            nickname: "אורח",
            savedAt: Date.now(),
          }),
        ).not.toThrow();
        expect(loadPlayerSession()).toBeNull();
        expect(() => clearPlayerSession()).not.toThrow();
      } finally {
        getItemSpy.mockRestore();
        setItemSpy.mockRestore();
        removeItemSpy.mockRestore();
      }
    });
  });

  describe("URL & QR helpers", () => {
    it("sanitizes base URLs, preserves root trailing slash, blocks non-http(s), detects unreachable origins, and validates ?room= strictly", () => {
      expect(sanitizeBaseUrl("https://namesis.app/game/?foo=1#section")).toBe(
        "https://namesis.app/game",
      );
      expect(sanitizeBaseUrl("https://namesis.app/#hash")).toBe("https://namesis.app/");
      expect(sanitizeBaseUrl("https://namesis.app")).toBe("https://namesis.app/");
      expect(sanitizeBaseUrl("javascript:alert(1)")).toBeNull();
      expect(sanitizeBaseUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
      expect(sanitizeBaseUrl("file:///Users/test/index.html")).toBeNull();
      expect(sanitizeBaseUrl("not a url")).toBeNull();

      expect(isLocalhostUrl("")).toBe(true);
      expect(isLocalhostUrl("not a url")).toBe(true);
      expect(isLocalhostUrl("file:///Users/test/index.html")).toBe(true);
      expect(isLocalhostUrl("javascript:alert(1)")).toBe(true);
      expect(isLocalhostUrl("http://localhost:5173/")).toBe(true);
      expect(isLocalhostUrl("http://127.0.0.1:4173/")).toBe(true);
      expect(isLocalhostUrl("http://0.0.0.0:5173/")).toBe(true);
      expect(isLocalhostUrl("http://[::1]:5173/")).toBe(true);
      expect(isLocalhostUrl("http://app.localhost:5173/")).toBe(true);
      expect(isLocalhostUrl("http://my-mac.local:5173/")).toBe(true);
      expect(isLocalhostUrl("https://namesis.app/")).toBe(false);

      expect(buildInviteUrl("https://namesis.app/#bad", "k7p2m")).toBe(
        "https://namesis.app/?room=K7P2M",
      );
      expect(buildInviteUrl("https://namesis.app/game/?foo=1#bad", "k7p2m")).toBe(
        "https://namesis.app/game?room=K7P2M",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US")).toBe(
        "https://namesis.netlify.app/?room=ABCD&country=US",
      );
      expect(buildInviteUrl("https://namesis.app/game/?foo=1#bad", "k7p2m", " us ")).toBe(
        "https://namesis.app/game?room=K7P2M&country=US",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "il")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", null)).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "INVALID")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("javascript:alert(1)", "K7P2M")).toBeNull();
      expect(buildInviteUrl("javascript:alert(1)", "K7P2M", "US")).toBeNull();
      expect(buildInviteUrl("https://namesis.app/", "1")).toBeNull();
      expect(buildInviteUrl("https://namesis.app/", "1", "US")).toBeNull();

      // Verify USA invite URL produces English social preview metadata while Israel stays Hebrew
      const usInviteUrl = buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US")!;
      expect(usInviteUrl).not.toContain("lang=");
      const usPreview = buildSocialPreviewMetadata(
        new URL(usInviteUrl).searchParams,
        "https://namesis.netlify.app",
      );
      expect(usPreview).not.toBeNull();
      expect(usPreview?.ogLocale).toBe("en_US");
      expect(usPreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image-en.jpg");
      expect(usPreview?.ogUrl).toBe("https://namesis.netlify.app/?room=ABCD&country=US");
      expect(usPreview?.title).toContain("Join Namesis Room ABCD");
      expect(usPreview?.description).toContain("live multiplayer room ABCD");

      const ilInviteUrl = buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL")!;
      const ilPreview = buildSocialPreviewMetadata(
        new URL(ilInviteUrl).searchParams,
        "https://namesis.netlify.app",
      );
      expect(ilPreview).not.toBeNull();
      expect(ilPreview?.ogLocale).toBe("he_IL");
      expect(ilPreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image.jpg");
      expect(ilPreview?.ogUrl).toBe("https://namesis.netlify.app/?room=ABCD");

      // Country-default locale helper & mismatch-only lang emission on invite & country URLs
      expect(getDefaultLocaleForCountry("US")).toBe("en");
      expect(getDefaultLocaleForCountry(" us ")).toBe("en");
      expect(getDefaultLocaleForCountry("IL")).toBe("he");
      expect(getDefaultLocaleForCountry(undefined)).toBe("he");
      expect(getDefaultLocaleForCountry(null)).toBe("he");
      expect(getDefaultLocaleForCountry("UK")).toBe("he");

      expect(resolveShareLocaleParam("IL", "en")).toBe("en");
      expect(resolveShareLocaleParam("IL", "he")).toBeNull();
      expect(resolveShareLocaleParam("US", "he")).toBe("he");
      expect(resolveShareLocaleParam("US", "en")).toBeNull();
      expect(resolveShareLocaleParam("IL", "fr")).toBeNull();
      expect(resolveShareLocaleParam("US", "<script>")).toBeNull();

      // buildInviteUrl with locale: emits lang ONLY on country-locale mismatch
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en")).toBe(
        "https://namesis.netlify.app/?room=ABCD&lang=en",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", undefined, "en")).toBe(
        "https://namesis.netlify.app/?room=ABCD&lang=en",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "he")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "en")).toBe(
        "https://namesis.netlify.app/?room=ABCD&country=US",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "he")).toBe(
        "https://namesis.netlify.app/?room=ABCD&country=US&lang=he",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "fr")).toBe(
        "https://namesis.netlify.app/?room=ABCD&country=US",
      );
      expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en&evil=1")).toBe(
        "https://namesis.netlify.app/?room=ABCD",
      );

      const ilEnInvitePreview = buildSocialPreviewMetadata(
        new URL(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en")!).searchParams,
        "https://namesis.netlify.app",
      );
      expect(ilEnInvitePreview?.ogLocale).toBe("en_US");
      expect(ilEnInvitePreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image-en.jpg");

      const usHeInvitePreview = buildSocialPreviewMetadata(
        new URL(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "he")!).searchParams,
        "https://namesis.netlify.app",
      );
      expect(usHeInvitePreview?.ogLocale).toBe("he_IL");
      expect(usHeInvitePreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image.jpg");

      expect(buildCountryShareUrl("https://namesis.app/", "IL", "en")).toBe(
        "https://namesis.app/?lang=en",
      );
      expect(buildCountryShareUrl("https://namesis.app/", undefined, "en")).toBe(
        "https://namesis.app/?lang=en",
      );
      expect(buildCountryShareUrl("https://namesis.app/", "IL", "he")).toBe("https://namesis.app/");
      expect(buildCountryShareUrl("https://namesis.app/", "US", "en")).toBe(
        "https://namesis.app/?country=US",
      );
      expect(buildCountryShareUrl("https://namesis.app/", "US", "he")).toBe(
        "https://namesis.app/?country=US&lang=he",
      );
      expect(buildCountryShareUrl("https://example.com/namesis/", "IL", "en")).toBe(
        "https://example.com/namesis?lang=en",
      );
      expect(buildCountryShareUrl("https://example.com/namesis/", "US", "he")).toBe(
        "https://example.com/namesis?country=US&lang=he",
      );
      expect(buildCountryShareUrl("https://namesis.app/", "US", "invalid")).toBe(
        "https://namesis.app/?country=US",
      );
      expect(buildCountryShareUrl("https://namesis.app/", "IL", "<script>")).toBe(
        "https://namesis.app/",
      );

      const ilEnCountryPreview = buildSocialPreviewMetadata(
        new URL(buildCountryShareUrl("https://namesis.netlify.app/", "IL", "en")!).searchParams,
        "https://namesis.netlify.app",
      );
      expect(ilEnCountryPreview?.ogLocale).toBe("en_US");
      const usHeCountryPreview = buildSocialPreviewMetadata(
        new URL(buildCountryShareUrl("https://namesis.netlify.app/", "US", "he")!).searchParams,
        "https://namesis.netlify.app",
      );
      expect(usHeCountryPreview?.ogLocale).toBe("he_IL");

      expect(buildCountryShareUrl("https://namesis.app", "US")).toBe(
        "https://namesis.app/?country=US",
      );
      expect(buildCountryShareUrl("https://namesis.app/", "US")).toBe(
        "https://namesis.app/?country=US",
      );
      expect(buildCountryShareUrl("https://example.com/namesis", "US")).toBe(
        "https://example.com/namesis?country=US",
      );
      expect(buildCountryShareUrl("https://example.com/namesis/", "US")).toBe(
        "https://example.com/namesis?country=US",
      );
      expect(buildCountryShareUrl("https://namesis.app/?room=K7P2M&foo=1#podium", "US")).toBe(
        "https://namesis.app/?country=US",
      );
      expect(buildCountryShareUrl("https://example.com/namesis/?daily=2026-03-15#top", "us")).toBe(
        "https://example.com/namesis?country=US",
      );
      expect(buildCountryShareUrl("https://namesis.app/?room=K7P2M#podium", "IL")).toBe(
        "https://namesis.app/",
      );
      expect(buildCountryShareUrl("https://example.com/namesis/?foo=1#hash", "IL")).toBe(
        "https://example.com/namesis",
      );
      expect(buildCountryShareUrl("https://namesis.app/", undefined)).toBe("https://namesis.app/");
      expect(buildCountryShareUrl("https://namesis.app/", null)).toBe("https://namesis.app/");
      expect(buildCountryShareUrl("https://namesis.app/", "UK")).toBe("https://namesis.app/");
      expect(buildCountryShareUrl("", "US")).toBeNull();
      expect(buildCountryShareUrl("not-a-url", "US")).toBeNull();
      expect(buildCountryShareUrl("javascript:alert(1)", "US")).toBeNull();
      expect(buildCountryShareUrl("file:///index.html", "US")).toBeNull();

      expect(extractRoomCodeFromUrl("https://namesis.app/?room=ab12c")).toBe("AB12C");
      expect(extractRoomCodeFromUrl("?room=ab12c#hash")).toBe("AB12C");
      expect(
        extractRoomCodeFromUrl("Join Namesis: https://namesis.app/?room=k7p2m come play!"),
      ).toBe("K7P2M");
      expect(
        extractRoomCodeFromUrl("בואו לשחק Namesis: https://namesis.app/?room=k7p2m מחכים לכם!"),
      ).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M!")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M.")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M, join now")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("(https://namesis.app/?room=K7P2M)")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("[https://namesis.app/?room=K7P2M]")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M; see you!")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M:")).toBe("K7P2M");
      expect(extractRoomCodeFromUrl('"https://namesis.app/?room=K7P2M"')).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("'https://namesis.app/?room=K7P2M'")).toBe("K7P2M");
      expect(
        extractRoomCodeFromUrl(
          "Check https://namesis.app/ or join https://namesis.app/?room=K7P2M!",
        ),
      ).toBe("K7P2M");
      expect(extractRoomCodeFromUrl("https://namesis.app/")).toBeNull();
      expect(
        extractRoomCodeFromUrl("https://namesis.app/?daily=2026-04-01&c=IL&target=120"),
      ).toBeNull();
      expect(extractRoomCodeFromUrl("javascript:alert(1)?room=K7P2M")).toBeNull();
      expect(extractRoomCodeFromUrl("file:///index.html?room=K7P2M")).toBeNull();
      expect(extractRoomCodeFromUrl("data:text/html,?room=K7P2M")).toBeNull();
      expect(extractRoomCodeFromUrl("ftp://namesis.app/?room=K7P2M")).toBeNull();
      expect(extractRoomCodeFromUrl("Check javascript:alert(1)?room=K7P2M")).toBeNull();
      expect(extractRoomCodeFromUrl("?room=<img src=x onerror=alert(1)>")).toBeNull();
      expect(
        extractRoomCodeFromUrl("https://namesis.app/?room=<img src=x onerror=alert(1)>"),
      ).toBeNull();
      expect(extractRoomCodeFromUrl("?room=!!")).toBeNull();
      expect(extractRoomCodeFromUrl("https://namesis.app/?room=!!")).toBeNull();
      expect(extractRoomCodeFromUrl("?room=abc")).toBeNull();
      expect(extractRoomCodeFromUrl("?room=abcdefg")).toBeNull();
      expect(extractRoomCodeFromUrl("?room=ab-12")).toBeNull();

      expect(extractCountryFromUrl("https://namesis.netlify.app/?country=US")).toBe("US");
      expect(extractCountryFromUrl("https://namesis.netlify.app/?country=il#top")).toBe("IL");
      expect(extractCountryFromUrl("?country=us&room=ab12c#hash")).toBe("US");
      expect(extractRoomCodeFromUrl("?country=us&room=ab12c#hash")).toBe("AB12C");
      expect(extractCountryFromUrl("?country=IL")).toBe("IL");
      expect(extractCountryFromUrl("?country=UK")).toBeNull();
      expect(extractCountryFromUrl("?country=")).toBeNull();
      expect(extractCountryFromUrl("?country=<script>alert(1)</script>")).toBeNull();
      expect(extractCountryFromUrl("javascript:alert(1)?country=US")).toBeNull();
      expect(extractCountryFromUrl("file:///index.html?country=US")).toBeNull();
      expect(extractCountryFromUrl("")).toBeNull();

      expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=daily")).toBe("daily");
      expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=solo")).toBe("solo");
      expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=DAILY#top")).toBe("daily");
      expect(extractLaunchModeFromUrl("?mode=SoLo&country=us#hash")).toBe("solo");
      expect(extractLaunchModeFromUrl("?mode=%20daily%20")).toBe("daily");
      expect(extractLaunchModeFromUrl("?mode=party")).toBeNull();
      expect(extractLaunchModeFromUrl("?mode=")).toBeNull();
      expect(extractLaunchModeFromUrl("?mode=<script>alert(1)</script>")).toBeNull();
      expect(extractLaunchModeFromUrl("javascript:alert(1)?mode=solo")).toBeNull();
      expect(extractLaunchModeFromUrl("file:///index.html?mode=daily")).toBeNull();
      expect(extractLaunchModeFromUrl("")).toBeNull();

      expect(detectSafeBaseUrl({ href: "https://namesis.app/play#top" })).toBe(
        "https://namesis.app/play",
      );
      expect(detectSafeBaseUrl({ href: "https://namesis.app/#top" })).toBe("https://namesis.app/");
      expect(detectSafeBaseUrl({ href: "file:///index.html" })).toBeNull();
    });
  });

  describe("Clean dispose()", () => {
    it("closes all sockets, BroadcastChannels, Peers, and clears pending timers cleanly", async () => {
      const peerNet = new MockPeerNetwork();
      const hub = new MockBroadcastChannelHub();
      const onPeerStatusChange = vi.fn();
      const onPeerDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange,
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
          kickCloseDelayMs: 500,
        },
      );

      host.start("DISP1");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("DISP1"))!;

      // Unauthenticated + authenticated sockets
      const unauthConn = new MockDataConnection("unauth");
      const authConn = new MockDataConnection("auth");
      hostPeer.emit("connection", unauthConn);
      hostPeer.emit("connection", authConn);
      unauthConn.simulateOpen();
      authConn.simulateOpen();
      authConn.simulateData({ type: "JOIN", playerId: "p_a", nickname: "אליס" });

      host.broadcast(makeTestRoom({ code: "DISP1" }), sanitizeRoomForPeer);
      expect(localStorage.getItem("namesis_room_DISP1")).toBeNull();

      host.dispose();

      expect(host.status).toBe("idle");
      expect(hostPeer.destroyed).toBe(true);
      expect(unauthConn.closed).toBe(true);
      expect(authConn.closed).toBe(true);
      expect(hub.allCreated[0]!.name).toBe(BROADCAST_CHANNEL_NAME);
      expect(hub.allCreated[0]!.closed).toBe(true);
      expect(localStorage.getItem("namesis_room_DISP1")).toBeNull();
      expect(onPeerDisconnected).not.toHaveBeenCalled();

      // Advancing timers after dispose causes zero late callbacks
      const statusCallsAfterDispose = onPeerStatusChange.mock.calls.length;
      vi.advanceTimersByTime(60_000);
      expect(onPeerStatusChange.mock.calls.length).toBe(statusCallsAfterDispose);
    });

    it("notifies host via tab_closed on local client dispose() and stops all client timers", () => {
      const hub = new MockBroadcastChannelHub();
      const peerNet = new MockPeerNetwork();
      const onPeerDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
        },
      );
      host.start("TAB99");

      const onStatusChange = vi.fn();
      const client = createClientTransport(
        {
          onStatusChange,
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: hub.create,
          heartbeatIntervalMs: 1000,
        },
      );

      client.connect("TAB99", "p_tab", "דני");
      expect(client.isLocalTab).toBe(true);
      expect(client.status).toBe("ready");

      client.dispose();
      expect(client.status).toBe("idle");
      expect(onPeerDisconnected).toHaveBeenCalledWith("p_tab");

      const callsAfterDispose = onStatusChange.mock.calls.length;
      vi.advanceTimersByTime(30_000);
      expect(onStatusChange.mock.calls.length).toBe(callsAfterDispose);

      host.dispose();
    });
  });

  describe("PeerJS P2P reliability & Netlify live fixes", () => {
    it("buffers JOIN_ACK and SYNC_ROOM when host receives data before conn.open === true, flushing on open", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({
            accepted: true,
            assignedNickname: nick,
            room: sanitizeRoomForPeer(makeTestRoom({ code: "RACE1" }), "p_fast"),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );
      host.start("RACE1");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RACE1"))!;
      const conn = new MockDataConnection("client-fast");
      // Simulate real-world PeerJS race: incoming conn emits `data` BEFORE `open` flips to true
      conn.open = false;
      hostPeer.emit("connection", conn);
      conn.simulateData({ type: "JOIN", playerId: "p_fast", nickname: "רוני" });

      // Nothing thrown, and nothing sent yet while conn.open === false
      expect(conn.sent).toHaveLength(0);

      // Broadcast while still opening should coalesce latest SYNC_ROOM in queue
      host.broadcast(makeTestRoom({ code: "RACE1", version: 2 }), sanitizeRoomForPeer);
      host.broadcast(makeTestRoom({ code: "RACE1", version: 3 }), sanitizeRoomForPeer);

      // Now host DataConnection finishes opening -> queued JOIN_ACK + latest SYNC_ROOM flush immediately!
      conn.simulateOpen();
      expect(conn.sent).toHaveLength(2);
      expect(conn.sent[0]).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_fast",
        accepted: true,
      });
      expect(conn.sent[1]).toMatchObject({
        type: "SYNC_ROOM",
        room: expect.objectContaining({ version: 3 }),
      });

      host.dispose();
    });

    it("connects with JSON serialization and retries peer-unavailable while host finishes registering", async () => {
      const peerNet = new MockPeerNetwork();
      const onJoinAck = vi.fn();
      const onError = vi.fn();

      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck,
          onKicked: vi.fn(),
          onError,
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          maxPeerUnavailableRetries: 2,
          peerUnavailableRetryDelayMs: 300,
        },
      );

      // Client tries to join BEFORE host peer is registered -> gets peer-unavailable
      client.connect("LATE1", "p_early", "תמר");
      await flushMicrotasks();

      // Must have requested JSON serialization and NOT failed yet (scheduled retry)
      const firstClientPeer = peerNet.createdPeers[0]!;
      expect(firstClientPeer.lastConnectOptions).toEqual({
        reliable: true,
        serialization: "json",
      });
      expect(onError).not.toHaveBeenCalled();
      expect(client.status).toBe("connecting");

      // Host comes online before the retry fires
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );
      host.start("LATE1");
      await flushMicrotasks();

      // Advance timer to trigger retry -> succeeds!
      vi.advanceTimersByTime(300);
      await flushMicrotasks();

      expect(client.status).toBe("ready");
      expect(onJoinAck).toHaveBeenCalledWith(
        expect.objectContaining({ type: "JOIN_ACK", playerId: "p_early", accepted: true }),
      );
      expect(onError).not.toHaveBeenCalled();

      client.dispose();
      host.dispose();
    });

    it("keeps active WebRTC DataChannel alive when client signaling server disconnects", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );
      host.start("SIG01");
      await flushMicrotasks();

      const statuses: PeerStatus[] = [];
      const onHostDisconnected = vi.fn();
      const client = createClientTransport(
        {
          onStatusChange: (s) => statuses.push(s),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      client.connect("SIG01", "p_live", "עומר");
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // Simulate PeerJS signaling server WebSocket idle disconnect (~60s) while P2P DataChannel stays open
      const clientPeer = peerNet.createdPeers.find((p) => p.id.startsWith("client-peer-"))!;
      clientPeer.emit("disconnected");
      await flushMicrotasks();

      // Client MUST stay ready and NOT kill the healthy P2P connection
      expect(client.status).toBe("ready");
      expect(onHostDisconnected).not.toHaveBeenCalled();
      expect(await client.submitGuess(1, "עמית")).toBe(true);

      client.dispose();
      host.dispose();
    });

    it("accepts null optional fields in protocol validators defensively", () => {
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_null_test",
          accepted: true,
          assignedNickname: "נועה",
          reason: null,
          room: null,
        }),
      ).toBe(true);

      expect(
        isValidHostMessage({
          type: "KICKED",
          playerId: "p_null_test",
          reason: null,
        }),
      ).toBe(true);

      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "p_null_test",
          nickname: null,
          reconnectToken: null,
        }),
      ).toBe(true);

      // Valid reconnectToken accepted; malformed / short / oversized tokens rejected
      const validToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "p_tok_test",
          reconnectToken: validToken,
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_tok_test",
          accepted: true,
          reconnectToken: validToken,
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "p_tok_test",
          reconnectToken: "too-short",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "p_tok_test",
          reconnectToken: "!".repeat(64),
        }),
      ).toBe(false);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_tok_test",
          accepted: true,
          reconnectToken: "a".repeat(200),
        }),
      ).toBe(false);
    });

    it("rejects reserved host_ and bot_ playerIds (case-insensitive) in isValidClientMessage", () => {
      const reservedIds = [
        "host_ABC12",
        "HOST_ABC12",
        "Host_room1",
        "  host_ABC12  ",
        "bot_1",
        "BOT_alpha",
        "Bot_123_abc",
        " bot_99",
      ];

      for (const id of reservedIds) {
        expect(isReservedLocalPlayerId(id)).toBe(true);
        expect(isValidClientMessage({ type: "JOIN", playerId: id, nickname: "מתחזה" })).toBe(false);
        expect(isValidClientMessage({ type: "REJOIN", playerId: id, nickname: "מתחזה" })).toBe(
          false,
        );
        expect(
          isValidClientMessage({ type: "SUBMIT_GUESS", playerId: id, round: 1, guess: "דוד" }),
        ).toBe(false);
        expect(isValidClientMessage({ type: "LEAVE", playerId: id })).toBe(false);
        expect(isValidClientMessage({ type: "PING", playerId: id, ts: 123 })).toBe(false);
      }

      // Normal human player IDs remain valid
      expect(isReservedLocalPlayerId("p_abc123")).toBe(false);
      expect(isReservedLocalPlayerId("my_host_fan")).toBe(false);
      expect(isReservedLocalPlayerId("robot_1")).toBe(false);
      expect(isValidClientMessage({ type: "JOIN", playerId: "p_abc123", nickname: "דנה" })).toBe(
        true,
      );
    });

    it("blocks remote JOIN, REJOIN, SUBMIT_GUESS, and LEAVE on host and bot seats across PeerJS, BroadcastChannel, and HTTP relay", async () => {
      resetMemoryStoreForTests();
      const peerNet = new MockPeerNetwork();
      const bcNet = new MockBroadcastChannelHub();
      const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        const req = new Request(`https://namesis.netlify.app${input}`, {
          method: init?.method ?? "POST",
          headers: init?.headers,
          body: init?.body,
        });
        return relayHandler(req);
      };

      const roomCode = "GUARD";
      const hostId = `host_${roomCode}`;
      const botId = "bot_m1_abcd";
      const customHostId = "p_local_host_flag";
      const customBotId = "p_local_bot_flag";
      const secretHostGuess = "אחיתופל";

      const room = makeTestRoom({ code: roomCode, phase: "input" });
      room.players[hostId] = {
        id: hostId,
        nickname: "מארח",
        score: 0,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      room.players[botId] = {
        id: botId,
        nickname: "בוט-דני",
        score: 0,
        isBot: true,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      // Non-prefixed seats marked isHost/isBot to verify hostTransport's own defense-in-depth guard
      room.players[customHostId] = { ...room.players[hostId]!, id: customHostId };
      room.players[customBotId] = { ...room.players[botId]!, id: customBotId };
      room.submissions[1] = {
        ...room.submissions[1],
        [hostId]: {
          playerId: hostId,
          rawName: secretHostGuess,
          normalizedName: secretHostGuess,
          submittedAt: Date.now(),
        },
        [customHostId]: {
          playerId: customHostId,
          rawName: secretHostGuess,
          normalizedName: secretHostGuess,
          submittedAt: Date.now(),
        },
      };
      room.submittedPlayerIds = [hostId, customHostId];

      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>((_id, nick) => ({
        accepted: true,
        assignedNickname: nick,
        room: sanitizeRoomForPeer(room, _id),
      }));
      const onClientSubmit = vi.fn();
      const onClientLeave = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit,
          onClientLeave,
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          eagerPeerFallback: true,
          broadcastChannelFactory: bcNet.create,
          relayFetch,
          relayPollIntervalMs: 100,
        },
      );

      host.start(roomCode);
      await flushMicrotasks();
      host.broadcast(room, sanitizeRoomForPeer);
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom(roomCode))!;

      // 1. PeerJS: reserved prefixes rejected with INVALID_MESSAGE; isHost/isBot non-prefixed seats rejected with JOIN_ACK(accepted: false)
      // Use a fresh unauthenticated connection per target so each 4-message probe stays below
      // the per-connection invalid-message strike threshold.
      for (const targetId of [hostId, `HOST_${roomCode}`, botId, "Bot_99"]) {
        const peerAttacker = new MockDataConnection(`peer-attacker-${targetId}`);
        hostPeer.emit("connection", peerAttacker);
        peerAttacker.simulateOpen();
        peerAttacker.simulateData({ type: "JOIN", playerId: targetId, nickname: "Hijack" });
        peerAttacker.simulateData({ type: "REJOIN", playerId: targetId, nickname: "Hijack" });
        peerAttacker.simulateData({
          type: "SUBMIT_GUESS",
          playerId: targetId,
          round: 1,
          guess: "דוד",
        });
        peerAttacker.simulateData({ type: "LEAVE", playerId: targetId });

        expect(peerAttacker.sent).toHaveLength(4);
        for (const msg of peerAttacker.sent) {
          expect(msg).toMatchObject({ type: "ERROR", code: "INVALID_MESSAGE" });
          expect(JSON.stringify(msg)).not.toContain(secretHostGuess);
        }
        peerAttacker.close();
      }

      for (const localFlagId of [customHostId, customBotId]) {
        const peerAttacker = new MockDataConnection(`peer-attacker-${localFlagId}`);
        hostPeer.emit("connection", peerAttacker);
        peerAttacker.simulateOpen();
        peerAttacker.simulateData({ type: "JOIN", playerId: localFlagId, nickname: "Hijack" });
        peerAttacker.simulateData({ type: "REJOIN", playerId: localFlagId, nickname: "Hijack" });
        peerAttacker.simulateData({
          type: "SUBMIT_GUESS",
          playerId: localFlagId,
          round: 1,
          guess: "דוד",
        });
        peerAttacker.simulateData({ type: "LEAVE", playerId: localFlagId });

        expect(peerAttacker.sent[0]).toMatchObject({
          type: "JOIN_ACK",
          playerId: localFlagId,
          accepted: false,
        });
        expect(peerAttacker.sent[1]).toMatchObject({
          type: "JOIN_ACK",
          playerId: localFlagId,
          accepted: false,
        });
        expect(peerAttacker.sent[2]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
        expect(peerAttacker.sent[3]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
        expect(JSON.stringify(peerAttacker.sent)).not.toContain(secretHostGuess);
        peerAttacker.close();
      }

      // 2. BroadcastChannel: reserved prefixes dropped at envelope validation; isHost/isBot seats rejected with JOIN_ACK(accepted: false)
      const bcAttacker = bcNet.create(BROADCAST_CHANNEL_NAME);
      const bcReceived: unknown[] = [];
      bcAttacker.onmessage = (ev) => bcReceived.push(ev.data);

      for (const targetId of [hostId, botId]) {
        bcAttacker.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "bc_attacker_reserved",
          payload: { type: "JOIN", playerId: targetId, nickname: "Hijack" },
        });
        bcAttacker.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "bc_attacker_reserved",
          payload: { type: "REJOIN", playerId: targetId, nickname: "Hijack" },
        });
        bcAttacker.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "bc_attacker_reserved",
          payload: { type: "SUBMIT_GUESS", playerId: targetId, round: 1, guess: "דוד" },
        });
        bcAttacker.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "bc_attacker_reserved",
          payload: { type: "LEAVE", playerId: targetId },
        });
      }
      expect(bcReceived).toHaveLength(0);

      bcAttacker.postMessage({
        channel: BROADCAST_CHANNEL_NAME,
        roomCode,
        direction: "c2h",
        senderId: "bc_attacker_flag",
        payload: { type: "JOIN", playerId: customHostId, nickname: "Hijack" },
      });
      expect(bcReceived).toHaveLength(1);
      expect(bcReceived[0]).toMatchObject({
        direction: "h2c",
        targetId: "bc_attacker_flag",
        payload: { type: "JOIN_ACK", playerId: customHostId, accepted: false },
      });
      expect(JSON.stringify(bcReceived)).not.toContain(secretHostGuess);

      // 3. HTTP relay: reserved prefixes and isHost/isBot seats rejected and never leak secret guess
      const postRelay = async (body: Record<string, unknown>) => {
        const res = await relayFetch("/api/room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return (await res.json()) as Record<string, unknown>;
      };

      const relayCases: Array<{
        senderId: string;
        targetId: string;
        expectType: "RELAY_EDGE_REJECT" | "JOIN_ACK";
      }> = [
        { senderId: "relay_atk_host", targetId: hostId, expectType: "RELAY_EDGE_REJECT" },
        { senderId: "relay_atk_bot", targetId: botId, expectType: "RELAY_EDGE_REJECT" },
        { senderId: "relay_atk_flag", targetId: customHostId, expectType: "JOIN_ACK" },
      ];

      for (const tc of relayCases) {
        let clientToken: string | undefined;
        let lastSeq = 0;
        const payloads: Array<{
          payload: Record<string, unknown>;
          expectKind: "RELAY_EDGE_REJECT" | "JOIN_ACK" | "SLOT_RECLAIMED";
        }> = [
          {
            payload: { type: "JOIN", playerId: tc.targetId, nickname: "Hijack" },
            expectKind: tc.expectType,
          },
          {
            payload: { type: "REJOIN", playerId: tc.targetId, nickname: "Hijack" },
            expectKind: tc.expectType,
          },
          {
            payload: { type: "SUBMIT_GUESS", playerId: tc.targetId, round: 1, guess: "דוד" },
            expectKind:
              tc.expectType === "RELAY_EDGE_REJECT" ? "RELAY_EDGE_REJECT" : "SLOT_RECLAIMED",
          },
          {
            payload: { type: "LEAVE", playerId: tc.targetId },
            expectKind:
              tc.expectType === "RELAY_EDGE_REJECT" ? "RELAY_EDGE_REJECT" : "SLOT_RECLAIMED",
          },
        ];

        for (const step of payloads) {
          const sent = await postRelay({
            action: "client_send",
            code: roomCode,
            senderId: tc.senderId,
            ...(clientToken ? { clientToken } : {}),
            payload: step.payload,
          });
          if (step.expectKind === "RELAY_EDGE_REJECT") {
            // Reserved host_/bot_ playerIds are rejected at the HTTP relay boundary
            expect(sent).toMatchObject({ ok: false, error: "INVALID_PAYLOAD" });
            expect(sent["clientToken"]).toBeUndefined();
            expect(JSON.stringify(sent)).not.toContain(secretHostGuess);

            const polled = await postRelay({
              action: "client_poll",
              code: roomCode,
              senderId: tc.senderId,
              clientToken: "unissued",
              afterSeq: lastSeq,
            });
            expect(polled).toMatchObject({ ok: false, error: "FORBIDDEN" });
            expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
            continue;
          }
          if (step.expectKind === "SLOT_RECLAIMED") {
            // Prior rejected JOIN_ACK revoked the sender slot on delivery
            expect(sent).toMatchObject({ ok: false, error: "FORBIDDEN" });
            expect(JSON.stringify(sent)).not.toContain(secretHostGuess);

            const polled = await postRelay({
              action: "client_poll",
              code: roomCode,
              senderId: tc.senderId,
              clientToken,
              afterSeq: lastSeq,
            });
            expect(polled).toMatchObject({ ok: false, error: "FORBIDDEN" });
            expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
            continue;
          }
          if (typeof sent["clientToken"] === "string") {
            clientToken = sent["clientToken"];
          }

          await vi.advanceTimersByTimeAsync(150);
          for (let i = 0; i < 30; i += 1) {
            await Promise.resolve();
          }

          const polled = await postRelay({
            action: "client_poll",
            code: roomCode,
            senderId: tc.senderId,
            clientToken,
            afterSeq: lastSeq,
          });
          const msgs =
            (polled["messages"] as Array<{ seq: number; payload: HostToClientMessage }>) ?? [];
          expect(msgs.length).toBeGreaterThanOrEqual(1);
          lastSeq = msgs[msgs.length - 1]!.seq;
          expect(msgs[0]!.payload).toMatchObject({
            type: "JOIN_ACK",
            playerId: tc.targetId,
            accepted: false,
          });
          expect(JSON.stringify(polled)).not.toContain(secretHostGuess);
        }
      }

      // Host callbacks were NEVER invoked for any attack across any transport
      expect(onClientJoin).not.toHaveBeenCalled();
      expect(onClientSubmit).not.toHaveBeenCalled();
      expect(onClientLeave).not.toHaveBeenCalled();

      bcAttacker.close();
      host.dispose();
      resetMemoryStoreForTests();
    });

    it("tracks PeerJS reconnectState attempts and recovers cleanly via manual reconnect()", async () => {
      const peerNet = new MockPeerNetwork();
      const reconnectHistory: Array<{
        state: string;
        attempt: number;
        maxAttempts: number;
        reason: string | null;
      }> = [];
      const onHostDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({
            accepted: true,
            assignedNickname: nick || "נועם",
            room: sanitizeRoomForPeer(makeTestRoom({ code: "MAN99" }), _id),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("MAN99");
      await flushMicrotasks();

      let blockClientNetwork = false;
      const clientPeerFactory = (id?: string) => {
        if (blockClientNetwork) {
          throw new Error("Simulated client offline");
        }
        return peerNet.createPeer(id);
      };

      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onReconnectStateChange: (s) => reconnectHistory.push({ ...s }),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected,
        },
        {
          peerFactory: clientPeerFactory,
          broadcastChannelFactory: () => null,
          reconnectBaseDelayMs: 250,
          maxReconnectAttempts: 2,
        },
      );

      client.connect("MAN99", "p_noam", "נועם");
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // Simulate client network drop -> exhaust 2 automatic retries -> offline
      blockClientNetwork = true;
      const hostPeer = peerNet.getPeer(peerIdForRoom("MAN99"))!;
      hostPeer.connections[0]!.close();
      expect(client.reconnectState).toEqual({
        state: "reconnecting",
        attempt: 1,
        maxAttempts: 2,
        reason: null,
      });

      vi.advanceTimersByTime(250);
      await flushMicrotasks();
      expect(client.reconnectState).toEqual({
        state: "reconnecting",
        attempt: 2,
        maxAttempts: 2,
        reason: null,
      });

      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(client.status).toBe("offline");
      expect(client.reconnectState).toEqual({
        state: "offline",
        attempt: 2,
        maxAttempts: 2,
        reason: "connection_lost",
      });
      expect(onHostDisconnected).toHaveBeenCalledTimes(1);
      expect(await client.submitGuess(1, "אחיתופל")).toBe(false);

      // Client network returns -> manual reconnect() resets counters and rejoins cleanly
      blockClientNetwork = false;
      expect(client.reconnect()).toBe(true);
      expect(client.status).toBe("reconnecting");
      expect(client.reconnectState).toEqual({
        state: "reconnecting",
        attempt: 1,
        maxAttempts: 2,
        reason: null,
      });

      await flushMicrotasks();
      expect(client.status).toBe("ready");
      expect(client.reconnectState).toEqual({
        state: "idle",
        attempt: 0,
        maxAttempts: 2,
        reason: null,
      });
      expect(await client.submitGuess(1, "אחיתופל")).toBe(true);
      expect(
        reconnectHistory.some((s) => s.state === "offline" && s.reason === "connection_lost"),
      ).toBe(true);

      client.dispose();
      host.dispose();
    });

    it("caps concurrent PeerJS connections and bound peers at MAX_PLAYERS_PER_ROOM while allowing REJOIN and post-leave joins", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientJoin = vi.fn((_id: string, nick: string) => ({
        accepted: true,
        assignedNickname: nick,
      }));
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          relayFetch: null,
        },
      );

      host.start("CAP11");
      await Promise.resolve();
      const hostPeer = peerNet.getPeer(peerIdForRoom("CAP11"))!;
      expect(hostPeer).toBeDefined();

      // 1. Bind MAX_PLAYERS_PER_ROOM distinct PeerJS players
      const boundConns: MockDataConnection[] = [];
      let firstReconnectToken = "";
      for (let i = 1; i <= MAX_PLAYERS_PER_ROOM; i += 1) {
        const hostConn = new MockDataConnection(`peer-player-${i}`);
        hostPeer.emit("connection", hostConn);
        hostConn.simulateOpen();
        hostConn.simulateData({
          type: "JOIN",
          playerId: `p_${i}`,
          nickname: `Player ${i}`,
        });
        const ack = hostConn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
        expect(ack.accepted).toBe(true);
        if (i === 1) {
          firstReconnectToken = ack.reconnectToken!;
        }
        boundConns.push(hostConn);
      }

      // 2. Next JOIN beyond MAX_PLAYERS_PER_ROOM is rejected with JOIN_ACK accepted: false
      const overflowConn = new MockDataConnection("peer-overflow");
      hostPeer.emit("connection", overflowConn);
      overflowConn.simulateOpen();
      overflowConn.simulateData({
        type: "JOIN",
        playerId: "p_overflow",
        nickname: "Overflow",
      });
      expect(overflowConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_overflow",
        accepted: false,
      });
      expect(onClientJoin).toHaveBeenCalledTimes(MAX_PLAYERS_PER_ROOM);
      overflowConn.close();

      // 3. Returning player can still REJOIN the full room with valid reconnectToken
      const rejoinConn = new MockDataConnection("peer-player-1-rejoin");
      hostPeer.emit("connection", rejoinConn);
      rejoinConn.simulateOpen();
      rejoinConn.simulateData({
        type: "REJOIN",
        playerId: "p_1",
        nickname: "Player 1",
        reconnectToken: firstReconnectToken,
      });
      expect(rejoinConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_1",
        accepted: true,
      });
      boundConns[0] = rejoinConn;

      // 4. Unauthenticated connections beyond MAX_PLAYERS_PER_ROOM * 2 are closed immediately
      const unauthConns: MockDataConnection[] = [];
      const remainingSlots = MAX_PLAYERS_PER_ROOM * 2 - MAX_PLAYERS_PER_ROOM;
      for (let i = 0; i < remainingSlots; i += 1) {
        const c = new MockDataConnection(`unauth-${i}`);
        hostPeer.emit("connection", c);
        expect(c.closed).toBe(false);
        unauthConns.push(c);
      }
      const rejectedConn = new MockDataConnection("unauth-overflow");
      hostPeer.emit("connection", rejectedConn);
      expect(rejectedConn.closed).toBe(true);

      for (const c of unauthConns) {
        c.close();
      }

      // 5. Departing player (LEAVE) frees a seat so a new player can join
      boundConns[1]!.simulateData({ type: "LEAVE", playerId: "p_2" });
      const replacementConn = new MockDataConnection("peer-replacement");
      hostPeer.emit("connection", replacementConn);
      replacementConn.simulateOpen();
      replacementConn.simulateData({
        type: "JOIN",
        playerId: "p_replacement",
        nickname: "Replacement",
      });
      expect(replacementConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_replacement",
        accepted: true,
      });

      host.dispose();
    });

    it("persists, loads, prunes expired/corrupted host sessions, and handles private-mode storage errors safely", () => {
      const now = Date.now();
      const room: RoomState = {
        code: "HST99",
        phase: "input",
        round: 2,
        constraint: "none",
        usedConstraints: [],
        settings: { ...DEFAULT_GAME_SETTINGS, hostPlays: true },
        phaseStartedAt: now,
        roundEndsAt: now + 20_000,
        roundRemainingMs: 20_000,
        roundTotalDurationMs: 30_000,
        roundToken: 2,
        isFinalizingRound: false,
        isPaused: false,
        players: {
          host_HST99: {
            id: "host_HST99",
            nickname: "מארח",
            score: 100,
            isBot: false,
            isHost: true,
            connected: true,
            joinedMidRound: false,
            streak: 1,
            validRounds: 1,
            firstPlaceCount: 1,
            bestRarityCount: 12,
          },
          p_alice: {
            id: "p_alice",
            nickname: "אליס",
            score: 70,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 1,
            firstPlaceCount: 0,
            bestRarityCount: 80,
          },
        },
        submissions: {
          2: {
            p_alice: {
              playerId: "p_alice",
              rawName: "אחיתופל",
              normalizedName: "אחיתופל",
              submittedAt: now,
            },
          },
        },
        submittedPlayerIds: ["p_alice"],
        roundResults: {},
        rarestOverall: null,
        mostCommonOverall: null,
        mostConsistentPlayer: null,
        totalDuplicateCollisions: 0,
        version: 4,
        updatedAt: now,
      };

      saveHostSession({
        roomCode: "HST99",
        relayHostToken: "host_tok_abc",
        hostNickname: "מארח",
        localPlayerId: "host_HST99",
        room,
        savedAt: now,
      });

      const loaded = loadHostSession();
      expect(loaded).not.toBeNull();
      expect(loaded?.roomCode).toBe("HST99");
      expect(loaded?.relayHostToken).toBe("host_tok_abc");
      expect(loaded?.hostNickname).toBe("מארח");
      expect(loaded?.localPlayerId).toBe("host_HST99");
      expect(loaded?.room.submissions[2]?.["p_alice"]?.rawName).toBe("אחיתופל");

      // Expired host session is pruned automatically
      saveHostSession({
        roomCode: "HST99",
        relayHostToken: "host_tok_abc",
        hostNickname: "מארח",
        localPlayerId: "host_HST99",
        room,
        savedAt: now - 3 * 60 * 60 * 1000,
      });
      expect(loadHostSession()).toBeNull();
      expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();

      // Corrupted JSON is pruned automatically without throwing
      localStorage.setItem(HOST_SESSION_STORAGE_KEY, "{not-valid-json");
      expect(() => loadHostSession()).not.toThrow();
      expect(loadHostSession()).toBeNull();
      expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();

      // Private-mode QuotaExceededError / SecurityError never throws
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      expect(() =>
        saveHostSession({
          roomCode: "HST99",
          relayHostToken: "host_tok_abc",
          hostNickname: "מארח",
          localPlayerId: "host_HST99",
          room,
          savedAt: now,
        }),
      ).not.toThrow();
      setItemSpy.mockRestore();

      // Explicit clear removes the record
      saveHostSession({
        roomCode: "HST99",
        relayHostToken: "host_tok_abc",
        hostNickname: "מארח",
        localPlayerId: null,
        room,
        savedAt: now,
      });
      expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).not.toBeNull();
      clearHostSession();
      expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
    });

    it("rejects solo-flagged host session payloads while preserving empty relayHostToken multiplayer sessions", () => {
      const now = Date.now();
      const room: RoomState = {
        code: "MP001",
        phase: "lobby",
        round: 1,
        constraint: "none",
        usedConstraints: [],
        settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
        phaseStartedAt: now,
        roundEndsAt: null,
        roundRemainingMs: 0,
        roundTotalDurationMs: 0,
        isPaused: false,
        roundToken: 0,
        isFinalizingRound: false,
        players: {
          host_MP001: {
            id: "host_MP001",
            nickname: "מארח",
            score: 0,
            isBot: false,
            isHost: true,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          },
        },
        submissions: {},
        submittedPlayerIds: [],
        roundResults: {},
        rarestOverall: null,
        mostCommonOverall: null,
        mostConsistentPlayer: null,
        totalDuplicateCollisions: 0,
        version: 1,
        updatedAt: now,
      };

      // PeerJS-only / test-mode multiplayer host with empty relayHostToken is valid
      saveHostSession({
        roomCode: "MP001",
        relayHostToken: "",
        hostNickname: "מארח",
        localPlayerId: "host_MP001",
        room,
        savedAt: now,
      });
      const loadedEmptyToken = loadHostSession();
      expect(loadedEmptyToken).not.toBeNull();
      expect(loadedEmptyToken?.roomCode).toBe("MP001");
      expect(loadedEmptyToken?.relayHostToken).toBe("");
      expect(loadedEmptyToken?.isSolo).toBe(false);

      // Attempting to save a solo-flagged session is ignored and leaves existing multiplayer session intact
      saveHostSession({
        roomCode: "SOLO1",
        relayHostToken: "",
        hostNickname: "שחקן",
        localPlayerId: "host_SOLO1",
        isSolo: true,
        room: { ...room, code: "SOLO1" },
        savedAt: now + 1000,
      });
      expect(loadHostSession()?.roomCode).toBe("MP001");

      // Stored payloads flagged with isSolo, soloMode, or isSoloSession are rejected and pruned
      for (const soloFlag of [
        { isSolo: true },
        { soloMode: true },
        { isSoloSession: true },
        { isSolo: "true" },
      ]) {
        localStorage.setItem(
          HOST_SESSION_STORAGE_KEY,
          JSON.stringify({
            roomCode: "MP001",
            relayHostToken: "",
            hostNickname: "שחקן",
            localPlayerId: "host_MP001",
            room,
            savedAt: now,
            ...soloFlag,
          }),
        );
        expect(loadHostSession()).toBeNull();
        expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
      }

      // Legacy multiplayer payloads without an explicit isSolo field remain valid
      localStorage.setItem(
        HOST_SESSION_STORAGE_KEY,
        JSON.stringify({
          roomCode: "MP001",
          relayHostToken: "",
          hostNickname: "מארח",
          localPlayerId: "host_MP001",
          room,
          savedAt: now,
        }),
      );
      const legacyLoaded = loadHostSession();
      expect(legacyLoaded).not.toBeNull();
      expect(legacyLoaded?.roomCode).toBe("MP001");
      expect(legacyLoaded?.isSolo).toBe(false);
    });

    it("persists, updates, validates, and guards solo career stats in localStorage", () => {
      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
      expect(loadSoloCareerStats()).toBeNull();

      // 1. First game win with score 320 and rarest name "אביגילון" (14)
      const first = recordSoloGameResult(
        { won: true, score: 320, rarestName: { name: "אביגילון", count: 14 } },
        1_700_000_000_000,
      );
      expect(first.isNewBestScore).toBe(true);
      expect(first.isNewRarestName).toBe(true);
      expect(first.stats).toEqual({
        version: 1,
        gamesPlayed: 1,
        wins: 1,
        currentStreak: 1,
        bestStreak: 1,
        bestScore: 320,
        rarestName: { name: "אביגילון", count: 14 },
        updatedAt: 1_700_000_000_000,
      });
      expect(loadSoloCareerStats()).toEqual(first.stats);

      // 2. Second win beats best score and rarest name, extends streak to 2
      const second = recordSoloGameResult(
        { won: true, score: 450, rarestName: { name: "אחיתופל", count: 9 } },
        1_700_000_001_000,
      );
      expect(second.isNewBestScore).toBe(true);
      expect(second.isNewRarestName).toBe(true);
      expect(second.stats.gamesPlayed).toBe(2);
      expect(second.stats.wins).toBe(2);
      expect(second.stats.currentStreak).toBe(2);
      expect(second.stats.bestStreak).toBe(2);
      expect(second.stats.bestScore).toBe(450);
      expect(second.stats.rarestName).toEqual({ name: "אחיתופל", count: 9 });

      // 3. Third game loss with tied score (450) and more common name resets currentStreak only
      const third = recordSoloGameResult(
        { won: false, score: 450, rarestName: { name: "נועה", count: 5000 } },
        1_700_000_002_000,
      );
      expect(third.isNewBestScore).toBe(false);
      expect(third.isNewRarestName).toBe(false);
      expect(third.stats.gamesPlayed).toBe(3);
      expect(third.stats.wins).toBe(2);
      expect(third.stats.currentStreak).toBe(0);
      expect(third.stats.bestStreak).toBe(2);
      expect(third.stats.bestScore).toBe(450);
      expect(third.stats.rarestName).toEqual({ name: "אחיתופל", count: 9 });

      // 4. Zero-point first game does not flag isNewBestScore
      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
      const zeroGame = recordSoloGameResult({ won: false, score: 0, rarestName: null });
      expect(zeroGame.isNewBestScore).toBe(false);
      expect(zeroGame.isNewRarestName).toBe(false);
      expect(zeroGame.stats.gamesPlayed).toBe(1);
      expect(zeroGame.stats.bestScore).toBe(0);

      // 5. Malformed, wrong-version, negative, or inconsistent JSON is safely discarded
      const invalidPayloads = [
        "{not-json",
        "[]",
        JSON.stringify({
          version: 2,
          gamesPlayed: 1,
          wins: 1,
          currentStreak: 1,
          bestStreak: 1,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
        JSON.stringify({
          version: 1,
          gamesPlayed: -1,
          wins: 0,
          currentStreak: 0,
          bestStreak: 0,
          bestScore: 0,
          rarestName: null,
          updatedAt: 1,
        }),
        JSON.stringify({
          version: 1,
          gamesPlayed: 1,
          wins: 2,
          currentStreak: 0,
          bestStreak: 0,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
        JSON.stringify({
          version: 1,
          gamesPlayed: 2,
          wins: 1,
          currentStreak: 2,
          bestStreak: 1,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
        JSON.stringify({
          version: 1,
          gamesPlayed: 1.5,
          wins: 1,
          currentStreak: 1,
          bestStreak: 1,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
      ];
      for (const payload of invalidPayloads) {
        localStorage.setItem(getSoloCareerStatsStorageKey("IL"), payload);
        expect(() => loadSoloCareerStats()).not.toThrow();
        expect(loadSoloCareerStats()).toBeNull();
      }

      // 6. Malformed rarestName inside otherwise valid payload is safely nulled
      localStorage.setItem(
        getSoloCareerStatsStorageKey("IL"),
        JSON.stringify({
          version: 1,
          gamesPlayed: 2,
          wins: 1,
          currentStreak: 1,
          bestStreak: 1,
          bestScore: 210,
          rarestName: { name: "בדוי", count: -5 },
          updatedAt: 100,
        }),
      );
      const sanitized = loadSoloCareerStats();
      expect(sanitized).not.toBeNull();
      expect(sanitized?.bestScore).toBe(210);
      expect(sanitized?.rarestName).toBeNull();

      // 6b. Country-scoped isolation & legacy v1 IL migration
      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
      localStorage.removeItem(getSoloCareerStatsStorageKey("US"));
      const legacyIlStats = {
        version: 1,
        gamesPlayed: 4,
        wins: 3,
        currentStreak: 2,
        bestStreak: 3,
        bestScore: 520,
        rarestName: { name: "עתליה", count: 11 },
        updatedAt: 1_700_000_050_000,
      };
      localStorage.setItem(SOLO_CAREER_STATS_STORAGE_KEY, JSON.stringify(legacyIlStats));

      const migratedIl = loadSoloCareerStats("IL");
      expect(migratedIl).toEqual(legacyIlStats);
      expect(localStorage.getItem(getSoloCareerStatsStorageKey("IL"))).toBeTruthy();
      expect(localStorage.getItem(SOLO_CAREER_STATS_STORAGE_KEY)).toBeNull();
      expect(loadSoloCareerStats("US")).toBeNull();

      const usMatch = recordSoloGameResult(
        { won: true, score: 310, rarestName: { name: "Aurelia", count: 42 } },
        1_700_000_060_000,
        "US",
      );
      expect(usMatch.stats.gamesPlayed).toBe(1);
      expect(usMatch.stats.rarestName).toEqual({ name: "Aurelia", count: 42 });
      expect(loadSoloCareerStats("IL")).toEqual(legacyIlStats);
      localStorage.removeItem(getSoloCareerStatsStorageKey("US"));

      // 7. Private browsing storage errors never throw
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      expect(() => loadSoloCareerStats()).not.toThrow();
      expect(loadSoloCareerStats()).toBeNull();
      expect(() =>
        saveSoloCareerStats({
          version: 1,
          gamesPlayed: 1,
          wins: 1,
          currentStreak: 1,
          bestStreak: 1,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
      ).not.toThrow();
      expect(
        saveSoloCareerStats({
          version: 1,
          gamesPlayed: 1,
          wins: 1,
          currentStreak: 1,
          bestStreak: 1,
          bestScore: 100,
          rarestName: null,
          updatedAt: 1,
        }),
      ).toBe(false);
      setItemSpy.mockRestore();
      getItemSpy.mockRestore();
      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    });

    it("sanitizes host session relayPlayerSenders and playerReconnectTokens against prototype pollution, invalid entries, and 64-entry caps", () => {
      const now = Date.now();
      const makeToken = (index: number) =>
        `tok_${String(index).padStart(2, "0")}_${"a".repeat(32)}`;
      const room: RoomState = {
        code: "SAN64",
        phase: "lobby",
        round: 1,
        constraint: "none",
        usedConstraints: [],
        settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
        phaseStartedAt: now,
        roundEndsAt: null,
        roundRemainingMs: 0,
        roundTotalDurationMs: 0,
        isPaused: false,
        roundToken: 0,
        isFinalizingRound: false,
        players: {
          host_SAN64: {
            id: "host_SAN64",
            nickname: "מארח",
            score: 0,
            isBot: false,
            isHost: true,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          },
        },
        submissions: {},
        submittedPlayerIds: [],
        roundResults: {},
        rarestOverall: null,
        mostCommonOverall: null,
        mostConsistentPlayer: null,
        totalDuplicateCollisions: 0,
        version: 1,
        updatedAt: now,
      };

      // 1. Prototype-pollution keys and out-of-bounds keys/values are stripped on loadHostSession
      const validToken = makeToken(1);
      const rawPollutedPayload = JSON.stringify({
        roomCode: "SAN64",
        relayHostToken: "host_tok_san",
        hostNickname: "מארח",
        localPlayerId: "host_SAN64",
        isSolo: false,
        room,
        savedAt: now,
        relayPlayerSenders: JSON.parse(
          JSON.stringify({
            constructor: "bad_ctor_sender",
            prototype: "bad_proto_sender",
            " __proto__ ": "bad_padded_proto",
            x: "too_short_key",
            ["k".repeat(65)]: "too_long_key",
            p_short_val: "a",
            p_long_val: "s".repeat(129),
            " p_valid ": " sender_ok ",
          }).replace("{", '{"__proto__":"bad_proto_direct",'),
        ),
        playerReconnectTokens: JSON.parse(
          JSON.stringify({
            constructor: makeToken(2),
            prototype: makeToken(3),
            " __proto__ ": makeToken(4),
            x: makeToken(5),
            ["k".repeat(65)]: makeToken(6),
            p_bad_tok: "short",
            " p_valid ": validToken,
          }).replace("{", `{"__proto__":"${makeToken(7)}",`),
        ),
      });
      localStorage.setItem(HOST_SESSION_STORAGE_KEY, rawPollutedPayload);

      const loadedSanitized = loadHostSession();
      expect(loadedSanitized).not.toBeNull();
      const sanitizedSenders = loadedSanitized?.relayPlayerSenders ?? {};
      const sanitizedTokens = loadedSanitized?.playerReconnectTokens ?? {};
      expect(loadedSanitized?.relayPlayerSenders).toEqual({ p_valid: "sender_ok" });
      expect(Object.hasOwn(sanitizedSenders, "__proto__")).toBe(false);
      expect(Object.hasOwn(sanitizedSenders, "constructor")).toBe(false);
      expect(Object.hasOwn(sanitizedSenders, "prototype")).toBe(false);
      expect(loadedSanitized?.playerReconnectTokens).toEqual({ p_valid: validToken });
      expect(Object.hasOwn(sanitizedTokens, "__proto__")).toBe(false);

      // 2. When zero entries pass validation, sanitized records are omitted (undefined)
      saveHostSession({
        roomCode: "SAN64",
        relayHostToken: "host_tok_san",
        hostNickname: "מארח",
        localPlayerId: "host_SAN64",
        room,
        savedAt: now,
        relayPlayerSenders: {
          constructor: "bad_sender",
          prototype: "bad_sender",
          a: "too_short_key",
          p_empty: " ",
        },
        playerReconnectTokens: {
          constructor: makeToken(9),
          p_invalid: "not-a-valid-token",
        },
      });
      const loadedEmptyRecords = loadHostSession();
      expect(loadedEmptyRecords).not.toBeNull();
      expect(loadedEmptyRecords?.relayPlayerSenders).toBeUndefined();
      expect(loadedEmptyRecords?.playerReconnectTokens).toBeUndefined();

      // 3. 64-entry cap is enforced on both saveHostSession and loadHostSession
      const manySenders: Record<string, string> = {};
      const manyTokens: Record<string, string> = {};
      for (let i = 0; i < 70; i += 1) {
        const key = `p_${String(i).padStart(2, "0")}`;
        manySenders[key] = `sender_${String(i).padStart(2, "0")}`;
        manyTokens[key] = makeToken(i);
      }

      saveHostSession({
        roomCode: "SAN64",
        relayHostToken: "host_tok_san",
        hostNickname: "מארח",
        localPlayerId: "host_SAN64",
        room,
        savedAt: now,
        relayPlayerSenders: manySenders,
        playerReconnectTokens: manyTokens,
      });

      const savedRaw = JSON.parse(localStorage.getItem(HOST_SESSION_STORAGE_KEY) || "{}") as {
        relayPlayerSenders?: Record<string, string>;
        playerReconnectTokens?: Record<string, string>;
      };
      expect(Object.keys(savedRaw.relayPlayerSenders ?? {})).toHaveLength(64);
      expect(Object.keys(savedRaw.playerReconnectTokens ?? {})).toHaveLength(64);

      // Also verify loadHostSession enforces the 64-entry cap on oversized stored payloads
      localStorage.setItem(
        HOST_SESSION_STORAGE_KEY,
        JSON.stringify({
          roomCode: "SAN64",
          relayHostToken: "host_tok_san",
          hostNickname: "מארח",
          localPlayerId: "host_SAN64",
          isSolo: false,
          room,
          savedAt: now,
          relayPlayerSenders: manySenders,
          playerReconnectTokens: manyTokens,
        }),
      );
      const loadedCapped = loadHostSession();
      expect(Object.keys(loadedCapped?.relayPlayerSenders ?? {})).toHaveLength(64);
      expect(Object.keys(loadedCapped?.playerReconnectTokens ?? {})).toHaveLength(64);
      clearHostSession();
    });

    it("returns null from loadPlayerAvatar on corrupted JSON and storage read failures", () => {
      localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, "{corrupted-json");
      expect(() => loadPlayerAvatar()).not.toThrow();
      expect(loadPlayerAvatar()).toBeNull();

      localStorage.setItem(PLAYER_AVATAR_STORAGE_KEY, JSON.stringify(["not", "an", "object"]));
      expect(loadPlayerAvatar()).toBeNull();

      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      expect(() => loadPlayerAvatar()).not.toThrow();
      expect(loadPlayerAvatar()).toBeNull();
      getItemSpy.mockRestore();

      localStorage.removeItem(PLAYER_AVATAR_STORAGE_KEY);
    });

    it("returns boolean write status from saveSoloCareerStats across valid, invalid, error, and null storage cases", () => {
      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
      const validStats: SoloCareerStats = {
        version: 1,
        gamesPlayed: 3,
        wins: 2,
        currentStreak: 1,
        bestStreak: 2,
        bestScore: 340,
        rarestName: { name: "צפניה", count: 9 },
        updatedAt: 1_700_000_000_000,
      };

      expect(saveSoloCareerStats(validStats)).toBe(true);
      expect(loadSoloCareerStats()).toEqual(validStats);

      // Invalid stats return false
      expect(
        saveSoloCareerStats({
          ...validStats,
          wins: 5,
        }),
      ).toBe(false);

      // QuotaExceededError and SecurityError return false
      const quotaSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      expect(saveSoloCareerStats(validStats)).toBe(false);
      quotaSpy.mockRestore();

      const securitySpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("SecurityError");
      });
      expect(saveSoloCareerStats(validStats)).toBe(false);
      securitySpy.mockRestore();

      // Unavailable (null) localStorage returns false
      const originalDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get: () => null,
      });
      try {
        expect(saveSoloCareerStats(validStats)).toBe(false);
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(window, "localStorage", originalDescriptor);
        }
      }

      localStorage.removeItem(getSoloCareerStatsStorageKey("IL"));
      localStorage.removeItem(SOLO_CAREER_STATS_STORAGE_KEY);
    });

    it("saveHostSession prunes prior submissions while preserving roundResults up to room.round and falls back on QuotaExceededError", () => {
      const now = Date.now();
      const room: RoomState = {
        code: "PRN03",
        phase: "input",
        round: 3,
        constraint: "none",
        usedConstraints: [],
        settings: { ...DEFAULT_GAME_SETTINGS, roundsCount: 5, hostPlays: true },
        phaseStartedAt: now,
        roundEndsAt: now + 20_000,
        roundRemainingMs: 20_000,
        roundTotalDurationMs: 30_000,
        isPaused: false,
        roundToken: 3,
        isFinalizingRound: false,
        players: {
          host_PRN03: {
            id: "host_PRN03",
            nickname: "מארח",
            score: 180,
            isBot: false,
            isHost: true,
            connected: true,
            joinedMidRound: false,
            streak: 2,
            validRounds: 2,
            firstPlaceCount: 1,
            bestRarityCount: 12,
          },
          p_alice: {
            id: "p_alice",
            nickname: "אליס",
            score: 140,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 2,
            firstPlaceCount: 1,
            bestRarityCount: 25,
          },
        },
        submissions: {
          1: {
            host_PRN03: {
              playerId: "host_PRN03",
              rawName: "עתליה",
              normalizedName: "עתליה",
              submittedAt: now - 120_000,
            },
            p_alice: {
              playerId: "p_alice",
              rawName: "דוד",
              normalizedName: "דוד",
              submittedAt: now - 119_000,
            },
          },
          2: {
            host_PRN03: {
              playerId: "host_PRN03",
              rawName: "מתושלח",
              normalizedName: "מתושלח",
              submittedAt: now - 60_000,
            },
          },
          3: {
            host_PRN03: {
              playerId: "host_PRN03",
              rawName: "עמרי",
              normalizedName: "עמרי",
              submittedAt: now - 2_000,
            },
            p_alice: {
              playerId: "p_alice",
              rawName: "יואב",
              normalizedName: "יואב",
              submittedAt: now - 1_000,
            },
          },
        },
        submittedPlayerIds: ["host_PRN03", "p_alice"],
        roundResults: {
          1: [
            {
              playerId: "host_PRN03",
              nickname: "מארח",
              submittedName: "עתליה",
              canonicalName: "עתליה",
              status: "valid",
              count: 615,
              basePoints: 90,
              rarityBonus: 10,
              points: 100,
              rarityTier: "rare",
              rarityPct: 0.01,
              source: "local_db",
              rank: 1,
            },
          ],
          2: [
            {
              playerId: "host_PRN03",
              nickname: "מארח",
              submittedName: "מתושלח",
              canonicalName: "מתושלח",
              status: "valid",
              count: 5,
              basePoints: 90,
              rarityBonus: 10,
              points: 100,
              rarityTier: "legendary",
              rarityPct: 0.0001,
              source: "local_db",
              rank: 1,
            },
          ],
          3: [
            {
              playerId: "p_alice",
              nickname: "אליס",
              submittedName: "יואב",
              canonicalName: "יואב",
              status: "valid",
              count: 1500,
              basePoints: 80,
              rarityBonus: 0,
              points: 80,
              rarityTier: "rare",
              rarityPct: 0.05,
              source: "local_db",
              rank: 2,
            },
          ],
          4: [
            {
              playerId: "p_alice",
              nickname: "אליס",
              submittedName: "דוד",
              canonicalName: "דוד",
              status: "valid",
              count: 85000,
              basePoints: 50,
              rarityBonus: 0,
              points: 50,
              rarityTier: "mainstream",
              rarityPct: 0.5,
              source: "local_db",
              rank: 1,
            },
          ],
        },
        rarestOverall: {
          name: "מתושלח",
          count: 5,
          playerId: "host_PRN03",
          nickname: "מארח",
          round: 2,
        },
        mostCommonOverall: null,
        mostConsistentPlayer: null,
        totalDuplicateCollisions: 0,
        version: 12,
        updatedAt: now,
      };

      saveHostSession({
        roomCode: "PRN03",
        relayHostToken: "host_tok_prn",
        hostNickname: "מארח",
        localPlayerId: "host_PRN03",
        room,
        savedAt: now,
      });

      const loaded = loadHostSession();
      expect(loaded).not.toBeNull();
      expect(Object.keys(loaded!.room.submissions)).toEqual(["3"]);
      expect(loaded!.room.submissions[1]).toBeUndefined();
      expect(loaded!.room.submissions[2]).toBeUndefined();
      expect(loaded!.room.submissions[3]?.["host_PRN03"]?.rawName).toBe("עמרי");
      expect(loaded!.room.submissions[3]?.["p_alice"]?.rawName).toBe("יואב");

      // Completed roundResults up to room.round are preserved; out-of-range rounds are dropped
      expect(Object.keys(loaded!.room.roundResults)).toEqual(["1", "2", "3"]);
      expect(loaded!.room.roundResults[1]?.[0]?.submittedName).toBe("עתליה");
      expect(loaded!.room.roundResults[2]?.[0]?.submittedName).toBe("מתושלח");
      expect(loaded!.room.roundResults[3]?.[0]?.submittedName).toBe("יואב");
      expect(loaded!.room.roundResults[4]).toBeUndefined();

      // Caller's in-memory RoomState history remains completely unmutated
      expect(Object.keys(room.submissions)).toEqual(["1", "2", "3"]);
      expect(Object.keys(room.roundResults)).toEqual(["1", "2", "3", "4"]);
      expect(room.submissions[1]?.["host_PRN03"]?.rawName).toBe("עתליה");
      expect(room.roundResults[2]?.[0]?.submittedName).toBe("מתושלח");

      // QuotaExceededError fallback retries with only active room.round in roundResults
      clearHostSession();
      const originalSetItem = Storage.prototype.setItem;
      let attempts = 0;
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        attempts += 1;
        if (attempts === 1) {
          throw new DOMException("Storage quota exceeded", "QuotaExceededError");
        }
        return originalSetItem.call(this, key, value);
      });

      try {
        saveHostSession({
          roomCode: "PRN03",
          relayHostToken: "host_tok_prn",
          hostNickname: "מארח",
          localPlayerId: "host_PRN03",
          room,
          savedAt: now,
        });
      } finally {
        setItemSpy.mockRestore();
      }

      expect(attempts).toBe(2);
      const loadedFallback = loadHostSession();
      expect(loadedFallback).not.toBeNull();
      expect(Object.keys(loadedFallback!.room.roundResults)).toEqual(["3"]);
      expect(loadedFallback!.room.roundResults[1]).toBeUndefined();
      expect(loadedFallback!.room.roundResults[2]).toBeUndefined();
      expect(loadedFallback!.room.roundResults[3]?.[0]?.submittedName).toBe("יואב");
      expect(Object.keys(room.roundResults)).toEqual(["1", "2", "3", "4"]);
      clearHostSession();
    });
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

      localStorage.setItem(
        PLAYER_AVATAR_STORAGE_KEY,
        JSON.stringify({ emoji: "💩", color: "pink" }),
      );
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

    it("recovers via reconnect() after 5 PeerJS signaling reconnect failures without changing roomCode", () => {
      vi.useFakeTimers();
      const net = new MockPeerNetwork();
      net.autoOpen = false;
      const createdPeers: Array<{ id: string; peer: MockPeer; reconnectCalls: number }> = [];
      const statuses: Array<[PeerStatus, string]> = [];

      const host = createHostTransport(
        {
          onPeerStatusChange: (status, code) => statuses.push([status, code]),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: (id) => {
            const peer = net.createPeer(id);
            const entry = { id: peer.id, peer, reconnectCalls: 0 };
            peer.reconnect = () => {
              entry.reconnectCalls += 1;
            };
            createdPeers.push(entry);
            return peer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          maxHostReconnectAttempts: 5,
          hostReconnectBaseDelayMs: 100,
        },
      );

      host.start("PEER5");
      expect(createdPeers).toHaveLength(1);
      const firstPeer = createdPeers[0]!.peer;
      firstPeer.emit("open", firstPeer.id);
      expect(host.status).toBe("ready");

      // Exhaust all 5 PeerJS signaling reconnect attempts -> 6th disconnect enters offline
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        firstPeer.emit("disconnected");
        expect(host.status).toBe("reconnecting");
        vi.advanceTimersByTime(10_000);
      }
      expect(createdPeers[0]!.reconnectCalls).toBe(5);

      firstPeer.emit("disconnected");
      expect(host.status).toBe("offline");

      // Manual reconnect resets hostReconnectAttempts, re-initializes PeerJS with the same room code, and restores ready
      statuses.length = 0;
      host.reconnect();
      expect(host.status).toBe("reconnecting");
      expect(createdPeers).toHaveLength(2);
      expect(createdPeers[1]!.id).toBe(peerIdForRoom("PEER5"));
      expect(firstPeer.destroyed).toBe(true);

      const secondPeer = createdPeers[1]!.peer;
      secondPeer.emit("open", secondPeer.id);
      expect(host.status).toBe("ready");
      expect(host.roomCode).toBe("PEER5");
      expect(statuses).toEqual([
        ["reconnecting", "PEER5"],
        ["ready", "PEER5"],
      ]);

      // Confirm hostReconnectAttempts was reset: a subsequent disconnect enters reconnecting instead of offline
      secondPeer.emit("disconnected");
      expect(host.status).toBe("reconnecting");
      expect(createdPeers[1]!.reconnectCalls).toBe(1);

      host.dispose();
    });
  });

  describe("spectator mode transport capacity & write blocking", () => {
    it("allows up to MAX_SPECTATORS_PER_ROOM spectators alongside MAX_PLAYERS_PER_ROOM players and ignores spectator writes", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const onClientUpdateAvatar = vi.fn();
      const onClientJoin = vi.fn(
        (
          _id: string,
          nick: string,
          _isRejoin: boolean,
          _avatar?: unknown,
          asSpectator?: boolean,
        ) => ({
          accepted: true,
          assignedNickname: nick,
          role: (asSpectator ? "spectator" : "player") as "player" | "spectator",
        }),
      );

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSubmit,
          onClientUpdateAvatar,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          relayFetch: null,
        },
      );

      host.start("SPC40");
      await Promise.resolve();
      const hostPeer = peerNet.getPeer(peerIdForRoom("SPC40"))!;
      expect(hostPeer).toBeDefined();

      // 1. Bind MAX_PLAYERS_PER_ROOM (24) players
      for (let i = 1; i <= MAX_PLAYERS_PER_ROOM; i += 1) {
        const conn = new MockDataConnection(`peer-p-${i}`);
        hostPeer.emit("connection", conn);
        conn.simulateOpen();
        conn.simulateData({ type: "JOIN", playerId: `p_${i}`, nickname: `Player ${i}` });
        const ack = conn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
        expect(ack.accepted).toBe(true);
        expect(ack.role).toBe("player");
      }

      // 2. 25th player JOIN is rejected with canSpectate: true
      const overflowPlayerConn = new MockDataConnection("peer-p-25");
      hostPeer.emit("connection", overflowPlayerConn);
      overflowPlayerConn.simulateOpen();
      overflowPlayerConn.simulateData({
        type: "JOIN",
        playerId: "p_25",
        nickname: "Overflow",
      });
      expect(overflowPlayerConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "p_25",
        accepted: false,
        canSpectate: true,
        spectatorCount: 0,
      });
      overflowPlayerConn.close();

      // 3. Bind MAX_SPECTATORS_PER_ROOM (16) spectators (total 40 bound peers)
      let firstSpecToken = "";
      let firstSpecConn: MockDataConnection | null = null;
      for (let s = 1; s <= MAX_SPECTATORS_PER_ROOM; s += 1) {
        const conn = new MockDataConnection(`peer-s-${s}`);
        hostPeer.emit("connection", conn);
        conn.simulateOpen();
        conn.simulateData({
          type: "JOIN",
          playerId: `spec_${s}`,
          nickname: `Spectator ${s}`,
          asSpectator: true,
        });
        const ack = conn.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
        expect(ack.accepted).toBe(true);
        expect(ack.role).toBe("spectator");
        if (s === 1) {
          firstSpecToken = ack.reconnectToken!;
          firstSpecConn = conn;
        }
      }

      // 4. Spectator SUBMIT_GUESS and UPDATE_AVATAR messages are silently ignored
      firstSpecConn!.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "spec_1",
        round: 1,
        guess: "דוד",
      });
      firstSpecConn!.simulateData({
        type: "UPDATE_AVATAR",
        playerId: "spec_1",
        avatarEmoji: "🚀",
        avatarColor: "cyan",
      });
      expect(onClientSubmit).not.toHaveBeenCalled();
      expect(onClientUpdateAvatar).not.toHaveBeenCalled();

      // 5. 17th spectator (41st total peer) is rejected with canSpectate: false
      const overflowSpecConn = new MockDataConnection("peer-s-17");
      hostPeer.emit("connection", overflowSpecConn);
      overflowSpecConn.simulateOpen();
      overflowSpecConn.simulateData({
        type: "JOIN",
        playerId: "spec_17",
        nickname: "Overflow Spec",
        asSpectator: true,
      });
      expect(overflowSpecConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "spec_17",
        accepted: false,
        canSpectate: false,
      });
      overflowSpecConn.close();

      // 6. Existing spectator can still REJOIN with valid reconnectToken even when full
      const rejoinSpecConn = new MockDataConnection("peer-s-1-rejoin");
      hostPeer.emit("connection", rejoinSpecConn);
      rejoinSpecConn.simulateOpen();
      rejoinSpecConn.simulateData({
        type: "REJOIN",
        playerId: "spec_1",
        nickname: "Spectator 1",
        reconnectToken: firstSpecToken,
        asSpectator: true,
      });
      expect(rejoinSpecConn.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        playerId: "spec_1",
        accepted: true,
        role: "spectator",
      });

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

  describe("PeerJS per-connection rate limiting, strike disconnects & payload size/key checks", () => {
    it("isValidClientMessage rejects unknown extra properties, prototype keys, and non-plain objects while preserving valid optional fields", () => {
      // Valid messages with optional fields still pass
      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "player_1",
          nickname: "נועה",
          avatarEmoji: "🦊",
          avatarColor: "indigo",
          asSpectator: false,
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "player_1",
          nickname: "נועה",
          reconnectToken: "a".repeat(64),
          avatarEmoji: "🦊",
          avatarColor: "indigo",
          asSpectator: true,
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "PING",
          playerId: "player_1",
          ts: 12345,
        }),
      ).toBe(true);

      // Extra properties on every message type are rejected
      expect(
        isValidClientMessage({
          type: "PING",
          playerId: "player_1",
          ts: 999999,
          extraPadding: "A".repeat(262_144),
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "JOIN",
          playerId: "player_1",
          nickname: "נועה",
          isAdmin: true,
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "REJOIN",
          playerId: "player_1",
          extra: "bad",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SUBMIT_GUESS",
          playerId: "player_1",
          round: 1,
          guess: "נועם",
          bonus: 1000,
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "LEAVE",
          playerId: "player_1",
          reason: "extra",
        }),
      ).toBe(false);

      // Prototype pollution own-key and non-plain objects are rejected
      const protoPolluted = JSON.parse(
        '{"type":"PING","playerId":"player_1","ts":1,"__proto__":{"polluted":true}}',
      );
      expect(isValidClientMessage(protoPolluted)).toBe(false);
      expect(isValidClientMessage(new Date())).toBe(false);
      expect(isValidClientMessage(new Map())).toBe(false);
      expect(isValidClientMessage([])).toBe(false);
      expect(isValidClientMessage(null)).toBe(false);
    });

    it("disconnects unauthenticated PeerJS connections after invalid-message burst with bounded replies", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RLIM1");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM1"))!;
      const unauthConn = new MockDataConnection("attacker-unauth");
      hostPeer.emit("connection", unauthConn);
      unauthConn.simulateOpen();

      for (let i = 0; i < 250; i += 1) {
        unauthConn.emit("data", { type: "NOT_A_VALID_TYPE", seq: i });
      }

      expect(unauthConn.closed).toBe(true);
      expect(unauthConn.sent.length).toBe(5);
      expect(
        unauthConn.sent
          .slice(0, 4)
          .every((m) => (m as { code?: string }).code === "INVALID_MESSAGE"),
      ).toBe(true);
      expect(unauthConn.sent.at(-1)).toMatchObject({
        type: "ERROR",
        code: "TOO_MANY_INVALID_MESSAGES",
      });

      host.dispose();
    });

    it("disconnects unauthenticated PeerJS connections exceeding the unauth message rate window", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RLIM2");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM2"))!;
      const unauthConn = new MockDataConnection("attacker-unauth-valid");
      hostPeer.emit("connection", unauthConn);
      unauthConn.simulateOpen();

      // Send valid-schema PINGs without authenticating -> hits 10/5s unauth rate limit on 11th
      for (let i = 0; i < 50; i += 1) {
        unauthConn.emit("data", { type: "PING", playerId: "player_1", ts: i });
      }

      expect(unauthConn.closed).toBe(true);
      expect(unauthConn.sent.length).toBe(11);
      expect(unauthConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });

      host.dispose();
    });

    it("disconnects authenticated PeerJS connections flooding PING or SUBMIT_GUESS well below 100 messages", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const onPeerDisconnected = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit,
          onClientLeave: vi.fn(),
          onPeerDisconnected,
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RLIM3");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM3"))!;

      // 1. Authenticated PING flood
      const pingFloodConn = new MockDataConnection("peer-ping-flood");
      hostPeer.emit("connection", pingFloodConn);
      pingFloodConn.simulateOpen();
      pingFloodConn.simulateData({ type: "JOIN", playerId: "player_1", nickname: "נועה" });
      expect(pingFloodConn.sent[0]).toMatchObject({ type: "JOIN_ACK", accepted: true });
      pingFloodConn.sent.length = 0;

      for (let i = 0; i < 250; i += 1) {
        pingFloodConn.emit("data", { type: "PING", playerId: "player_1", ts: i });
      }

      const pongCount = pingFloodConn.sent.filter(
        (m) => (m as { type?: string }).type === "PONG",
      ).length;
      expect(pingFloodConn.closed).toBe(true);
      expect(pongCount).toBeGreaterThan(0);
      expect(pongCount).toBeLessThan(100);
      expect(pingFloodConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });
      expect(onPeerDisconnected).toHaveBeenCalledWith("player_1");

      // 2. Authenticated SUBMIT_GUESS flood
      const guessFloodConn = new MockDataConnection("peer-guess-flood");
      hostPeer.emit("connection", guessFloodConn);
      guessFloodConn.simulateOpen();
      guessFloodConn.simulateData({ type: "JOIN", playerId: "player_2", nickname: "דני" });
      expect(guessFloodConn.sent[0]).toMatchObject({ type: "JOIN_ACK", accepted: true });
      guessFloodConn.sent.length = 0;

      for (let i = 0; i < 250; i += 1) {
        guessFloodConn.emit("data", {
          type: "SUBMIT_GUESS",
          playerId: "player_2",
          round: 1,
          guess: "Noam",
        });
      }

      expect(guessFloodConn.closed).toBe(true);
      expect(onClientSubmit.mock.calls.length).toBeGreaterThan(0);
      expect(onClientSubmit.mock.calls.length).toBeLessThan(100);
      expect(guessFloodConn.sent.at(-1)).toMatchObject({ type: "ERROR", code: "RATE_LIMITED" });
      expect(onPeerDisconnected).toHaveBeenCalledWith("player_2");

      host.dispose();
    });

    it("rejects oversized (256 KiB), extra-property, >8-key, and circular payloads without PONG and closes after strike limit", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RLIM4");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM4"))!;
      const authConn = new MockDataConnection("peer-oversized");
      hostPeer.emit("connection", authConn);
      authConn.simulateOpen();
      authConn.simulateData({ type: "JOIN", playerId: "player_1", nickname: "נועה" });
      authConn.sent.length = 0;

      // 1. 256 KiB extra-property PING
      authConn.emit("data", {
        type: "PING",
        playerId: "player_1",
        ts: 999999,
        extraPadding: "A".repeat(262_144),
      });
      // 2. Small extra-property PING
      authConn.emit("data", {
        type: "PING",
        playerId: "player_1",
        ts: 1000000,
        sneaky: true,
      });
      // 3. > 8 keys object
      authConn.emit("data", {
        type: "PING",
        playerId: "player_1",
        ts: 1,
        k1: 1,
        k2: 2,
        k3: 3,
        k4: 4,
        k5: 5,
        k6: 6,
      });
      // 4. Circular object
      const circular: Record<string, unknown> = { type: "PING", playerId: "player_1", ts: 2 };
      circular["self"] = circular;
      authConn.emit("data", circular);

      expect(authConn.closed).toBe(false);
      expect(authConn.sent.filter((m) => (m as { type?: string }).type === "PONG")).toHaveLength(0);
      expect(authConn.sent).toHaveLength(4);
      expect(authConn.sent.every((m) => (m as { code?: string }).code === "INVALID_MESSAGE")).toBe(
        true,
      );

      // 5th invalid message triggers strike disconnect
      authConn.emit("data", { type: "PING", playerId: "player_1", ts: 3, extra: "strike5" });
      expect(authConn.closed).toBe(true);
      expect(authConn.sent.at(-1)).toMatchObject({
        type: "ERROR",
        code: "TOO_MANY_INVALID_MESSAGES",
      });

      host.dispose();
    });

    it("allows normal gameplay and reconnect bursts across sliding windows without throttling", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSubmit = vi.fn();
      const onClientUpdateAvatar = vi.fn();
      const onClientUpdateNickname = vi.fn();
      const onClientReaction = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: () => ({ accepted: true }),
          onClientUpdateAvatar,
          onClientUpdateNickname,
          onClientSubmit,
          onClientReaction,
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RLIM5");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("RLIM5"))!;
      const conn1 = new MockDataConnection("peer-legit-1");
      hostPeer.emit("connection", conn1);
      conn1.simulateOpen();
      conn1.simulateData({
        type: "JOIN",
        playerId: "player_legit",
        nickname: "נועה",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
      });
      const joinAck = conn1.sent[0] as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(joinAck.accepted).toBe(true);
      const token = joinAck.reconnectToken!;

      // Simulate reconnect burst: REJOIN + immediate PING + UPDATE_AVATAR + UPDATE_NICKNAME + SUBMIT_GUESS
      const conn2 = new MockDataConnection("peer-legit-2");
      hostPeer.emit("connection", conn2);
      conn2.simulateOpen();
      conn2.simulateData({
        type: "REJOIN",
        playerId: "player_legit",
        nickname: "נועה",
        reconnectToken: token,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
      });
      conn2.simulateData({ type: "PING", playerId: "player_legit", ts: 100 });
      conn2.simulateData({
        type: "UPDATE_AVATAR",
        playerId: "player_legit",
        avatarEmoji: "🦉",
        avatarColor: "sky",
      });
      conn2.simulateData({
        type: "UPDATE_NICKNAME",
        playerId: "player_legit",
        nickname: "שירה",
      });
      conn2.simulateData({
        type: "SUBMIT_GUESS",
        playerId: "player_legit",
        round: 1,
        guess: "נועם",
      });

      expect(conn2.closed).toBe(false);
      expect(onClientUpdateAvatar).toHaveBeenCalledTimes(1);
      expect(onClientUpdateNickname).toHaveBeenCalledTimes(1);
      expect(onClientSubmit).toHaveBeenCalledTimes(1);
      expect(conn2.sent.some((m) => (m as { type?: string }).type === "PONG")).toBe(true);

      // Steady PINGs every 5 seconds for 50 rounds (50 > 30 window cap, spread across windows)
      for (let i = 0; i < 50; i += 1) {
        vi.advanceTimersByTime(5_000);
        conn2.simulateData({ type: "PING", playerId: "player_legit", ts: 1000 + i });
      }
      expect(conn2.closed).toBe(false);
      const pongs = conn2.sent.filter((m) => (m as { type?: string }).type === "PONG");
      expect(pongs.length).toBe(51);

      host.dispose();
    });
  });

  describe("Daily Challenge stateless deep-link URLs", () => {
    it("builds valid IL and US Daily Challenge deep links with optional challenger nickname", () => {
      const withName = buildDailyChallengeUrl("https://namesis.app/?foo=bar#hash", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 4250,
        challengerName: "נועה",
      });
      expect(withName).toBe(
        "https://namesis.app/?daily=2026-03-15&c=IL&target=4250&by=%D7%A0%D7%95%D7%A2%D7%94",
      );

      const withoutName = buildDailyChallengeUrl("https://namesis.app/play/", {
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 0,
      });
      expect(withoutName).toBe("https://namesis.app/play?daily=2026-03-15&c=US&target=0");

      const truncatedName = buildDailyChallengeUrl("https://namesis.app/", {
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 500,
        challengerName: "  Very   Long   Challenger   Nickname  ",
      });
      expect(extractDailyChallengeFromUrl(truncatedName ?? "")).toEqual({
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 500,
        challengerName: "Very Long Challeng",
      });

      // Mismatch-only lang parameter emission and social preview parity
      const ilEnDaily = buildDailyChallengeUrl("https://namesis.netlify.app/", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 420,
        locale: "en",
      });
      expect(ilEnDaily).toBe(
        "https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420&lang=en",
      );
      expect(extractLocaleFromUrl(ilEnDaily!)).toBe("en");
      expect(
        buildSocialPreviewMetadata(new URL(ilEnDaily!).searchParams, "https://namesis.netlify.app")
          ?.ogLocale,
      ).toBe("en_US");

      const usHeDaily = buildDailyChallengeUrl("https://namesis.netlify.app/", {
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 420,
        locale: "he",
      });
      expect(usHeDaily).toBe(
        "https://namesis.netlify.app/?daily=2026-03-15&c=US&target=420&lang=he",
      );
      expect(extractLocaleFromUrl(usHeDaily!)).toBe("he");
      expect(
        buildSocialPreviewMetadata(new URL(usHeDaily!).searchParams, "https://namesis.netlify.app")
          ?.ogLocale,
      ).toBe("he_IL");

      // Matching pairs and invalid locales omit lang
      expect(
        buildDailyChallengeUrl("https://namesis.netlify.app/", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: 420,
          locale: "he",
        }),
      ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420");
      expect(
        buildDailyChallengeUrl("https://namesis.netlify.app/", {
          dateKey: "2026-03-15",
          country: "US",
          targetScore: 420,
          locale: "en",
        }),
      ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=US&target=420");
      expect(
        buildDailyChallengeUrl("https://namesis.netlify.app/", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: 420,
          locale: "fr",
        }),
      ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420");
    });

    it("rejects invalid dates, countries, scores, protocols, and unsafe challenger names", () => {
      expect(
        buildDailyChallengeUrl("javascript:alert(1)", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: 420,
        }),
      ).toBeNull();
      expect(
        buildDailyChallengeUrl("https://namesis.app", {
          dateKey: "2026-02-30",
          country: "IL",
          targetScore: 420,
        }),
      ).toBeNull();
      expect(
        buildDailyChallengeUrl("https://namesis.app", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: -1,
        }),
      ).toBeNull();
      expect(
        buildDailyChallengeUrl("https://namesis.app", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: MAX_DAILY_CHALLENGE_TARGET_SCORE + 1,
        }),
      ).toBeNull();
      expect(
        buildDailyChallengeUrl("https://namesis.app", {
          dateKey: "2026-03-15",
          country: "IL",
          targetScore: 12.5,
        }),
      ).toBeNull();

      // Unsafe nickname is omitted when building
      const builtWithUnsafeBy = buildDailyChallengeUrl("https://namesis.app", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 420,
        challengerName: "<script>alert(1)</script>",
      });
      expect(builtWithUnsafeBy).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420");
    });

    it("parses valid Daily Challenge query strings and full URLs while rejecting malformed/XSS inputs", () => {
      expect(
        extractDailyChallengeFromUrl("?daily=2026-03-15&c=us&target=4250&by=Noa#section"),
      ).toEqual({
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 4250,
        challengerName: "Noa",
      });

      expect(
        extractDailyChallengeFromUrl(
          "https://namesis.app/?daily=2026-03-15&c=IL&target=440&by=%D7%A0%D7%95%D7%A2%D7%94",
        ),
      ).toEqual({
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 440,
        challengerName: "נועה",
      });

      expect(extractDailyChallengeFromUrl("?daily=2026-03-15&c=IL&target=0")).toEqual({
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 0,
      });

      // Invalid protocols, dates, countries, scores, and XSS challenger names
      for (const bad of [
        "",
        "javascript:alert(1)?daily=2026-03-15&c=IL&target=420",
        "file:///index.html?daily=2026-03-15&c=IL&target=420",
        "data:text/html,?daily=2026-03-15&c=IL&target=420",
        "?daily=2026-02-29&c=IL&target=420",
        "?daily=2026-13-01&c=IL&target=420",
        "?daily=2026-03-15&c=DE&target=420",
        "?daily=2026-03-15&target=420",
        "?daily=2026-03-15&c=IL&target=-10",
        "?daily=2026-03-15&c=IL&target=12.5",
        "?daily=2026-03-15&c=IL&target=100001",
        "?daily=2026-03-15&c=IL&target=abc",
        "?daily=2026-03-15&c=IL&target=420&by=%3Cscript%3Ealert(1)%3C/script%3E",
        '?daily=2026-03-15&c=IL&target=420&by="onload=1"',
        "?daily=2026-03-15&c=IL&target=420&by=Noa%00Evil",
      ]) {
        expect(extractDailyChallengeFromUrl(bad)).toBeNull();
      }

      expect(sanitizeChallengerName(undefined)).toBeUndefined();
      expect(sanitizeChallengerName("   ")).toBeUndefined();
      expect(sanitizeChallengerName("<img src=x>")).toBeNull();
      expect(sanitizeChallengerName("נועה")).toBe("נועה");
      expect(sanitizeChallengerName("1234567890123456789012345")).toBe("123456789012345678");
      expect(sanitizeChallengerName("1234567890123456789012345")?.length).toBe(
        MAX_CHALLENGER_NAME_LENGTH,
      );
    });

    it("extractQueryParams parses valid URLs/query strings and rejects empty, malformed, and non-http(s) inputs", () => {
      expect(extractQueryParams("")).toBeNull();
      expect(extractQueryParams("   ")).toBeNull();
      expect(extractQueryParams("javascript:alert(1)?a=1")).toBeNull();
      expect(extractQueryParams("file:///index.html?a=1")).toBeNull();
      expect(extractQueryParams("data:text/html,?a=1")).toBeNull();
      expect(extractQueryParams("http://[invalid")).toBeNull();

      const fromQueryWithHash = extractQueryParams("?a=1&b=two#frag");
      expect(fromQueryWithHash?.get("a")).toBe("1");
      expect(fromQueryWithHash?.get("b")).toBe("two");

      const fromHttpsUrl = extractQueryParams("https://namesis.app/play?a=1&b=two#frag");
      expect(fromHttpsUrl?.get("a")).toBe("1");
      expect(fromHttpsUrl?.get("b")).toBe("two");

      const fromRelativePath = extractQueryParams("/play?a=1&b=two#frag");
      expect(fromRelativePath?.get("a")).toBe("1");
      expect(fromRelativePath?.get("b")).toBe("two");

      const fromBareQuery = extractQueryParams("a=1&b=two#frag");
      expect(fromBareQuery?.get("a")).toBe("1");
      expect(fromBareQuery?.get("b")).toBe("two");
    });

    it("sanitizeUrlLabel validates types, rejects unsafe characters, collapses whitespace, and caps length", () => {
      expect(sanitizeUrlLabel(null, 10)).toBeUndefined();
      expect(sanitizeUrlLabel(undefined, 10)).toBeUndefined();
      expect(sanitizeUrlLabel("", 10)).toBeUndefined();
      expect(sanitizeUrlLabel("     ", 10)).toBeUndefined();
      expect(sanitizeUrlLabel("   \t\n  ", 10)).toBeNull();

      expect(sanitizeUrlLabel(123, 10)).toBeNull();
      expect(sanitizeUrlLabel({}, 10)).toBeNull();
      expect(sanitizeUrlLabel(true, 10)).toBeNull();

      for (const unsafe of [
        "<script>",
        "a>b",
        'a"b',
        "a'b",
        "a`b",
        "a\\b",
        "a\u0000b",
        "a\u001Fb",
        "a\u007Fb",
      ]) {
        expect(sanitizeUrlLabel(unsafe, 20)).toBeNull();
      }

      expect(sanitizeUrlLabel("  Hello   World  ", 20)).toBe("Hello World");
      expect(sanitizeUrlLabel("  Hello   World  ", 5)).toBe("Hello");
      expect(sanitizeRulePresetName("123456789012345678901234567890")).toBe(
        "123456789012345678901234",
      );
      expect(sanitizeRulePresetName("123456789012345678901234567890")?.length).toBe(
        MAX_RULE_PRESET_NAME_LENGTH,
      );
    });
  });

  describe("SET_READY validation, auth, spectator ignore, lobby-only & clientTransport.setReady", () => {
    it("strictly validates SET_READY payloads in isValidClientMessage", () => {
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
          ready: true,
        }),
      ).toBe(true);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
          ready: false,
        }),
      ).toBe(true);

      // Invalid ready values (non-boolean, missing, extra keys)
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
          ready: "true",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
          ready: 1,
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "p_noa",
          ready: true,
          extra: "nope",
        }),
      ).toBe(false);

      // Invalid playerIds (reserved host_/bot_, prototype keys)
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "host_ABC12",
          ready: true,
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "bot_1",
          ready: true,
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "SET_READY",
          playerId: "__proto__",
          ready: true,
        }),
      ).toBe(false);
    });

    it("enforces bound-player auth, spectator ignore, and lobby-only phase on SET_READY", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
        (_id, nick, _rejoin, _avatar, asSpectator) => ({
          accepted: true,
          role: asSpectator ? "spectator" : "player",
          assignedNickname: nick,
        }),
      );
      const onClientSetReady = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientSetReady,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RDY01");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("RDY01"))!;

      // Unbound connection -> UNAUTHORIZED
      const connUnbound = new MockDataConnection("peer-unbound");
      hostPeer.emit("connection", connUnbound);
      connUnbound.simulateOpen();
      connUnbound.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      });
      expect(connUnbound.sent[0]).toMatchObject({ type: "ERROR", code: "UNAUTHORIZED" });
      expect(onClientSetReady).not.toHaveBeenCalled();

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
        type: "SET_READY",
        playerId: "p_other",
        ready: true,
      });
      expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "FORBIDDEN" });
      expect(onClientSetReady).not.toHaveBeenCalled();

      // Spectator SET_READY is silently ignored
      connSpec.simulateData({
        type: "SET_READY",
        playerId: "spec_1",
        ready: true,
      });
      expect(onClientSetReady).not.toHaveBeenCalled();

      // Valid SET_READY in lobby succeeds for true and false
      host.broadcast(makeTestRoom({ code: "RDY01", phase: "lobby" }), sanitizeRoomForPeer);
      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      });
      expect(onClientSetReady).toHaveBeenCalledTimes(1);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: false,
      });
      expect(onClientSetReady).toHaveBeenCalledTimes(2);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

      // Outside lobby/podium phases (input, results) -> returns READY_LOBBY_ONLY error
      host.broadcast(makeTestRoom({ code: "RDY01", phase: "input" }), sanitizeRoomForPeer);
      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      });
      expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "READY_LOBBY_ONLY" });
      expect(onClientSetReady).toHaveBeenCalledTimes(2);

      host.broadcast(makeTestRoom({ code: "RDY01", phase: "results" }), sanitizeRoomForPeer);
      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      });
      expect(connNoa.sent.at(-1)).toMatchObject({ type: "ERROR", code: "READY_LOBBY_ONLY" });
      expect(onClientSetReady).toHaveBeenCalledTimes(2);

      // Valid SET_READY in podium succeeds for true and false
      host.broadcast(makeTestRoom({ code: "RDY01", phase: "podium" }), sanitizeRoomForPeer);
      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: true,
      });
      expect(onClientSetReady).toHaveBeenCalledTimes(3);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

      connNoa.simulateData({
        type: "SET_READY",
        playerId: "p_noa",
        ready: false,
      });
      expect(onClientSetReady).toHaveBeenCalledTimes(4);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

      // Spectator SET_READY in podium is silently ignored
      connSpec.simulateData({
        type: "SET_READY",
        playerId: "spec_1",
        ready: true,
      });
      expect(onClientSetReady).toHaveBeenCalledTimes(4);

      host.dispose();
    });

    it("clientTransport.setReady sends SET_READY when connected and returns false when disconnected", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientSetReady = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSetReady,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("RDY02");
      await flushMicrotasks();

      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onJoinAck: vi.fn(),
          onRoomSync: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          localProbeTimeoutMs: 5,
        },
      );

      // Before connecting -> returns false
      expect(client.setReady?.(true)).toBe(false);

      client.connect("RDY02", "p_noa", "נועה", false);
      vi.advanceTimersByTime(50);
      await flushMicrotasks();

      expect(client.setReady?.(true)).toBe(true);
      await flushMicrotasks();
      expect(onClientSetReady).toHaveBeenCalledTimes(1);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", true);

      expect(client.setReady?.(false)).toBe(true);
      await flushMicrotasks();
      expect(onClientSetReady).toHaveBeenCalledTimes(2);
      expect(onClientSetReady).toHaveBeenLastCalledWith("p_noa", false);

      client.dispose();
      expect(client.setReady?.(true)).toBe(false);
      host.dispose();
    });
  });

  describe("CLAIM_SEAT protocol & spectator seat-claim transport flow", () => {
    it("validates CLAIM_SEAT payloads strictly via isValidClientMessage", () => {
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "spec_1",
        }),
      ).toBe(true);

      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "spec_1",
          nickname: "דנה",
          avatarEmoji: "🦊",
          avatarColor: "amber",
        }),
      ).toBe(true);

      // Extra unknown keys rejected
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "spec_1",
          nickname: "דנה",
          extra: true,
        }),
      ).toBe(false);

      // Too-short nickname or reserved playerId or invalid avatar rejected
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "spec_1",
          nickname: "א",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "host_ABC12",
          nickname: "דנה",
        }),
      ).toBe(false);
      expect(
        isValidClientMessage({
          type: "CLAIM_SEAT",
          playerId: "spec_1",
          avatarEmoji: "INVALID_EMOJI",
        }),
      ).toBe(false);
    });

    it("promotes a bound spectator to player on CLAIM_SEAT, preserves reconnectToken, upgrades boundRoles, and handles rejections safely", async () => {
      const peerNet = new MockPeerNetwork();
      const onClientJoin = vi.fn<HostTransportCallbacks["onClientJoin"]>(
        (_id, nick, _rejoin, _avatar, asSpectator) => ({
          accepted: true,
          role: asSpectator ? "spectator" : "player",
          assignedNickname: nick,
        }),
      );
      let allowClaim = true;
      const onClientClaimSeat = vi.fn<NonNullable<HostTransportCallbacks["onClientClaimSeat"]>>(
        (_id, nick) =>
          allowClaim
            ? {
                accepted: true,
                role: "player",
                assignedNickname: nick ?? "דנה",
              }
            : {
                accepted: false,
                reason: "החדר נעול על ידי המארח ולא ניתן לתפוס מושב כרגע",
              },
      );
      const onClientUpdateNickname = vi.fn();

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin,
          onClientClaimSeat,
          onClientUpdateNickname,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("CLM01");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("CLM01"))!;

      // Spectator joins
      const connSpec = new MockDataConnection("peer-spec-claim");
      hostPeer.emit("connection", connSpec);
      connSpec.simulateOpen();
      connSpec.simulateData({
        type: "JOIN",
        playerId: "spec_dana",
        nickname: "דנה",
        asSpectator: true,
      });
      const initialAck = connSpec.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
      expect(initialAck.accepted).toBe(true);
      expect(initialAck.role).toBe("spectator");
      const originalToken = initialAck.reconnectToken;
      expect(originalToken).toBeTruthy();

      // Rejected claim (e.g. locked) returns ERROR without closing the spectator connection
      allowClaim = false;
      connSpec.simulateData({
        type: "CLAIM_SEAT",
        playerId: "spec_dana",
        nickname: "דנה",
      });
      expect(connSpec.sent.at(-1)).toMatchObject({
        type: "ERROR",
        code: "CLAIM_SEAT_REJECTED",
      });
      expect(connSpec.closed).toBe(false);

      // Transitional phases (countdown, finalizing) reject with CLAIM_SEAT_REJECTED
      allowClaim = true;
      for (const blockedPhase of ["countdown", "finalizing"] as const) {
        host.broadcast(makeTestRoom({ code: "CLM01", phase: blockedPhase }), (r) => r);
        connSpec.simulateData({
          type: "CLAIM_SEAT",
          playerId: "spec_dana",
          nickname: "דנה",
        });
        expect(connSpec.sent.at(-1)).toMatchObject({
          type: "ERROR",
          code: "CLAIM_SEAT_REJECTED",
        });
      }

      // Mid-match phases (input, results, podium) allow valid CLAIM_SEAT
      for (const allowedPhase of ["input", "results", "podium"] as const) {
        const specId = `spec_${allowedPhase}`;
        const connMid = new MockDataConnection(`peer_${specId}`);
        hostPeer.emit("connection", connMid);
        connMid.simulateOpen();
        connMid.simulateData({
          type: "JOIN",
          playerId: specId,
          nickname: "צופה",
          asSpectator: true,
        });
        const midAck = connMid.sent.at(-1) as Extract<HostToClientMessage, { type: "JOIN_ACK" }>;
        expect(midAck.accepted).toBe(true);
        expect(midAck.role).toBe("spectator");

        host.broadcast(makeTestRoom({ code: "CLM01", phase: allowedPhase }), (r) => r);
        connMid.simulateData({
          type: "CLAIM_SEAT",
          playerId: specId,
          nickname: `דנה_${allowedPhase}`,
        });
        expect(connMid.sent.at(-1)).toMatchObject({
          type: "JOIN_ACK",
          playerId: specId,
          accepted: true,
          role: "player",
          assignedNickname: `דנה_${allowedPhase}`,
          reconnectToken: midAck.reconnectToken,
        });
      }

      // Back to lobby -> valid CLAIM_SEAT promotes spectator and preserves reconnectToken
      const lobbyRoom = makeTestRoom({ code: "CLM01", phase: "lobby" });
      host.broadcast(lobbyRoom, (r) => r);
      connSpec.simulateData({
        type: "CLAIM_SEAT",
        playerId: "spec_dana",
        nickname: "דנה המלכה",
        avatarEmoji: "🦊",
        avatarColor: "amber",
      });
      const promotedAck = connSpec.sent.at(-1) as Extract<
        HostToClientMessage,
        { type: "JOIN_ACK" }
      >;
      expect(promotedAck).toMatchObject({
        type: "JOIN_ACK",
        playerId: "spec_dana",
        accepted: true,
        role: "player",
        assignedNickname: "דנה המלכה",
        reconnectToken: originalToken,
      });

      // Bound role is now "player": UPDATE_NICKNAME succeeds and a duplicate CLAIM_SEAT returns INVALID_ROLE
      connSpec.simulateData({
        type: "UPDATE_NICKNAME",
        playerId: "spec_dana",
        nickname: "דנה2",
      });
      expect(onClientUpdateNickname).toHaveBeenCalledWith("spec_dana", "דנה2");

      connSpec.simulateData({
        type: "CLAIM_SEAT",
        playerId: "spec_dana",
      });
      expect(connSpec.sent.at(-1)).toMatchObject({
        type: "ERROR",
        code: "INVALID_ROLE",
      });

      host.dispose();
    });

    it("sends CLAIM_SEAT via ClientTransport.claimSeat over local BroadcastChannel and updates role on JOIN_ACK", async () => {
      const hub = new MockBroadcastChannelHub();
      const onClientClaimSeat = vi.fn<NonNullable<HostTransportCallbacks["onClientClaimSeat"]>>(
        (_id, nick) => ({
          accepted: true,
          role: "player",
          assignedNickname: nick ?? "דנה",
        }),
      );
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick, _rejoin, _avatar, asSpectator) => ({
            accepted: true,
            role: asSpectator ? "spectator" : "player",
            assignedNickname: nick,
          }),
          onClientClaimSeat,
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: new MockPeerNetwork().createPeer,
          broadcastChannelFactory: hub.create,
        },
      );
      host.start("CLM02");

      const joinAcks: Array<Extract<HostToClientMessage, { type: "JOIN_ACK" }>> = [];
      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: (ack) => joinAcks.push(ack),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: new MockPeerNetwork().createPeer,
          broadcastChannelFactory: hub.create,
        },
      );

      client.connect("CLM02", "spec_local", "דנה", false, undefined, undefined, true);
      await flushMicrotasks();
      expect(joinAcks).toHaveLength(1);
      expect(joinAcks[0]?.role).toBe("spectator");

      // Invalid short nickname returns false without sending
      expect(client.claimSeat?.("א")).toBe(false);
      expect(onClientClaimSeat).not.toHaveBeenCalled();

      // Valid claimSeat sends CLAIM_SEAT and receives JOIN_ACK with role: "player"
      expect(client.claimSeat?.("דנה", { emoji: "🦊", color: "amber" })).toBe(true);
      await flushMicrotasks();
      expect(onClientClaimSeat).toHaveBeenCalledWith("spec_local", "דנה", {
        emoji: "🦊",
        color: "amber",
      });
      expect(joinAcks).toHaveLength(2);
      expect(joinAcks[1]).toMatchObject({
        accepted: true,
        role: "player",
        assignedNickname: "דנה",
        reconnectToken: joinAcks[0]?.reconnectToken,
      });

      client.dispose();
      host.dispose();
    });
  });

  describe("Structured wire reasonCode & error codes (i18n wire protocol)", () => {
    it("isValidHostMessage validates optional JOIN_ACK and KICKED reasonCode strictly", () => {
      // Valid JOIN_ACK with and without reasonCode
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_1",
          accepted: false,
          reason: "Room is locked",
          reasonCode: "ROOM_LOCKED",
          canSpectate: true,
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_1",
          accepted: false,
          reason: "Legacy host message without reasonCode",
        }),
      ).toBe(true);
      expect(
        isValidHostMessage({
          type: "JOIN_ACK",
          playerId: "p_1",
          accepted: false,
          reasonCode: "FUTURE_REASON_CODE_V2",
        }),
      ).toBe(true);

      // Valid KICKED with and without reasonCode
      expect(
        isValidHostMessage({
          type: "KICKED",
          playerId: "p_1",
          reason: "Removed by host",
          reasonCode: "HOST_KICKED",
        }),
      ).toBe(true);
      expect(isValidHostMessage({ type: "KICKED", playerId: "p_1", reason: "Legacy kick" })).toBe(
        true,
      );

      // Malformed reasonCode values must be rejected
      const badCodes: unknown[] = [
        "",
        "A",
        "room_locked",
        "ROOM LOCKED",
        "ROOM-LOCKED",
        "123_CODE",
        "__proto__",
        "constructor",
        "<script>alert(1)</script>",
        "A".repeat(65),
        42,
        null,
        {},
      ];
      for (const bad of badCodes) {
        expect(
          isValidHostMessage({
            type: "JOIN_ACK",
            playerId: "p_1",
            accepted: false,
            reasonCode: bad,
          }),
        ).toBe(false);
        expect(
          isValidHostMessage({
            type: "KICKED",
            playerId: "p_1",
            reasonCode: bad,
          }),
        ).toBe(false);
      }
    });

    it("hostTransport emits structured reasonCode on rejections and kickPeer, and clientTransport forwards it", async () => {
      const peerNet = new MockPeerNetwork();
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (id, nick) => {
            if (id === "p_locked") {
              return {
                accepted: false,
                reasonCode: "ROOM_LOCKED",
                reason: "Room locked",
                canSpectate: true,
              };
            }
            return { accepted: true, assignedNickname: nick };
          },
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );

      host.start("WRC01");
      await flushMicrotasks();
      const hostPeer = peerNet.getPeer(peerIdForRoom("WRC01"))!;

      // 1. Callback rejection forwards reasonCode and canSpectate
      const connLocked = new MockDataConnection("peer-locked");
      hostPeer.emit("connection", connLocked);
      connLocked.simulateOpen();
      connLocked.simulateData({ type: "JOIN", playerId: "p_locked", nickname: "Dan" });
      expect(connLocked.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        accepted: false,
        reasonCode: "ROOM_LOCKED",
        canSpectate: true,
      });

      // 2. Invalid rejoin token emits INVALID_REJOIN
      const connRejoin = new MockDataConnection("peer-rejoin");
      hostPeer.emit("connection", connRejoin);
      connRejoin.simulateOpen();
      connRejoin.simulateData({
        type: "REJOIN",
        playerId: "p_unknown",
        nickname: "Dan",
        reconnectToken: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
      });
      expect(connRejoin.sent.at(-1)).toMatchObject({
        type: "JOIN_ACK",
        accepted: false,
        reasonCode: "INVALID_REJOIN",
      });

      // 3. kickPeer emits KICKED with HOST_KICKED and client receives (reason, reasonCode)
      const onKicked = vi.fn();
      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked,
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          localProbeTimeoutMs: 5,
        },
      );
      client.connect("WRC01", "p_victim", "Maya");
      vi.advanceTimersByTime(50);
      await flushMicrotasks();

      host.kickPeer("p_victim", "Removed by host", "HOST_KICKED");
      await flushMicrotasks();
      expect(onKicked).toHaveBeenCalledWith("Removed by host", "HOST_KICKED");

      client.dispose();
      host.dispose();
    });

    it("clientTransport emits typed ClientTransportErrorCode with zero Hebrew strings", async () => {
      const onError = vi.fn();
      const client = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError,
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: new MockPeerNetwork().createPeer,
          broadcastChannelFactory: () => null,
          localProbeTimeoutMs: 5,
        },
      );

      // Invalid room code emits INVALID_ROOM_CODE with zero Hebrew
      client.connect("!!!", "p_1", "Noa");
      expect(onError).toHaveBeenCalledWith("INVALID_ROOM_CODE", expect.any(String));
      expect(String(onError.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);

      client.dispose();

      // Pre-join HTTP 410 ROOM_CLOSED emits typed ROOM_CLOSED with zero Hebrew
      const onClosedError = vi.fn();
      const closedClient = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: onClosedError,
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: new MockPeerNetwork().createPeer,
          broadcastChannelFactory: () => null,
          relayFetch: async () =>
            new Response(JSON.stringify({ ok: false, error: "ROOM_CLOSED" }), {
              status: 410,
              headers: { "Content-Type": "application/json" },
            }),
          localProbeTimeoutMs: 5,
        },
      );
      closedClient.connect("CL410", "p_2", "Maya");
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();
      expect(onClosedError).toHaveBeenCalledWith("ROOM_CLOSED", expect.any(String));
      expect(String(onClosedError.mock.calls[0]?.[1] ?? "")).not.toMatch(/[\u0590-\u05FF]/);

      closedClient.dispose();
    });

    it("storage saveHostSession/loadHostSession does not inject hardcoded Hebrew fallback nickname", () => {
      const room = makeTestRoom({ code: "STR01" });
      saveHostSession({
        roomCode: "STR01",
        room,
        hostNickname: "   ",
        localPlayerId: "host_STR01",
        relayHostToken: "tok_host_12345678",
        savedAt: Date.now(),
      });
      const loaded = loadHostSession();
      expect(loaded).not.toBeNull();
      expect(loaded?.hostNickname).toBe("");
      expect(loaded?.hostNickname).not.toMatch(/[\u0590-\u05FF]/);
      clearHostSession();
    });
  });

  describe("Transport diagnostic bus & PeerJS telemetry", () => {
    it("evicts oldest events at capacity, returns frozen snapshots, isolates throwing sinks, and clears on clear()", () => {
      const forwarded: TransportDiagnosticEvent[] = [];
      let shouldThrow = false;
      const bus = createTransportDiagnosticBus((ev) => {
        if (shouldThrow) {
          throw new Error("sink boom");
        }
        forwarded.push(ev);
      }, 3);

      for (let i = 1; i <= 5; i += 1) {
        shouldThrow = i === 4;
        bus.emit({
          ts: 1000 + i,
          role: "client",
          mode: "peer",
          hasRoomCode: true,
          roomIdHash: "r_deadbeef12345678",
          kind: "heartbeat_rtt",
          rttMs: i * 10,
        });
      }

      const snap = bus.snapshot();
      expect(snap).toHaveLength(3);
      expect(Object.isFrozen(snap)).toBe(true);
      expect(Object.isFrozen(snap[0])).toBe(true);
      expect(snap.map((e) => (e.kind === "heartbeat_rtt" ? e.rttMs : -1))).toEqual([30, 40, 50]);
      // Event 4 threw in the sink, so forwarded received 1,2,3,5 without crashing emit
      expect(forwarded).toHaveLength(4);

      bus.clear();
      expect(bus.snapshot()).toHaveLength(0);
    });

    it("client captures conn.on('error'), peer-unavailable retries, connect timeouts, heartbeat RTT, reconnect backoff, and offline without leaking secrets", async () => {
      const peerNet = new MockPeerNetwork();
      const room = makeTestRoom({ code: "PRV99" });
      const sinkEvents: TransportDiagnosticEvent[] = [];

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
        },
      );
      host.start("PRV99");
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
          localProbeTimeoutMs: 5,
          heartbeatIntervalMs: 100,
          heartbeatTimeoutMs: 500,
          maxReconnectAttempts: 2,
          reconnectBaseDelayMs: 50,
          onDiagnostic: (ev) => {
            sinkEvents.push(ev);
          },
        },
      );

      const secretNickname = "SecretNick42";
      client.connect("PRV99", "p_secret", secretNickname);
      vi.advanceTimersByTime(20);
      await flushMicrotasks();
      expect(client.status).toBe("ready");

      // 1. Trigger heartbeat PING/PONG to record heartbeat_rtt
      vi.advanceTimersByTime(110);
      await flushMicrotasks();
      expect(client.getDiagnostics?.().some((e) => e.kind === "heartbeat_rtt")).toBe(true);

      // 2. Trigger conn.on("error") with a PeerErrorLike containing sensitive room code in message
      const clientPeers = peerNet.createdPeers.filter((p) => p.id !== peerIdForRoom("PRV99"));
      const activeClientConn = clientPeers.at(-1)?.connections.at(-1);
      expect(activeClientConn).toBeDefined();
      activeClientConn!.simulateError({
        type: "webrtc",
        message: "Failed connecting to namesis-PRV99 for SecretNick42",
      });
      await flushMicrotasks();

      const afterConnErr = client.getDiagnostics?.() ?? [];
      expect(afterConnErr).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "client",
          mode: "peer",
          source: "connection",
          peerErrorType: "webrtc",
        }),
      );
      expect(afterConnErr).toContainEqual(
        expect.objectContaining({
          kind: "reconnect_attempt",
          role: "client",
          mode: "peer",
          attempt: 1,
          maxAttempts: 2,
          delayMs: 50,
        }),
      );

      // Exhaust remaining reconnect attempts by failing subsequent peers
      host.dispose();
      vi.advanceTimersByTime(60);
      await flushMicrotasks();
      // peer-unavailable after hasJoinedOnce triggers reconnect attempt 2
      vi.advanceTimersByTime(120);
      await flushMicrotasks();
      // Attempt 2 fails -> terminal offline
      vi.advanceTimersByTime(200);
      await flushMicrotasks();

      const finalClientEvents = client.getDiagnostics?.() ?? [];
      expect(finalClientEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          role: "client",
          mode: "peer",
          reason: "connection_lost",
          reconnectCount: 2,
        }),
      );
      expect(sinkEvents.length).toBeGreaterThanOrEqual(finalClientEvents.length);

      // Privacy guarantee: no raw room code, reconnect token, or player nickname anywhere
      const serialized = JSON.stringify(finalClientEvents);
      expect(serialized).not.toContain("PRV99");
      expect(serialized).not.toContain(secretNickname);
      for (const token of Object.values(host.playerReconnectTokens)) {
        expect(serialized).not.toContain(token);
      }

      // dispose() clears the ring buffer
      client.dispose();
      expect(client.getDiagnostics?.()).toEqual([]);

      // 3. peer-unavailable retries & connect_timeout on a fresh client
      const retryPeerNet = new MockPeerNetwork();
      const retryClient = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: retryPeerNet.createPeer,
          broadcastChannelFactory: () => null,
          localProbeTimeoutMs: 5,
          maxPeerUnavailableRetries: 2,
          peerUnavailableRetryDelayMs: 40,
          connectTimeoutMs: 500,
        },
      );
      retryClient.connect("MISS1", "p_retry", "NoaSecret");
      vi.advanceTimersByTime(20);
      await flushMicrotasks();
      vi.advanceTimersByTime(50);
      await flushMicrotasks();

      const retryEvents = retryClient.getDiagnostics?.() ?? [];
      expect(retryEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_unavailable_retry",
          role: "client",
          mode: "peer",
          attempt: 1,
          maxAttempts: 2,
          delayMs: 40,
          peerErrorType: "peer-unavailable",
        }),
      );
      expect(JSON.stringify(retryEvents)).not.toContain("MISS1");
      expect(JSON.stringify(retryEvents)).not.toContain("NoaSecret");
      retryClient.dispose();

      // 4. connect_timeout -> offline
      const silentPeer: PeerLike = {
        id: "silent-peer",
        connect: () => {
          throw new Error("should not connect");
        },
        destroy: vi.fn(),
        on: vi.fn(),
      };
      const timeoutClient = createClientTransport(
        {
          onStatusChange: vi.fn(),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () => silentPeer,
          broadcastChannelFactory: () => null,
          localProbeTimeoutMs: 5,
          connectTimeoutMs: 120,
        },
      );
      timeoutClient.connect("TIME1", "p_to", "TimeoutNick");
      vi.advanceTimersByTime(150);
      await flushMicrotasks();

      const timeoutEvents = timeoutClient.getDiagnostics?.() ?? [];
      expect(timeoutEvents).toContainEqual(
        expect.objectContaining({
          kind: "connect_timeout",
          role: "client",
          mode: "peer",
          timeoutMs: 120,
        }),
      );
      expect(timeoutEvents).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          role: "client",
          mode: "peer",
          reason: "connect_timeout",
        }),
      );
      expect(JSON.stringify(timeoutEvents)).not.toContain("TIME1");
      expect(JSON.stringify(timeoutEvents)).not.toContain("TimeoutNick");
      timeoutClient.dispose();
    });

    it("host captures conn.on('error'), unavailable-id rotation, and terminal offline transitions", async () => {
      const peerNet = new MockPeerNetwork();
      const codes = ["ROT02", "ROT03"];
      const room = makeTestRoom({ code: "ROT01" });
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (playerId, nickname) => ({
            accepted: true,
            assignedNickname: nickname,
            room: sanitizeRoomForPeer(room, playerId),
          }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          generateRoomCode: () => codes.shift() ?? "ROT99",
          maxHostReconnectAttempts: 1,
          hostReconnectBaseDelayMs: 20,
          onDiagnostic: () => {
            // Verify throwing sink does not break host lifecycle
            throw new Error("host sink error");
          },
        },
      );

      host.start("ROT01");
      await flushMicrotasks();

      // 1. unavailable-id triggers room_rotation
      const firstPeer = peerNet.getPeer(peerIdForRoom("ROT01"))!;
      firstPeer.emit("error", { type: "unavailable-id", message: "ID namesis-ROT01 is taken" });
      await flushMicrotasks();
      expect(host.roomCode).toBe("ROT02");

      // 2. conn.on("error") on host captures PeerErrorLike.type
      const rotatedPeer = peerNet.getPeer(peerIdForRoom("ROT02"))!;
      const hostConn = new MockDataConnection("remote-client");
      rotatedPeer.emit("connection", hostConn);
      hostConn.simulateError({ type: "network", message: "drop on ROT02" });
      await flushMicrotasks();

      // 3. peer.on("error") with OFFLINE_PEER_ERRORS emits peer_error + offline
      rotatedPeer.emit("error", { type: "server-error", message: "signaling down" });
      await flushMicrotasks();

      // 4. peer.on("close") emits offline
      rotatedPeer.emit("close");
      await flushMicrotasks();

      const events = host.getDiagnostics?.() ?? [];
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "room_rotation",
          role: "host",
          mode: "peer",
          reason: "unavailable-id",
          attempt: 1,
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "host",
          mode: "peer",
          source: "connection",
          peerErrorType: "network",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          role: "host",
          mode: "peer",
          reason: "peer_error",
          peerErrorType: "server-error",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "offline",
          role: "host",
          mode: "peer",
          reason: "peer_closed",
        }),
      );

      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("ROT01");
      expect(serialized).not.toContain("ROT02");

      host.dispose();
      expect(host.getDiagnostics?.()).toEqual([]);
    });

    it("reports bridged host transport_error diagnostic on async peerFactory rejection and respects disposed guard", async () => {
      const records: DiagnosticRecord[] = [];
      const unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });
      const bridge = createTransportDiagnosticBridge({
        throttleWindowMs: 0,
        attachLifecycleListeners: false,
      });

      try {
        // Active host: reports diagnostic through bridge with roomIdHash and transitions to offline
        const activeStatuses: PeerStatus[] = [];
        const activeHost = createHostTransport(
          {
            onPeerStatusChange: (status) => activeStatuses.push(status),
            onClientJoin: () => ({ accepted: false, reason: "test" }),
            onClientSubmit: vi.fn(),
            onClientLeave: vi.fn(),
            onPeerDisconnected: vi.fn(),
          },
          {
            peerFactory: () => Promise.reject(new TypeError("Failed to fetch peer chunk")),
            broadcastChannelFactory: () => null,
            onDiagnostic: bridge.onDiagnostic,
          },
        );
        activeHost.start("ASYN1");
        await flushMicrotasks();

        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "network.transport.host",
            metadata: expect.objectContaining({
              failureStage: "peer_init",
              transportMode: "peer",
              errorKind: "network",
              roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
            }),
          }),
        );
        expect(activeStatuses).toContain("offline");
        activeHost.dispose();

        // Stale/disposed host: disposed guard suppresses post-dispose status mutations and diagnostics
        records.length = 0;
        let rejectStalePeer!: (err: Error) => void;
        const staleStatuses: PeerStatus[] = [];
        const staleHost = createHostTransport(
          {
            onPeerStatusChange: (status) => staleStatuses.push(status),
            onClientJoin: () => ({ accepted: false, reason: "test" }),
            onClientSubmit: vi.fn(),
            onClientLeave: vi.fn(),
            onPeerDisconnected: vi.fn(),
          },
          {
            peerFactory: () =>
              new Promise<PeerLike>((_, reject) => {
                rejectStalePeer = reject;
              }),
            broadcastChannelFactory: () => null,
            onDiagnostic: bridge.onDiagnostic,
          },
        );
        staleHost.start("ASYN2");
        const statusCountBeforeDispose = staleStatuses.length;
        staleHost.dispose();
        rejectStalePeer(new Error("Request timeout while loading peer"));
        await flushMicrotasks();

        expect(records).toHaveLength(0);
        expect(staleStatuses.slice(statusCountBeforeDispose)).not.toContain("offline");
      } finally {
        bridge.dispose();
        unsubscribe();
      }
    });

    it("reports bridged client transport_error diagnostic on async peerFactory rejection and respects disposed guard", async () => {
      const records: DiagnosticRecord[] = [];
      const unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });
      const bridge = createTransportDiagnosticBridge({
        throttleWindowMs: 0,
        attachLifecycleListeners: false,
      });

      try {
        // Active client: reports diagnostic through bridge with roomIdHash and transitions through disconnect recovery
        const activeStatuses: PeerStatus[] = [];
        const activeClient = createClientTransport(
          {
            onStatusChange: (status) => activeStatuses.push(status),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () => Promise.reject(new TypeError("Failed to fetch peer chunk")),
            broadcastChannelFactory: () => null,
            onDiagnostic: bridge.onDiagnostic,
          },
        );
        activeClient.connect("CLNT1", "p_test_1", "Tester");
        await flushMicrotasks();

        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "network.transport.client",
            metadata: expect.objectContaining({
              failureStage: "peer_init",
              transportMode: "peer",
              errorKind: "network",
              roomIdHash: expect.stringMatching(/^r_[0-9a-f]{16}$/),
            }),
          }),
        );
        expect(activeStatuses.some((s) => s === "reconnecting" || s === "offline")).toBe(true);
        activeClient.dispose();

        // Stale/disposed client: disposed guard suppresses post-dispose status changes and diagnostics
        records.length = 0;
        let rejectStalePeer!: (err: Error) => void;
        const staleStatuses: PeerStatus[] = [];
        const staleClient = createClientTransport(
          {
            onStatusChange: (status) => staleStatuses.push(status),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () =>
              new Promise<PeerLike>((_, reject) => {
                rejectStalePeer = reject;
              }),
            broadcastChannelFactory: () => null,
            onDiagnostic: bridge.onDiagnostic,
          },
        );
        staleClient.connect("CLNT2", "p_test_2", "Tester");
        staleClient.dispose();
        const statusCountAfterDispose = staleStatuses.length;
        rejectStalePeer(new Error("Request timeout while loading peer"));
        await flushMicrotasks();

        expect(records).toHaveLength(0);
        expect(staleStatuses).toHaveLength(statusCountAfterDispose);
      } finally {
        bridge.dispose();
        unsubscribe();
      }
    });
  });

  describe("Host settings localStorage persistence", () => {
    beforeEach(() => {
      clearHostSettings();
      localStorage.removeItem(HOST_SETTINGS_STORAGE_KEY);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      clearHostSettings();
      localStorage.removeItem(HOST_SETTINGS_STORAGE_KEY);
    });

    it("returns null when unset and round-trips versioned host settings cleanly", () => {
      expect(loadHostSettings()).toBeNull();

      const saved = saveHostSettings({
        country: "US",
        roundsCount: 7,
        roundDurationSec: 45,
        constraintMode: "spicy",
        customConstraintId: "starts_a",
        customConstraintPool: ["starts_a", "ends_y"],
        botDifficulty: "hard",
        hostPlays: true,
        resultsAutoAdvanceSec: 10,
        allowSpectators: false,
        finalRoundMultiplier: false,
        countdownSec: 5,
      });
      expect(saved).toBe(true);

      const raw = localStorage.getItem(HOST_SETTINGS_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw ?? "{}") as { version: unknown; settings: unknown };
      expect(parsed.version).toBe(1);

      expect(loadHostSettings()).toEqual({
        country: "US",
        roundsCount: 7,
        roundDurationSec: 45,
        constraintMode: "spicy",
        customConstraintId: "starts_a",
        customConstraintPool: ["starts_a", "ends_y"],
        botDifficulty: "hard",
        hostPlays: true,
        resultsAutoAdvanceSec: 10,
        allowSpectators: false,
        friendlyNicknames: false,
        finalRoundMultiplier: false,
        countdownSec: 5,
      });

      clearHostSettings();
      expect(localStorage.getItem(HOST_SETTINGS_STORAGE_KEY)).toBeNull();
      expect(loadHostSettings()).toBeNull();
    });

    it("merges partial updates and falls back invalid fields to DEFAULT_GAME_SETTINGS", () => {
      expect(saveHostSettings({ roundsCount: 3, botDifficulty: "easy" })).toBe(true);
      expect(saveHostSettings({ roundDurationSec: 20, hostPlays: true })).toBe(true);

      expect(loadHostSettings()).toEqual({
        ...DEFAULT_GAME_SETTINGS,
        roundsCount: 3,
        roundDurationSec: 20,
        botDifficulty: "easy",
        hostPlays: true,
      });

      // Partial + invalid fields in stored v1 payload merge with DEFAULT_GAME_SETTINGS
      localStorage.setItem(
        HOST_SETTINGS_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          settings: {
            country: "INVALID",
            roundsCount: 99,
            roundDurationSec: 45,
            constraintMode: "bogus",
            botDifficulty: "hard",
            hostPlays: "yes",
            resultsAutoAdvanceSec: 999,
            countdownSec: -5,
          },
        }),
      );

      expect(loadHostSettings()).toEqual({
        ...DEFAULT_GAME_SETTINGS,
        roundDurationSec: 45,
        botDifficulty: "hard",
      });
    });

    it("persists roundDurationSec: 0 (Untimed Solo preference) across reloads", () => {
      expect(saveHostSettings({ roundDurationSec: 0 })).toBe(true);
      expect(loadHostSettings()).toEqual({
        ...DEFAULT_GAME_SETTINGS,
        roundDurationSec: 0,
      });
    });

    it("normalizes customConstraintPool and customConstraintId across IL and US packs", () => {
      // Every built-in IL and US active constraint ID must be accepted
      const ilIds = [...getAllActiveConstraintIds("IL")];
      expect(
        saveHostSettings({
          country: "IL",
          constraintMode: "custom",
          customConstraintPool: ilIds,
          customConstraintId: ilIds[0],
        }),
      ).toBe(true);
      expect(loadHostSettings()?.customConstraintPool).toEqual(ilIds);

      const usIds = [...getAllActiveConstraintIds("US")];
      expect(
        saveHostSettings({
          country: "US",
          constraintMode: "custom",
          customConstraintPool: usIds,
          customConstraintId: usIds[0],
        }),
      ).toBe(true);
      expect(loadHostSettings()?.customConstraintPool).toEqual(usIds);

      // Switching from IL -> US strips IL-only constraints and remaps invalid customConstraintId
      clearHostSettings();
      saveHostSettings({
        country: "IL",
        constraintMode: "custom",
        customConstraintPool: ["starts_alef", "unisex", "ends_he"],
        customConstraintId: "starts_alef",
      });
      saveHostSettings({ country: "US" });
      const switchedToUs = loadHostSettings();
      expect(switchedToUs?.country).toBe("US");
      expect(switchedToUs?.customConstraintPool).toEqual(["unisex"]);
      expect(switchedToUs?.customConstraintId).toBe("unisex");

      // Switching from US -> IL strips US-only constraints and resets customConstraintId to "none" when pool becomes empty
      saveHostSettings({
        country: "US",
        customConstraintPool: ["starts_a", "ends_y"],
        customConstraintId: "starts_a",
      });
      saveHostSettings({ country: "IL" });
      const switchedToIl = loadHostSettings();
      expect(switchedToIl?.country).toBe("IL");
      expect(switchedToIl?.customConstraintPool).toBeUndefined();
      expect(switchedToIl?.customConstraintId).toBe("none");

      // Country override normalizes on read without mutating stored IL settings
      saveHostSettings({
        country: "IL",
        customConstraintPool: ["starts_alef", "ends_vowel"],
        customConstraintId: "starts_alef",
      });
      const overridden = loadHostSettings("US");
      expect(overridden?.country).toBe("US");
      expect(overridden?.customConstraintPool).toEqual(["ends_vowel"]);
      expect(overridden?.customConstraintId).toBe("ends_vowel");
      expect(loadHostSettings()?.country).toBe("IL");
    });

    it("clears storage and returns null on corrupt JSON or unsupported schema version", () => {
      const corruptPayloads = [
        "{not-valid-json",
        "null",
        "[]",
        '"hello"',
        JSON.stringify({ version: 2, settings: { country: "US" } }),
        JSON.stringify({ version: 0, settings: { country: "US" } }),
        JSON.stringify({ settings: { country: "US" } }),
        JSON.stringify({ version: 1, settings: null }),
        JSON.stringify({ version: 1, settings: [] }),
      ];

      for (const payload of corruptPayloads) {
        localStorage.setItem(HOST_SETTINGS_STORAGE_KEY, payload);
        expect(loadHostSettings()).toBeNull();
        expect(localStorage.getItem(HOST_SETTINGS_STORAGE_KEY)).toBeNull();
      }
    });

    it("handles blocked localStorage and QuotaExceededError gracefully without throwing", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });
      vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });

      expect(loadHostSettings()).toBeNull();
      expect(saveHostSettings({ country: "US", roundsCount: 7 })).toBe(false);
      expect(() => clearHostSettings()).not.toThrow();
    });
  });

  describe("Custom rule presets localStorage CRUD & stateless ?preset= URLs", () => {
    beforeEach(() => {
      window.localStorage.clear();
    });

    afterEach(() => {
      window.localStorage.clear();
    });

    it("keeps canonical active constraint IDs aligned with src/engine/constraints for both IL and US", () => {
      expect(getActiveConstraintIdsForCountry("IL")).toEqual(getAllActiveConstraintIds("IL"));
      expect(getActiveConstraintIdsForCountry("US")).toEqual(getAllActiveConstraintIds("US"));
      expect(getActiveConstraintIdsForCountry("IL")).toHaveLength(17);
      expect(getActiveConstraintIdsForCountry("US")).toHaveLength(17);
    });

    it("round-trips IL and US presets through buildRulePresetUrl and extractRulePresetFromUrl under 240 chars", () => {
      const usRules = [
        "short_4",
        "long_7",
        "ends_a",
        "unisex",
        "no_repeated_letters",
        "has_double_letter",
        "ends_consonant",
      ] as const;
      const usUrl = buildRulePresetUrl("https://namesis.app/", {
        country: "US",
        ruleIds: [...usRules],
        name: "  Chaos   Night  ",
      });
      expect(usUrl).not.toBeNull();
      expect(usUrl?.length ?? 999).toBeLessThan(MAX_RULE_PRESET_URL_LENGTH);
      expect(extractRulePresetFromUrl(usUrl!)).toEqual({
        country: "US",
        ruleIds: [
          "short_4",
          "long_7",
          "ends_a",
          "unisex",
          "ends_consonant",
          "no_repeated_letters",
          "has_double_letter",
        ],
        name: "Chaos Night",
      });

      const longHebrewName = "אבגדהוזחטיכלמנסעפצקרשתאבגדה";
      const ilUrl = buildRulePresetUrl("https://namesis.app/", {
        country: "IL",
        ruleIds: ["starts_alef", "unisex", "starts_rare_letter"],
        name: longHebrewName,
      });
      expect(ilUrl).not.toBeNull();
      expect(ilUrl?.length ?? 999).toBeLessThan(MAX_RULE_PRESET_URL_LENGTH);
      const parsedIl = extractRulePresetFromUrl(ilUrl!);
      expect(parsedIl).toEqual({
        country: "IL",
        ruleIds: ["starts_alef", "unisex", "starts_rare_letter"],
        name: longHebrewName.slice(0, MAX_RULE_PRESET_NAME_LENGTH),
      });

      // Unnamed preset omits &n= and parses without name
      const unnamedUrl = buildRulePresetUrl("https://namesis.app/", {
        country: "US",
        ruleIds: ["starts_a"],
      });
      expect(unnamedUrl).toBe("https://namesis.app/?preset=1&c=US");
      expect(extractRulePresetFromUrl(unnamedUrl!)).toEqual({
        country: "US",
        ruleIds: ["starts_a"],
      });

      // Mismatch-only lang emission, round-trip with extractLocaleFromUrl, and social preview parity
      const ilEnPreset = buildRulePresetUrl("https://namesis.netlify.app/", {
        country: "IL",
        ruleIds: ["starts_alef", "unisex"],
        name: "Spice",
        locale: "en",
      });
      expect(ilEnPreset).toBe("https://namesis.netlify.app/?preset=201&c=IL&n=Spice&lang=en");
      expect(extractRulePresetFromUrl(ilEnPreset!)).toEqual({
        country: "IL",
        ruleIds: ["starts_alef", "unisex"],
        name: "Spice",
      });
      expect(extractLocaleFromUrl(ilEnPreset!)).toBe("en");
      expect(
        buildSocialPreviewMetadata(new URL(ilEnPreset!).searchParams, "https://namesis.netlify.app")
          ?.ogLocale,
      ).toBe("en_US");

      const usHePreset = buildRulePresetUrl("https://namesis.netlify.app/", {
        country: "US",
        ruleIds: ["starts_a", "unisex"],
        name: "אתגר",
        locale: "he",
      });
      expect(usHePreset).not.toBeNull();
      expect(usHePreset).toContain("&lang=he");
      expect(extractRulePresetFromUrl(usHePreset!)).toEqual({
        country: "US",
        ruleIds: ["starts_a", "unisex"],
        name: "אתגר",
      });
      expect(extractLocaleFromUrl(usHePreset!)).toBe("he");
      expect(
        buildSocialPreviewMetadata(new URL(usHePreset!).searchParams, "https://namesis.netlify.app")
          ?.ogLocale,
      ).toBe("he_IL");

      // Matching pairs and invalid locales omit lang
      expect(
        buildRulePresetUrl("https://namesis.app/", {
          country: "IL",
          ruleIds: ["starts_alef"],
          locale: "he",
        }),
      ).toBe("https://namesis.app/?preset=1&c=IL");
      expect(
        buildRulePresetUrl("https://namesis.app/", {
          country: "US",
          ruleIds: ["starts_a"],
          locale: "en",
        }),
      ).toBe("https://namesis.app/?preset=1&c=US");
      expect(
        buildRulePresetUrl("https://namesis.app/", {
          country: "IL",
          ruleIds: ["starts_alef"],
          locale: "es",
        }),
      ).toBe("https://namesis.app/?preset=1&c=IL");

      // Preserves MAX_RULE_PRESET_URL_LENGTH (240 chars) by dropping optional n before rejecting when lang is appended
      const longBasePath = `https://namesis.app/${"a".repeat(190)}`;
      const droppedNameUrl = buildRulePresetUrl(longBasePath, {
        country: "IL",
        ruleIds: ["starts_alef"],
        name: "LongPresetName",
        locale: "en",
      });
      expect(droppedNameUrl).not.toBeNull();
      expect(droppedNameUrl!.length).toBeLessThanOrEqual(MAX_RULE_PRESET_URL_LENGTH);
      expect(droppedNameUrl).toBe(`${longBasePath}?preset=1&c=IL&lang=en`);
      expect(extractLocaleFromUrl(droppedNameUrl!)).toBe("en");
      expect(extractRulePresetFromUrl(droppedNameUrl!)).toEqual({
        country: "IL",
        ruleIds: ["starts_alef"],
      });
    });

    it("rejects XSS strings, control characters, unknown countries, zero-rule payloads, and non-http(s) URLs", () => {
      // Non-http(s) base URLs & schemes
      expect(
        buildRulePresetUrl("javascript:alert(1)", { country: "US", ruleIds: ["starts_a"] }),
      ).toBeNull();
      expect(
        buildRulePresetUrl("file:///index.html", { country: "US", ruleIds: ["starts_a"] }),
      ).toBeNull();
      expect(extractRulePresetFromUrl("javascript:alert(1)?preset=1&c=US")).toBeNull();
      expect(extractRulePresetFromUrl("data:text/html,?preset=1&c=US")).toBeNull();

      // XSS & control chars in preset name
      expect(sanitizeRulePresetName("<script>alert(1)</script>")).toBeNull();
      expect(sanitizeRulePresetName('bad"quote')).toBeNull();
      expect(sanitizeRulePresetName("bad'quote")).toBeNull();
      expect(sanitizeRulePresetName("bad`tick")).toBeNull();
      expect(sanitizeRulePresetName("bad\\slash")).toBeNull();
      expect(sanitizeRulePresetName("bad\u0007bell")).toBeNull();
      expect(
        extractRulePresetFromUrl(
          "https://namesis.app/?preset=7&c=US&n=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
        ),
      ).toBeNull();
      expect(
        buildRulePresetUrl("https://namesis.app/", {
          country: "US",
          ruleIds: ["starts_a"],
          name: "<img src=x onerror=alert(1)>",
        }),
      ).toBeNull();

      // Unknown countries
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=7&c=UK&n=Test")).toBeNull();
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=7")).toBeNull();

      // Zero-rule / empty / out-of-range masks
      expect(buildRulePresetUrl("https://namesis.app/", { country: "US", ruleIds: [] })).toBeNull();
      expect(
        buildRulePresetUrl("https://namesis.app/", {
          country: "US",
          ruleIds: ["starts_alef"], // IL-only rule on US country
        }),
      ).toBeNull();
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=0&c=US")).toBeNull();
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=&c=US")).toBeNull();
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=20000&c=US")).toBeNull();
      expect(extractRulePresetFromUrl("https://namesis.app/?preset=nothex&c=US")).toBeNull();
    });

    it("supports safe per-country localStorage CRUD, 12-preset cap, overwrite, and corrupt storage recovery", () => {
      expect(getCustomRulePresetsStorageKey("US")).toBe(`${CUSTOM_RULE_PRESETS_STORAGE_KEY}:US`);
      expect(loadRulePresets("US")).toEqual([]);

      const first = saveRulePreset({
        name: "Chaos Night",
        country: "US",
        ruleIds: ["short_4", "ends_a", "unisex"],
      });
      expect(first.saved).not.toBeNull();
      expect(first.presets).toHaveLength(1);
      expect(loadRulePresets("US")).toHaveLength(1);
      // Country isolation
      expect(loadRulePresets("IL")).toEqual([]);

      // Case-insensitive name overwrite updates in place when onCollision is "overwrite"
      const updated = saveRulePreset({
        name: "chaos night",
        country: "US",
        ruleIds: ["starts_a", "ends_y"],
        onCollision: "overwrite",
      });
      expect(updated.saved?.id).toBe(first.saved?.id);
      expect(updated.presets).toHaveLength(1);
      expect(updated.saved?.ruleIds).toEqual(["starts_a", "ends_y"]);

      // Validation errors
      expect(saveRulePreset({ name: "<bad>", country: "US", ruleIds: ["starts_a"] }).reason).toBe(
        "invalid_name",
      );
      expect(saveRulePreset({ name: "Empty", country: "US", ruleIds: [] }).reason).toBe(
        "empty_rules",
      );

      // Enforce 12-preset per-country cap
      for (let i = 2; i <= MAX_SAVED_RULE_PRESETS_PER_COUNTRY; i += 1) {
        const res = saveRulePreset({
          name: `Pack ${i}`,
          country: "US",
          ruleIds: ["starts_a"],
        });
        expect(res.saved).not.toBeNull();
      }
      expect(loadRulePresets("US")).toHaveLength(MAX_SAVED_RULE_PRESETS_PER_COUNTRY);
      const overflow = saveRulePreset({
        name: "Pack 13",
        country: "US",
        ruleIds: ["starts_a"],
      });
      expect(overflow.saved).toBeNull();
      expect(overflow.reason).toBe("limit_reached");

      // Delete & reset
      const afterDelete = deleteRulePreset(first.saved!.id, "US");
      expect(afterDelete.ok).toBe(true);
      expect(afterDelete.deleted?.id).toBe(first.saved!.id);
      expect(afterDelete.presets).toHaveLength(MAX_SAVED_RULE_PRESETS_PER_COUNTRY - 1);
      window.localStorage.removeItem(getCustomRulePresetsStorageKey("US"));
      expect(loadRulePresets("US")).toEqual([]);

      // Corrupt JSON & unsafe stored entries are safely ignored
      window.localStorage.setItem(getCustomRulePresetsStorageKey("IL"), "{broken-json");
      expect(loadRulePresets("IL")).toEqual([]);
      window.localStorage.setItem(
        getCustomRulePresetsStorageKey("IL"),
        JSON.stringify([
          { id: "bad1", name: "<script>", ruleIds: ["starts_alef"], updatedAt: 1 },
          { id: "bad2", name: "NoValidRules", ruleIds: ["starts_a"], updatedAt: 2 },
          { id: "ok1", name: "לילה חריף", ruleIds: ["starts_alef", "unisex"], updatedAt: 3 },
        ]),
      );
      expect(loadRulePresets("IL")).toEqual([
        {
          id: "ok1",
          name: "לילה חריף",
          country: "IL",
          ruleIds: ["starts_alef", "unisex"],
          updatedAt: 3,
        },
      ]);
    });
  });

  describe("Home country preference persistence (loadHomeCountry / saveHomeCountry)", () => {
    it("exports HOME_COUNTRY_STORAGE_KEY and round-trips valid country codes via localStorage", () => {
      expect(HOME_COUNTRY_STORAGE_KEY).toBe("namesis_home_country_v1");
      expect(loadHomeCountry()).toBeNull();

      expect(saveHomeCountry("US")).toBe(true);
      expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
      expect(loadHomeCountry()).toBe("US");

      expect(saveHomeCountry("IL")).toBe(true);
      expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("IL");
      expect(loadHomeCountry()).toBe("IL");

      window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
      expect(loadHomeCountry()).toBeNull();
    });

    it("rejects invalid or corrupted country values safely without throwing", () => {
      for (const bad of ["DE", "UK", "", "us", "il", "123", "null", "{}"]) {
        window.localStorage.setItem(HOME_COUNTRY_STORAGE_KEY, bad);
        expect(loadHomeCountry()).toBeNull();
      }

      window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
      expect(saveHomeCountry("DE" as never)).toBe(false);
      expect(saveHomeCountry("" as never)).toBe(false);
      expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBeNull();
    });

    it("handles blocked or throwing localStorage silently", () => {
      const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("SecurityError: storage blocked");
      });
      const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

      try {
        expect(loadHomeCountry()).toBeNull();
        expect(saveHomeCountry("US")).toBe(false);
      } finally {
        getSpy.mockRestore();
        setSpy.mockRestore();
      }
    });

    it("stays strictly independent from UI language persistence (namesis_ui_lang_v1)", () => {
      saveUiLanguage("en");
      saveHomeCountry("US");
      expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
      expect(window.localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");

      saveHomeCountry("IL");
      expect(loadUiLanguage()).toBe("en");
      expect(loadHomeCountry()).toBe("IL");

      window.localStorage.removeItem(HOME_COUNTRY_STORAGE_KEY);
      expect(loadUiLanguage()).toBe("en");
      expect(loadHomeCountry()).toBeNull();

      saveHomeCountry("US");
      window.localStorage.removeItem(UI_LANG_STORAGE_KEY);
      expect(loadHomeCountry()).toBe("US");
      expect(loadUiLanguage()).toBeNull();
    });
  });

  describe("Heartbeat timeout & open DataChannel send error diagnostics", () => {
    it("preserves HEARTBEAT_TIMEOUT on pongDeadlineTimer disconnects and HEARTBEAT_SEND_FAILED on failed PING send", async () => {
      vi.useFakeTimers();
      try {
        const peerNet = new MockPeerNetwork();
        const clientEvents: TransportDiagnosticEvent[] = [];

        const host = createHostTransport(
          {
            onPeerStatusChange: vi.fn(),
            onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
            onClientSubmit: vi.fn(),
            onClientLeave: vi.fn(),
            onPeerDisconnected: vi.fn(),
          },
          {
            peerFactory: peerNet.createPeer,
            broadcastChannelFactory: () => null,
            relayFetch: null,
          },
        );

        host.start("HB001");
        await flushMicrotasks();

        // maxReconnectAttempts: 0 -> pongDeadlineTimer transitions straight to offline with heartbeat_timeout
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
            relayFetch: null,
            heartbeatIntervalMs: 500,
            heartbeatTimeoutMs: 300,
            maxReconnectAttempts: 0,
            onDiagnostic: (ev) => clientEvents.push(ev),
          },
        );

        client.connect("HB001", "p_hb", "Alice");
        await flushMicrotasks();
        expect(client.status).toBe("ready");

        // Block host from replying PONG so pongDeadlineTimer expires
        const hostPeer = peerNet.getPeer(peerIdForRoom("HB001"))!;
        for (const conn of hostPeer.connections) {
          conn.send = vi.fn();
        }

        // Advance past heartbeatIntervalMs (500) + heartbeatTimeoutMs (300)
        await vi.advanceTimersByTimeAsync(900);
        await flushMicrotasks();

        expect(clientEvents).toContainEqual(
          expect.objectContaining({
            kind: "offline",
            role: "client",
            mode: "peer",
            reason: "heartbeat_timeout",
            errorCode: "HEARTBEAT_TIMEOUT",
          }),
        );

        client.dispose();

        // Now test HEARTBEAT_SEND_FAILED when PING send throws on an open connection
        const sendFailEvents: TransportDiagnosticEvent[] = [];
        let client2Peer: MockPeer | null = null;
        const client2 = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: (id) => {
              const peer = peerNet.createPeer(id);
              client2Peer = peer;
              return peer;
            },
            broadcastChannelFactory: () => null,
            relayFetch: null,
            heartbeatIntervalMs: 500,
            heartbeatTimeoutMs: 300,
            maxReconnectAttempts: 1,
            onDiagnostic: (ev) => sendFailEvents.push(ev),
          },
        );

        client2.connect("HB001", "p_hb2", "Bob");
        await flushMicrotasks();
        expect(client2.status).toBe("ready");

        // Make the client's active DataConnection throw on send
        const activeClientConn = (client2Peer as MockPeer | null)?.connections.find((c) => c.open);
        expect(activeClientConn).toBeDefined();
        if (activeClientConn) {
          activeClientConn.send = () => {
            throw new Error("DataChannel send failed");
          };
        }

        await vi.advanceTimersByTimeAsync(550);
        await flushMicrotasks();

        expect(sendFailEvents).toContainEqual(
          expect.objectContaining({
            kind: "peer_error",
            role: "client",
            mode: "peer",
            source: "connection",
            peerErrorType: "HEARTBEAT_SEND_FAILED",
          }),
        );

        client2.dispose();
        host.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("emits peer_error when conn.send throws on an open DataChannel in safeSend and flushPendingPeerMessages, while staying silent on closed sockets", async () => {
      const peerNet = new MockPeerNetwork();
      const hostEvents: TransportDiagnosticEvent[] = [];

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: peerNet.createPeer,
          broadcastChannelFactory: () => null,
          relayFetch: null,
          onDiagnostic: (ev) => hostEvents.push(ev),
        },
      );

      host.start("DC001");
      await flushMicrotasks();

      const hostPeer = peerNet.getPeer(peerIdForRoom("DC001"))!;

      // 1. flushPendingPeerMessages: data arrives before conn.open flips true, then open throws while conn.open === true
      const pendingConn = new MockDataConnection("remote-pending");
      pendingConn.open = false;
      hostPeer.emit("connection", pendingConn);
      pendingConn.emit("data", { type: "JOIN", playerId: "p_pend", nickname: "Pending" });
      await flushMicrotasks();

      pendingConn.send = () => {
        throw new TypeError("DataChannel buffer full");
      };
      pendingConn.open = true;
      pendingConn.emit("open");
      await flushMicrotasks();

      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "host",
          mode: "peer",
          source: "connection",
          peerErrorType: "TypeError",
        }),
      );
      pendingConn.close();

      // 2. safeSend: open conn throws -> emits peer_error
      hostEvents.length = 0;
      const openConn = new MockDataConnection("remote-open");
      openConn.open = true;
      hostPeer.emit("connection", openConn);
      openConn.emit("data", { type: "JOIN", playerId: "p_open", nickname: "Open" });
      await flushMicrotasks();

      openConn.send = () => {
        throw new RangeError("Packet too large");
      };
      host.broadcastReaction?.({
        playerId: "p_open",
        nickname: "Open",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      await flushMicrotasks();

      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "host",
          mode: "peer",
          source: "connection",
          peerErrorType: "RangeError",
        }),
      );

      // 3. Closed socket: conn.send sets open=false before throwing -> stays silent
      hostEvents.length = 0;
      openConn.send = () => {
        openConn.open = false;
        throw new Error("Socket closed mid-send");
      };
      host.broadcastReaction?.({
        playerId: "p_open",
        nickname: "Open",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      await flushMicrotasks();

      expect(hostEvents.filter((e) => e.kind === "peer_error")).toHaveLength(0);

      host.dispose();
    });
  });

  describe("WebRTC ICE state and signaling diagnostics", () => {
    it("emits ICE state snapshots on connect_timeout, HEARTBEAT_TIMEOUT, peer_error, and offline when peerConnection is present", async () => {
      vi.useFakeTimers();
      try {
        const peerNet = new MockPeerNetwork();
        // 1. connect_timeout + offline with ICE snapshot
        const timeoutEvents: TransportDiagnosticEvent[] = [];
        let timeoutConn: MockDataConnection | null = null;
        const timeoutPeer = new MockPeer("client-ice-timeout", peerNet);
        timeoutPeer.connect = (remoteId: string) => {
          const conn = new MockDataConnection(remoteId);
          conn.open = false;
          conn.peerConnection = {
            iceConnectionState: "checking",
            iceGatheringState: "gathering",
            connectionState: "connecting",
            signalingState: "have-local-offer",
          };
          timeoutConn = conn;
          return conn;
        };

        const timeoutClient = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () => {
              queueMicrotask(() => timeoutPeer.emit("open", timeoutPeer.id));
              return timeoutPeer;
            },
            broadcastChannelFactory: () => null,
            relayFetch: null,
            connectTimeoutMs: 500,
            onDiagnostic: (ev) => timeoutEvents.push(ev),
          },
        );

        timeoutClient.connect("ICE01", "p_ice1", "Alice");
        await flushMicrotasks();
        expect(timeoutConn).not.toBeNull();

        vi.advanceTimersByTime(500);

        expect(timeoutEvents).toContainEqual(
          expect.objectContaining({
            kind: "connect_timeout",
            mode: "peer",
            iceConnectionState: "checking",
            iceGatheringState: "gathering",
            connectionState: "connecting",
            signalingState: "have-local-offer",
          }),
        );
        expect(timeoutEvents).toContainEqual(
          expect.objectContaining({
            kind: "offline",
            mode: "peer",
            reason: "connect_timeout",
            iceConnectionState: "checking",
            iceGatheringState: "gathering",
            connectionState: "connecting",
            signalingState: "have-local-offer",
          }),
        );
        timeoutClient.dispose();

        // 2. HEARTBEAT_TIMEOUT (peer_error) + conn error (peer_error) with ICE snapshot
        const hbEvents: TransportDiagnosticEvent[] = [];
        let hbConn: MockDataConnection | null = null;
        const hbPeer = new MockPeer("client-ice-hb", peerNet);
        hbPeer.connect = (remoteId: string) => {
          const conn = new MockDataConnection(remoteId);
          conn.open = true;
          conn.peerConnection = {
            iceConnectionState: "disconnected",
            iceGatheringState: "complete",
            connectionState: "disconnected",
            signalingState: "stable",
          };
          hbConn = conn;
          return conn;
        };

        const hbClient = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () => {
              queueMicrotask(() => hbPeer.emit("open", hbPeer.id));
              return hbPeer;
            },
            broadcastChannelFactory: () => null,
            relayFetch: null,
            heartbeatIntervalMs: 100,
            heartbeatTimeoutMs: 200,
            maxReconnectAttempts: 2,
            onDiagnostic: (ev) => hbEvents.push(ev),
          },
        );

        hbClient.connect("ICE02", "p_ice2", "Bob");
        await flushMicrotasks();
        hbConn!.emit("data", {
          type: "JOIN_ACK",
          playerId: "p_ice2",
          accepted: true,
          assignedNickname: "Bob",
        });
        await flushMicrotasks();

        // Trigger HEARTBEAT_TIMEOUT
        vi.advanceTimersByTime(350);

        expect(hbEvents).toContainEqual(
          expect.objectContaining({
            kind: "peer_error",
            mode: "peer",
            source: "connection",
            peerErrorType: "HEARTBEAT_TIMEOUT",
            iceConnectionState: "disconnected",
            iceGatheringState: "complete",
            connectionState: "disconnected",
            signalingState: "stable",
          }),
        );
        hbClient.dispose();

        // 3. conn.on("error") emits peer_error with ICE snapshot
        const errEvents: TransportDiagnosticEvent[] = [];
        let errConn: MockDataConnection | null = null;
        const errPeer = new MockPeer("client-ice-err", peerNet);
        errPeer.connect = (remoteId: string) => {
          const conn = new MockDataConnection(remoteId);
          conn.open = true;
          conn.peerConnection = {
            iceConnectionState: "failed",
            iceGatheringState: "complete",
            connectionState: "failed",
            signalingState: "stable",
          };
          errConn = conn;
          return conn;
        };

        const errClient = createClientTransport(
          {
            onStatusChange: vi.fn(),
            onRoomSync: vi.fn(),
            onJoinAck: vi.fn(),
            onKicked: vi.fn(),
            onError: vi.fn(),
            onHostDisconnected: vi.fn(),
          },
          {
            peerFactory: () => {
              queueMicrotask(() => errPeer.emit("open", errPeer.id));
              return errPeer;
            },
            broadcastChannelFactory: () => null,
            relayFetch: null,
            onDiagnostic: (ev) => errEvents.push(ev),
          },
        );

        errClient.connect("ICE03", "p_ice3", "Dana");
        await flushMicrotasks();
        errConn!.emit("error", { type: "network", message: "ICE failed" });

        expect(errEvents).toContainEqual(
          expect.objectContaining({
            kind: "peer_error",
            mode: "peer",
            source: "connection",
            peerErrorType: "network",
            iceConnectionState: "failed",
            iceGatheringState: "complete",
            connectionState: "failed",
            signalingState: "stable",
          }),
        );
        errClient.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("emits signaling_disconnected on client and host peer.on('disconnected') including when data channel is open or relayActive is true", async () => {
      const peerNet = new MockPeerNetwork();
      // 1. Client: keeps live P2P DataChannel open and emits signaling_disconnected
      const clientEvents: TransportDiagnosticEvent[] = [];
      let clientConn: MockDataConnection | null = null;
      const clientPeer = new MockPeer("client-sig", peerNet);
      clientPeer.connect = (remoteId: string) => {
        const conn = new MockDataConnection(remoteId);
        conn.open = true;
        conn.peerConnection = {
          iceConnectionState: "connected",
          iceGatheringState: "complete",
          connectionState: "connected",
          signalingState: "stable",
        };
        clientConn = conn;
        return conn;
      };

      const clientStatuses: PeerStatus[] = [];
      const client = createClientTransport(
        {
          onStatusChange: (s) => clientStatuses.push(s),
          onRoomSync: vi.fn(),
          onJoinAck: vi.fn(),
          onKicked: vi.fn(),
          onError: vi.fn(),
          onHostDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            queueMicrotask(() => clientPeer.emit("open", clientPeer.id));
            return clientPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          onDiagnostic: (ev) => clientEvents.push(ev),
        },
      );

      client.connect("SIG01", "p_sig", "Eli");
      await flushMicrotasks();
      clientConn!.emit("data", {
        type: "JOIN_ACK",
        playerId: "p_sig",
        accepted: true,
        assignedNickname: "Eli",
      });
      await flushMicrotasks();

      // Signaling socket disconnects while live DataChannel is open
      clientPeer.emit("disconnected");

      expect(client.status).toBe("ready");
      expect(clientEvents).toContainEqual(
        expect.objectContaining({
          kind: "signaling_disconnected",
          role: "client",
          mode: "peer",
          dataChannelOpen: true,
          peerDestroyed: false,
          iceConnectionState: "connected",
          signalingState: "stable",
        }),
      );
      client.dispose();

      // 2. Host: emits signaling_disconnected even when relayActive is true
      const hostEvents: TransportDiagnosticEvent[] = [];
      const hostPeer = new MockPeer(peerIdForRoom("SIG02"), peerNet);
      const relayFetch = vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true, hostToken: "ht_sig", roomCode: "SIG02", messages: [] }),
        text: async () => JSON.stringify({ ok: true, hostToken: "ht_sig", roomCode: "SIG02" }),
      }));

      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            queueMicrotask(() => hostPeer.emit("open", hostPeer.id));
            return hostPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch,
          eagerPeerFallback: true,
          relayPollIntervalMs: 0,
          onDiagnostic: (ev) => hostEvents.push(ev),
        },
      );

      host.start("SIG02");
      await flushMicrotasks();
      await flushMicrotasks();

      // Signaling disconnects while relayActive is true
      hostPeer.emit("disconnected");

      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "signaling_disconnected",
          role: "host",
          mode: "peer",
          relayActive: true,
          peerDestroyed: false,
        }),
      );
      expect(host.status).toBe("ready");
      host.dispose();
    });

    it("captures one-shot ice_candidate_pair on open, attaches ICE snapshot on host peer errors/drops, and degrades silently when getStats rejects", async () => {
      const peerNet = new MockPeerNetwork();
      const statsMap = new Map<string, Record<string, unknown>>([
        [
          "t1",
          {
            id: "t1",
            type: "transport",
            selectedCandidatePairId: "pair-1",
          },
        ],
        [
          "pair-1",
          {
            id: "pair-1",
            type: "candidate-pair",
            state: "succeeded",
            nominated: true,
            localCandidateId: "lc-1",
            remoteCandidateId: "rc-1",
          },
        ],
        [
          "lc-1",
          {
            id: "lc-1",
            type: "local-candidate",
            candidateType: "srflx",
            protocol: "udp",
            address: "203.0.113.55",
            port: 44444,
          },
        ],
        [
          "rc-1",
          {
            id: "rc-1",
            type: "remote-candidate",
            candidateType: "host",
            protocol: "udp",
            address: "198.51.100.99",
            port: 55555,
          },
        ],
      ]);

      const hostGetStats = vi.fn().mockResolvedValue(statsMap);
      const clientGetStats = vi.fn().mockRejectedValue(new Error("getStats unavailable"));

      const hostEvents: TransportDiagnosticEvent[] = [];
      const hostPeer = new MockPeer(peerIdForRoom("ICE04"), peerNet);
      const host = createHostTransport(
        {
          onPeerStatusChange: vi.fn(),
          onClientJoin: (_id, nick) => ({ accepted: true, assignedNickname: nick }),
          onClientSubmit: vi.fn(),
          onClientLeave: vi.fn(),
          onPeerDisconnected: vi.fn(),
        },
        {
          peerFactory: () => {
            queueMicrotask(() => hostPeer.emit("open", hostPeer.id));
            return hostPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          onDiagnostic: (ev) => hostEvents.push(ev),
        },
      );

      host.start("ICE04");
      await flushMicrotasks();

      // Incoming peer connection with getStats() -> one-shot ice_candidate_pair on open
      const incomingConn = new MockDataConnection("remote-ice");
      incomingConn.open = false;
      incomingConn.peerConnection = {
        iceConnectionState: "connected",
        iceGatheringState: "complete",
        connectionState: "connected",
        signalingState: "stable",
        getStats: hostGetStats,
      };
      hostPeer.emit("connection", incomingConn);
      incomingConn.open = true;
      incomingConn.emit("open");
      incomingConn.emit("open"); // duplicate open must not re-poll getStats()
      await flushMicrotasks();

      expect(hostGetStats).toHaveBeenCalledTimes(1);
      const candidatePairEvent = hostEvents.find((e) => e.kind === "ice_candidate_pair");
      expect(candidatePairEvent).toMatchObject({
        kind: "ice_candidate_pair",
        role: "host",
        mode: "peer",
        localCandidateType: "srflx",
        remoteCandidateType: "host",
        candidateProtocol: "udp",
        iceConnectionState: "connected",
        signalingState: "stable",
      });
      const serialized = JSON.stringify(candidatePairEvent);
      expect(serialized).not.toContain("203.0.113.55");
      expect(serialized).not.toContain("44444");

      // Unexpected drop on host incoming connection emits peer_error with ICE state snapshot
      incomingConn.peerConnection = {
        iceConnectionState: "disconnected",
        iceGatheringState: "complete",
        connectionState: "disconnected",
        signalingState: "stable",
      };
      incomingConn.close();

      expect(hostEvents).toContainEqual(
        expect.objectContaining({
          kind: "peer_error",
          role: "host",
          mode: "peer",
          source: "connection",
          peerErrorType: "connection_closed",
          iceConnectionState: "disconnected",
          iceGatheringState: "complete",
          connectionState: "disconnected",
          signalingState: "stable",
        }),
      );

      // Client with rejecting getStats() degrades silently without breaking connection setup
      const clientEvents: TransportDiagnosticEvent[] = [];
      const clientPeer = new MockPeer("client-reject-stats", peerNet);
      let clientConn: MockDataConnection | null = null;
      clientPeer.connect = (remoteId: string) => {
        const conn = new MockDataConnection(remoteId);
        conn.open = true;
        conn.peerConnection = {
          iceConnectionState: "connected",
          iceGatheringState: "complete",
          connectionState: "connected",
          signalingState: "stable",
          getStats: clientGetStats,
        };
        clientConn = conn;
        return conn;
      };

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
          peerFactory: () => {
            queueMicrotask(() => clientPeer.emit("open", clientPeer.id));
            return clientPeer;
          },
          broadcastChannelFactory: () => null,
          relayFetch: null,
          onDiagnostic: (ev) => clientEvents.push(ev),
        },
      );

      client.connect("ICE04", "p_stats", "Noa");
      await flushMicrotasks();
      clientConn!.emit("data", {
        type: "JOIN_ACK",
        playerId: "p_stats",
        accepted: true,
        assignedNickname: "Noa",
      });
      await flushMicrotasks();

      expect(clientGetStats).toHaveBeenCalledTimes(1);
      expect(client.status).toBe("ready");
      expect(clientEvents.filter((e) => e.kind === "ice_candidate_pair")).toHaveLength(0);

      client.dispose();
      host.dispose();
    });
  });

  describe("First-visit How to Play onboarding & returning-player storage helpers", () => {
    beforeEach(() => {
      localStorage.clear();
      sessionStorage.clear();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      localStorage.clear();
      sessionStorage.clear();
    });

    it("persists and reads the How to Play seen flag safely", () => {
      expect(HOW_TO_PLAY_SEEN_STORAGE_KEY).toBe("namesis_how_to_play_seen_v1");
      expect(hasSeenHowToPlay()).toBe(false);

      expect(markHowToPlaySeen()).toBe(true);
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBe("1");
      expect(hasSeenHowToPlay()).toBe(true);
    });

    it("detects returning-player history across Solo stats, Daily state, sessions, and profile keys", () => {
      expect(hasPriorGameplayHistory()).toBe(false);

      const historyKeys = [
        SOLO_CAREER_STATS_STORAGE_KEY,
        getSoloCareerStatsStorageKey("IL"),
        getSoloCareerStatsStorageKey("US"),
        DAILY_CHALLENGE_STORAGE_KEY,
        getDailyChallengeStorageKey("IL"),
        getDailyChallengeStorageKey("US"),
        PLAYER_SESSION_STORAGE_KEY,
        HOST_SESSION_STORAGE_KEY,
        PLAYER_PROFILE_STORAGE_KEY,
      ];

      for (const key of historyKeys) {
        localStorage.clear();
        expect(hasPriorGameplayHistory()).toBe(false);
        localStorage.setItem(key, '{"version":1}');
        expect(hasPriorGameplayHistory()).toBe(true);
      }
    });

    it("handles blocked or unavailable localStorage gracefully without throwing", () => {
      const origDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("Storage blocked", "SecurityError");
        },
      });
      try {
        expect(hasSeenHowToPlay()).toBe(false);
        expect(markHowToPlaySeen()).toBe(false);
        expect(hasPriorGameplayHistory()).toBe(false);
      } finally {
        if (origDesc) {
          Object.defineProperty(window, "localStorage", origDesc);
        }
      }
    });
  });
});
