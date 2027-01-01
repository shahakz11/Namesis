import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadNameDatabaseForCountry } from "@/engine/database";
import * as roomEngineMod from "@/engine/room";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import * as clientTransportMod from "@/network/clientTransport";
import {
  createHostMessageRouter,
  type HostMessageTransportContext,
} from "@/network/hostMessageRouter";
import * as hostTransportMod from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import {
  type HostToClientMessage,
  MAX_PLAYERS_PER_ROOM,
  type Player,
  type RoomState,
  type RoundPhase,
} from "@/types";
import { mountNamesisApp } from "./app";
import { createAppHostTransportWithBridge, hydratePromotedRoomState } from "./hostTransportBridge";
import { roomEngineLoader } from "./loaders/engineLoaders";
import { clientTransportLoader, hostTransportLoader } from "./loaders/screenLoaders";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));
vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => {}),
    toDataURL: vi.fn(async () => "data:image/png;base64,"),
  },
  toCanvas: vi.fn(async () => {}),
  toDataURL: vi.fn(async () => "data:image/png;base64,"),
}));

const VALID_DEMOTION_TOKEN = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    avatarEmoji: "🦁",
    avatarColor: "indigo",
    score: 0,
    streak: 0,
    isHost: false,
    isBot: false,
    connected: true,
    ready: true,
    joinedMidRound: false,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function buildTransferBaseRoom(options?: {
  phase?: RoundPhase;
  hostId?: string;
  hostPlays?: boolean;
  isLocked?: boolean;
  allowSpectators?: boolean;
  teamMode?: boolean;
}): RoomState {
  const hostId = options?.hostId ?? "host_ABCD2";
  const hostPlays = options?.hostPlays ?? true;
  const room = createRoomState("ABCD2", {
    hostPlays,
    country: "IL",
    roundsCount: 5,
    roundDurationSec: 45,
    allowSpectators: options?.allowSpectators ?? true,
    teamMode: options?.teamMode ?? false,
  });
  room.phase = options?.phase ?? "input";
  room.round = 2;
  room.version = 5;
  room.isLocked = options?.isLocked ?? false;
  if (options?.teamMode) {
    room.teams = {
      team_1: { id: "team_1", name: "Crimson", color: "crimson" },
      team_2: { id: "team_2", name: "Cobalt", color: "cobalt" },
    };
  }
  if (hostPlays) {
    room.players[hostId] = makePlayer({
      id: hostId,
      nickname: "Noam",
      isHost: true,
      score: 185,
      streak: 3,
      validRounds: 2,
      firstPlaceCount: 1,
      bestRarityCount: 12,
      ...(options?.teamMode ? { teamId: "team_1" } : {}),
    });
  }
  room.players["p-maya"] = makePlayer({
    id: "p-maya",
    nickname: "Maya",
    score: 120,
    streak: 1,
    ...(options?.teamMode ? { teamId: "team_2" } : {}),
  });
  return room;
}

function createBridgeRouterHarness(initialRoom: RoomState, seededTokens: Record<string, string>) {
  let activeRoom: RoomState = initialRoom;
  let capturedCallbacks: Parameters<typeof hostTransportMod.createHostTransport>[0] | null = null;
  vi.spyOn(roomEngineLoader, "get").mockReturnValue(roomEngineMod);

  createAppHostTransportWithBridge(
    ((callbacks) => {
      capturedCallbacks = callbacks;
      return {
        status: "ready",
        roomCode: activeRoom.code,
        relayHostToken: "tok",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(),
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    }) as typeof hostTransportMod.createHostTransport,
    {
      isDisposed: () => false,
      getRoom: () => activeRoom,
      getRole: () => "host",
      isSoloSession: () => false,
      getPeerStatus: () => "ready",
      setPeerStatus: vi.fn(),
      getHostHadConnectionDrop: () => false,
      setHostHadConnectionDrop: vi.fn(),
      isHostAlertStatus: () => false,
      getHostBatchDepth: () => 0,
      setHostBatchDepth: vi.fn(),
      consumeHostBatchFlags: () => ({
        shouldPersistImmediately: false,
        shouldScheduleStorage: false,
        shouldPatchView: false,
      }),
      persistHostSessionNow: vi.fn(),
      scheduleHostStorageSave: vi.fn(),
      applyActiveRoomViewPatch: vi.fn(),
      setLocalPlayerId: vi.fn(),
      getDefaultSpectatorNickname: () => "Spectator",
      getActiveUiLocale: () => "en",
      hostPlayerIdFor: (code) => `host_${code}`,
      syncHeaderChrome: vi.fn(),
      syncHostStatusBanner: vi.fn(),
      patchLobbyView: vi.fn(),
      patchActiveRoomView: vi.fn(),
      broadcastHostRoom: vi.fn(),
      showToast: vi.fn(),
      isPlayerBlockedFromRoom: () => false,
      localizeJoinRejectCode: (code) => code,
      playCue: vi.fn(),
      recordHostSubmission: vi.fn(),
      dispatchHostReactionBurst: vi.fn(),
      syncHostAfterPlayerDeparture: vi.fn(),
    },
  );

  if (!capturedCallbacks) {
    throw new Error("Expected host transport callbacks to be captured");
  }
  const boundPlayers = new Set<string>();
  const router = createHostMessageRouter({
    callbacks: capturedCallbacks,
    getLatestRoom: () => activeRoom,
    getActiveBoundPlayerIds: () => boundPlayers,
  });
  router.seedReconnectTokens(seededTokens);

  const sendMessage = (msg: Parameters<typeof router.handleMessage>[0]) => {
    const replies: HostToClientMessage[] = [];
    let boundId: string | undefined;
    const ctx: HostMessageTransportContext = {
      sendReply: (reply) => replies.push(reply),
      getBoundPlayerId: () => boundId,
      isHijackingPlayer: (id) => boundPlayers.has(id) && boundId !== id,
      bindPlayer: (id) => {
        boundId = id;
        boundPlayers.add(id);
      },
      unbindLeavingPlayer: (id) => {
        boundPlayers.delete(id);
        if (boundId === id) boundId = undefined;
      },
    };
    router.handleMessage(msg, ctx);
    return replies;
  };

  return {
    getRoom: () => activeRoom,
    setRoom: (next: RoomState) => {
      activeRoom = next;
    },
    sendMessage,
  };
}

describe("manual host transfer demotion reconnect token", () => {
  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    await setLocale("en", { includeDeferred: true });
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
  });

  describe("hydratePromotedRoomState", () => {
    it("preserves former host seat in lobby and remaps host_* key across players and teams when demotion credential is present", () => {
      const base = buildTransferBaseRoom({ phase: "lobby", teamMode: true });
      const promotion: HostPromotionPayload = {
        hostToken: "rotated-host-token",
        hostEpoch: 2,
        promotedPlayerId: "p-maya",
        baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
        playerSubmissions: {},
        senderToPlayer: { "s-maya": "p-maya" },
        demotedPlayerId: "p_demoted1234",
        demotedReconnectToken: VALID_DEMOTION_TOKEN,
      };

      const hydrated = hydratePromotedRoomState(promotion, null);
      expect(hydrated).not.toBeNull();
      expect(hydrated?.room.players["host_ABCD2"]).toBeUndefined();
      expect(hydrated?.room.players["p_demoted1234"]).toMatchObject({
        id: "p_demoted1234",
        nickname: "Noam",
        score: 185,
        streak: 3,
        teamId: "team_1",
        isHost: false,
        connected: false,
        ready: false,
      });
      expect(hydrated?.room.teams?.["team_1"]?.name).toBe("Crimson");
      expect(hydrated?.room.players["p-maya"]?.isHost).toBe(true);
      expect(hydrated?.playerReconnectTokens).toEqual({
        p_demoted1234: VALID_DEMOTION_TOKEN,
      });
    });

    it.each<RoundPhase>(["countdown", "input", "finalizing", "results", "podium"])(
      "remaps reserved host_* key across players, submissions, and submittedPlayerIds during %s phase without duplicates",
      (phase) => {
        const base = buildTransferBaseRoom({ phase, teamMode: true });
        base.submissions[2] = {
          host_ABCD2: {
            playerId: "host_ABCD2",
            rawName: "Tamar",
            normalizedName: "tamar",
            submittedAt: 1000,
          },
        };
        base.submittedPlayerIds = ["host_ABCD2"];
        base.roundResults[1] = [
          {
            playerId: "host_ABCD2",
            nickname: "Noam",
            submittedName: "Tamar",
            canonicalName: "Tamar",
            count: 12,
            status: "valid",
            rank: 1,
            basePoints: 100,
            rarityBonus: 85,
            points: 185,
            rarityTier: "legendary",
            rarityPct: 99,
            source: "local_db",
          },
        ];

        const promotion: HostPromotionPayload = {
          hostToken: "rotated-host-token",
          hostEpoch: 2,
          promotedPlayerId: "p-maya",
          baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
          playerSubmissions: {
            host_ABCD2: {
              playerId: "host_ABCD2",
              rawName: "Tamar",
              normalizedName: "tamar",
              submittedAt: 1000,
            },
          },
          senderToPlayer: { "s-maya": "p-maya" },
          demotedPlayerId: "p_demoted5678",
          demotedReconnectToken: VALID_DEMOTION_TOKEN,
        };

        const hydrated = hydratePromotedRoomState(promotion, null);
        expect(hydrated).not.toBeNull();
        expect(Object.keys(hydrated!.room.players)).toEqual(["p_demoted5678", "p-maya"]);
        expect(hydrated?.room.players["host_ABCD2"]).toBeUndefined();
        expect(hydrated?.room.players["p_demoted5678"]?.score).toBe(185);
        expect(hydrated?.room.players["p_demoted5678"]?.streak).toBe(3);
        expect(hydrated?.room.players["p_demoted5678"]?.teamId).toBe("team_1");
        expect(hydrated?.room.submissions[2]?.["host_ABCD2"]).toBeUndefined();
        expect(hydrated?.room.submissions[2]?.["p_demoted5678"]).toMatchObject({
          playerId: "p_demoted5678",
          rawName: "Tamar",
        });
        expect(hydrated?.room.submittedPlayerIds).toEqual(["p_demoted5678"]);
        expect(hydrated?.room.roundResults[1]?.[0]?.playerId).toBe("p_demoted5678");
        expect(hydrated?.playerReconnectTokens).toEqual({
          p_demoted5678: VALID_DEMOTION_TOKEN,
        });
      },
    );

    it("preserves an existing non-reserved player ID from an earlier promotion", () => {
      const base = buildTransferBaseRoom({ phase: "input", hostId: "p-prev-host" });
      base.submissions[2] = {
        "p-prev-host": {
          playerId: "p-prev-host",
          rawName: "Omer",
          normalizedName: "omer",
          submittedAt: 2000,
        },
      };
      base.submittedPlayerIds = ["p-prev-host"];

      const promotion: HostPromotionPayload = {
        hostToken: "rotated-host-token",
        hostEpoch: 3,
        promotedPlayerId: "p-maya",
        baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
        playerSubmissions: {},
        senderToPlayer: { "s-maya": "p-maya" },
        demotedPlayerId: "p-prev-host",
        demotedReconnectToken: VALID_DEMOTION_TOKEN,
      };

      const hydrated = hydratePromotedRoomState(promotion, null);
      expect(hydrated?.room.players["p-prev-host"]).toMatchObject({
        id: "p-prev-host",
        isHost: false,
        connected: false,
        score: 185,
      });
      expect(hydrated?.room.submissions[2]?.["p-prev-host"]?.rawName).toBe("Omer");
      expect(hydrated?.playerReconnectTokens).toEqual({ "p-prev-host": VALID_DEMOTION_TOKEN });
    });

    it("creates a disconnected spectator record for a non-playing host (hostPlays === false)", () => {
      const base = buildTransferBaseRoom({
        phase: "input",
        hostPlays: false,
        allowSpectators: false,
      });
      const promotion: HostPromotionPayload = {
        hostToken: "rotated-host-token",
        hostEpoch: 2,
        promotedPlayerId: "p-maya",
        baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
        playerSubmissions: {},
        senderToPlayer: { "s-maya": "p-maya" },
        demotedPlayerId: "p_spec_demoted",
        demotedReconnectToken: VALID_DEMOTION_TOKEN,
      };

      const hydrated = hydratePromotedRoomState(promotion, null);
      expect(hydrated?.room.players["p_spec_demoted"]).toBeUndefined();
      expect(hydrated?.room.spectators?.["p_spec_demoted"]).toMatchObject({
        id: "p_spec_demoted",
        connected: false,
      });
      expect(hydrated?.playerReconnectTokens).toEqual({
        p_spec_demoted: VALID_DEMOTION_TOKEN,
      });
    });

    it("keeps disconnect-failover behavior in lobby (removes former host, seeds no tokens) when demotion credential is absent", () => {
      const base = buildTransferBaseRoom({ phase: "lobby" });
      const promotion: HostPromotionPayload = {
        hostToken: "rotated-host-token",
        hostEpoch: 2,
        promotedPlayerId: "p-maya",
        baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
        playerSubmissions: {},
        senderToPlayer: { "s-maya": "p-maya" },
      };

      const hydrated = hydratePromotedRoomState(promotion, null);
      expect(hydrated?.room.players["host_ABCD2"]).toBeUndefined();
      expect(Object.keys(hydrated!.room.players)).toEqual(["p-maya"]);
      expect(hydrated?.playerReconnectTokens).toEqual({});
    });
  });

  describe("hostTransportBridge + hostMessageRouter authenticated REJOIN", () => {
    it("allows demoted playing host to REJOIN a locked room with score, streak, team, and submission intact", () => {
      const base = buildTransferBaseRoom({ phase: "input", isLocked: true, teamMode: true });
      base.submissions[2] = {
        host_ABCD2: {
          playerId: "host_ABCD2",
          rawName: "Tamar",
          normalizedName: "tamar",
          submittedAt: 1500,
        },
      };
      base.submittedPlayerIds = ["host_ABCD2"];

      const hydrated = hydratePromotedRoomState(
        {
          hostToken: "rotated-host-token",
          hostEpoch: 2,
          promotedPlayerId: "p-maya",
          baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
          playerSubmissions: {},
          senderToPlayer: { "s-maya": "p-maya" },
          demotedPlayerId: "p_former_host",
          demotedReconnectToken: VALID_DEMOTION_TOKEN,
        },
        null,
      )!;

      const harness = createBridgeRouterHarness(hydrated.room, hydrated.playerReconnectTokens);
      const replies = harness.sendMessage({
        type: "REJOIN",
        playerId: "p_former_host",
        nickname: "Noam",
        reconnectToken: VALID_DEMOTION_TOKEN,
      });

      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        type: "JOIN_ACK",
        accepted: true,
        role: "player",
        playerId: "p_former_host",
        assignedNickname: "Noam",
      });
      const rejoined = harness.getRoom().players["p_former_host"]!;
      expect(rejoined.connected).toBe(true);
      expect(rejoined.score).toBe(185);
      expect(rejoined.streak).toBe(3);
      expect(rejoined.teamId).toBe("team_1");
      expect(harness.getRoom().submissions[2]?.["p_former_host"]?.rawName).toBe("Tamar");
      expect(Object.keys(harness.getRoom().players)).toEqual(["p_former_host", "p-maya"]);
    });

    it("allows demoted playing host to REJOIN a room at MAX_PLAYERS_PER_ROOM without ROOM_FULL", () => {
      const base = buildTransferBaseRoom({ phase: "input" });
      for (let i = 0; i < MAX_PLAYERS_PER_ROOM - 2; i += 1) {
        const id = `p-extra-${i}`;
        base.players[id] = makePlayer({ id, nickname: `Guest${i}` });
      }
      expect(Object.keys(base.players)).toHaveLength(MAX_PLAYERS_PER_ROOM);

      const hydrated = hydratePromotedRoomState(
        {
          hostToken: "rotated-host-token",
          hostEpoch: 2,
          promotedPlayerId: "p-maya",
          baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
          playerSubmissions: {},
          senderToPlayer: { "s-maya": "p-maya" },
          demotedPlayerId: "p_former_full",
          demotedReconnectToken: VALID_DEMOTION_TOKEN,
        },
        null,
      )!;
      expect(Object.keys(hydrated.room.players)).toHaveLength(MAX_PLAYERS_PER_ROOM);

      const harness = createBridgeRouterHarness(hydrated.room, hydrated.playerReconnectTokens);
      const replies = harness.sendMessage({
        type: "REJOIN",
        playerId: "p_former_full",
        nickname: "Noam",
        reconnectToken: VALID_DEMOTION_TOKEN,
      });

      expect(replies[0]).toMatchObject({
        type: "JOIN_ACK",
        accepted: true,
        role: "player",
        playerId: "p_former_full",
      });
      expect(harness.getRoom().players["p_former_full"]?.connected).toBe(true);
    });

    it("allows demoted non-playing host to REJOIN as spectator even when allowSpectators is false", () => {
      const base = buildTransferBaseRoom({
        phase: "input",
        hostPlays: false,
        allowSpectators: false,
      });
      const hydrated = hydratePromotedRoomState(
        {
          hostToken: "rotated-host-token",
          hostEpoch: 2,
          promotedPlayerId: "p-maya",
          baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
          playerSubmissions: {},
          senderToPlayer: { "s-maya": "p-maya" },
          demotedPlayerId: "p_former_spec",
          demotedReconnectToken: VALID_DEMOTION_TOKEN,
        },
        null,
      )!;

      const harness = createBridgeRouterHarness(hydrated.room, hydrated.playerReconnectTokens);
      const replies = harness.sendMessage({
        type: "REJOIN",
        playerId: "p_former_spec",
        nickname: "Noam",
        reconnectToken: VALID_DEMOTION_TOKEN,
        asSpectator: true,
      });

      expect(replies[0]).toMatchObject({
        type: "JOIN_ACK",
        accepted: true,
        role: "spectator",
        playerId: "p_former_spec",
      });
      expect(harness.getRoom().spectators?.["p_former_spec"]?.connected).toBe(true);
    });

    it("still rejects reserved host_* IDs and mismatched tokens on REJOIN", () => {
      const base = buildTransferBaseRoom({ phase: "input" });
      const hydrated = hydratePromotedRoomState(
        {
          hostToken: "rotated-host-token",
          hostEpoch: 2,
          promotedPlayerId: "p-maya",
          baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
          playerSubmissions: {},
          senderToPlayer: { "s-maya": "p-maya" },
          demotedPlayerId: "p_former_host",
          demotedReconnectToken: VALID_DEMOTION_TOKEN,
        },
        null,
      )!;

      const harness = createBridgeRouterHarness(hydrated.room, hydrated.playerReconnectTokens);
      const reservedReply = harness.sendMessage({
        type: "REJOIN",
        playerId: "host_ABCD2",
        nickname: "Impostor",
        reconnectToken: VALID_DEMOTION_TOKEN,
      });
      expect(reservedReply[0]).toMatchObject({
        type: "JOIN_ACK",
        accepted: false,
        reasonCode: "RESERVED_PLAYER_ID",
      });

      const badTokenReply = harness.sendMessage({
        type: "REJOIN",
        playerId: "p_former_host",
        nickname: "Noam",
        reconnectToken: "0000000000000000000000000000000000000000000000000000000000000000",
      });
      expect(badTokenReply[0]).toMatchObject({
        type: "JOIN_ACK",
        accepted: false,
        reasonCode: "INVALID_REJOIN",
      });
    });
  });

  describe("lifecycle handleManualHostTransfer & handleHostPromotion", () => {
    async function mountHostAndTriggerManualTransfer(options: { hostPlays: boolean }) {
      await loadNameDatabaseForCountry("IL");
      localStorage.setItem("namesis_how_to_play_seen_v1", "1");
      localStorage.setItem(
        "namesis_host_settings_v1",
        JSON.stringify({ hostPlays: options.hostPlays }),
      );
      const root = document.createElement("div");
      document.body.appendChild(root);

      type HostCallbacks = Parameters<typeof hostTransportMod.createHostTransport>[0];
      const hostHolder: { callbacks: HostCallbacks | null } = { callbacks: null };
      const transferHostSpy = vi.fn(async () => ({
        ok: true as const,
        demotedPlayerId: "p_demoted_host_1",
        demotedReconnectToken: VALID_DEMOTION_TOKEN,
      }));
      const clientConnectSpy = vi.fn();

      const mockHostMod = {
        ...hostTransportMod,
        createHostTransport: ((callbacks: HostCallbacks) => {
          hostHolder.callbacks = callbacks;
          return {
            status: "ready" as const,
            isRelayActive: true,
            roomCode: "ABCD2",
            relayHostToken: "host-tok-1",
            relayPlayerSenders: { "p-maya": "s-maya" },
            playerReconnectTokens: {},
            start: vi.fn((code: string) => {
              callbacks.onPeerStatusChange("ready", code);
            }),
            reconnect: vi.fn(),
            broadcast: vi.fn(),
            transferHost: transferHostSpy,
            kickPeer: vi.fn(),
            dispose: vi.fn(),
          };
        }) as typeof hostTransportMod.createHostTransport,
      };

      const mockClientMod = {
        ...clientTransportMod,
        createClientTransport: (() => ({
          status: "connecting" as const,
          isLocalTab: false,
          reconnectState: {
            state: "idle" as const,
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          },
          connect: clientConnectSpy,
          reconnect: vi.fn(),
          submitGuess: vi.fn(async () => true),
          leave: vi.fn(),
          dispose: vi.fn(),
        })) as unknown as typeof clientTransportMod.createClientTransport,
      };

      vi.spyOn(hostTransportLoader, "get").mockReturnValue(mockHostMod);
      vi.spyOn(hostTransportLoader, "load").mockResolvedValue(mockHostMod);
      vi.spyOn(clientTransportLoader, "get").mockReturnValue(mockClientMod);
      vi.spyOn(clientTransportLoader, "load").mockResolvedValue(mockClientMod);

      const dispose = mountNamesisApp(root);

      const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
      if (hostNickInput) {
        hostNickInput.value = "Noam";
        hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();

      await vi.waitFor(() => {
        expect(hostHolder.callbacks).not.toBeNull();
      });

      const hostPlaysSwitch = root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays");
      if (hostPlaysSwitch) {
        const isChecked = hostPlaysSwitch.getAttribute("aria-checked") === "true";
        if (isChecked !== options.hostPlays) {
          hostPlaysSwitch.click();
        }
      }

      // Join a connected human guest so the Make Host button renders
      hostHolder.callbacks!.onClientJoin("p-maya", "Maya", false);

      await vi.waitFor(() => {
        expect(
          root.querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]'),
        ).not.toBeNull();
      });

      // Two-step Make Host confirmation click
      const transferBtn = root.querySelector<HTMLButtonElement>(
        '[data-transfer-host-player-id="p-maya"]',
      )!;
      transferBtn.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')?.click();

      await vi.waitFor(() => {
        expect(clientConnectSpy).toHaveBeenCalledTimes(1);
      });

      return { dispose, transferHostSpy, clientConnectSpy };
    }

    it("passes isRejoin, demotedPlayerId, and demotedReconnectToken when a playing host transfers control", async () => {
      const { dispose, transferHostSpy, clientConnectSpy } =
        await mountHostAndTriggerManualTransfer({ hostPlays: true });

      expect(transferHostSpy).toHaveBeenCalledWith("p-maya");
      const [code, playerId, _nick, isRejoin, reconnectToken, _avatar, asSpectator] =
        clientConnectSpy.mock.calls[0]!;
      expect(typeof code).toBe("string");
      expect(playerId).toBe("p_demoted_host_1");
      expect(isRejoin).toBe(true);
      expect(reconnectToken).toBe(VALID_DEMOTION_TOKEN);
      expect(asSpectator).toBeUndefined();
      dispose();
    });

    it("passes isRejoin, demotedPlayerId, demotedReconnectToken, and asSpectator=true when a non-playing host transfers control", async () => {
      const { dispose, transferHostSpy, clientConnectSpy } =
        await mountHostAndTriggerManualTransfer({ hostPlays: false });

      expect(transferHostSpy).toHaveBeenCalledWith("p-maya");
      const [code, playerId, _nick, isRejoin, reconnectToken, _avatar, asSpectator] =
        clientConnectSpy.mock.calls[0]!;
      expect(typeof code).toBe("string");
      expect(playerId).toBe("p_demoted_host_1");
      expect(isRejoin).toBe(true);
      expect(reconnectToken).toBe(VALID_DEMOTION_TOKEN);
      expect(asSpectator).toBe(true);
      dispose();
    });

    it("seeds demotedReconnectToken into HostTransport.start on handleHostPromotion", async () => {
      await loadNameDatabaseForCountry("IL");
      localStorage.setItem("namesis_how_to_play_seen_v1", "1");
      const root = document.createElement("div");
      document.body.appendChild(root);

      type ClientCallbacks = Parameters<typeof clientTransportMod.createClientTransport>[0];
      const clientHolder: { callbacks: ClientCallbacks | null } = { callbacks: null };
      const hostStartSpy = vi.fn();

      const mockClientMod = {
        ...clientTransportMod,
        createClientTransport: ((callbacks: ClientCallbacks) => {
          clientHolder.callbacks = callbacks;
          return {
            status: "ready" as const,
            isLocalTab: false,
            reconnectState: { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null },
            connect: vi.fn(),
            reconnect: vi.fn(),
            submitGuess: vi.fn(async () => true),
            leave: vi.fn(),
            dispose: vi.fn(),
          };
        }) as unknown as typeof clientTransportMod.createClientTransport,
      };
      const mockHostMod = {
        ...hostTransportMod,
        createHostTransport: (() => ({
          status: "ready" as const,
          isRelayActive: true,
          roomCode: "ABCD2",
          relayHostToken: "rotated-host-token",
          relayPlayerSenders: {},
          playerReconnectTokens: {},
          start: hostStartSpy,
          reconnect: vi.fn(),
          broadcast: vi.fn(),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        })) as typeof hostTransportMod.createHostTransport,
      };

      vi.spyOn(clientTransportLoader, "get").mockReturnValue(mockClientMod);
      vi.spyOn(clientTransportLoader, "load").mockResolvedValue(mockClientMod);
      vi.spyOn(hostTransportLoader, "get").mockReturnValue(mockHostMod);
      vi.spyOn(hostTransportLoader, "load").mockResolvedValue(mockHostMod);

      const dispose = mountNamesisApp(root);

      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
      if (roomInput) {
        roomInput.value = "ABCD2";
        roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (nickInput) {
        nickInput.value = "Maya";
        nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

      await vi.waitFor(() => {
        expect(clientHolder.callbacks).not.toBeNull();
      });

      const base = buildTransferBaseRoom({ phase: "lobby" });
      clientHolder.callbacks?.onJoinAck({
        type: "JOIN_ACK",
        accepted: true,
        playerId: "p-maya",
        reconnectToken: VALID_DEMOTION_TOKEN,
      });
      clientHolder.callbacks?.onRoomSync(base, Date.now());

      clientHolder.callbacks?.onHostPromotion?.({
        hostToken: "rotated-host-token",
        hostEpoch: 2,
        promotedPlayerId: "p-maya",
        baseRoom: { room: base as unknown as Record<string, unknown>, serverNow: Date.now() },
        playerSubmissions: {},
        senderToPlayer: { "s-maya": "p-maya" },
        demotedPlayerId: "p_former_host_seeded",
        demotedReconnectToken: VALID_DEMOTION_TOKEN,
      });

      await vi.waitFor(() => {
        expect(hostStartSpy).toHaveBeenCalledTimes(1);
      });

      expect(hostStartSpy).toHaveBeenCalledWith(
        "ABCD2",
        "rotated-host-token",
        {},
        { p_former_host_seeded: VALID_DEMOTION_TOKEN },
      );
      dispose();
    });
  });
});
