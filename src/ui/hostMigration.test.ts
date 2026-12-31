import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as botsEngine from "@/engine/bots";
import * as databaseMod from "@/engine/database";
import { loadNameDatabaseForCountry } from "@/engine/database";
import { areAllActiveSubmitted, createRoomState, disambiguateNickname } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import * as clientTransportMod from "@/network/clientTransport";
import * as hostTransportMod from "@/network/hostTransport";
import { createHostTransport } from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  registerDiagnosticSink,
} from "@/telemetry/diagnostics";
import type { RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { hydratePromotedRoomState } from "./hostTransportBridge";
import { botsLoader } from "./loaders/engineLoaders";
import { clientTransportLoader, hostTransportLoader } from "./loaders/screenLoaders";
import { createHostReconnectingOverlay, openExitConfirmModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));
vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => {}),
    toDataURL: vi.fn(async () => "data:image/png;base64,"),
  },
  toCanvas: vi.fn(async () => {}),
  toDataURL: vi.fn(async () => "data:image/png;base64,"),
}));

function buildLobbyRoom(): RoomState {
  const room = createRoomState("ABCD2", {
    hostPlays: true,
    country: "IL",
    roundsCount: 5,
    roundDurationSec: 45,
  });
  room.players["host_ABCD2"] = {
    id: "host_ABCD2",
    nickname: "Noam",
    avatarEmoji: "🦁",
    avatarColor: "indigo",
    score: 120,
    streak: 1,
    isHost: true,
    isBot: false,
    connected: true,
    ready: true,
    joinedMidRound: false,
    validRounds: 1,
    firstPlaceCount: 1,
    bestRarityCount: 10,
  };
  room.players["p-maya"] = {
    id: "p-maya",
    nickname: "Maya",
    avatarEmoji: "🦊",
    avatarColor: "amber",
    score: 95,
    streak: 2,
    isHost: false,
    isBot: false,
    connected: true,
    ready: true,
    joinedMidRound: false,
    validRounds: 1,
    firstPlaceCount: 0,
    bestRarityCount: 25,
  };
  room.players["p-offline"] = {
    id: "p-offline",
    nickname: "OfflineDan",
    avatarEmoji: "🐼",
    avatarColor: "emerald",
    score: 40,
    streak: 0,
    isHost: false,
    isBot: false,
    connected: false,
    ready: false,
    joinedMidRound: false,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
  };
  room.players["bot-1"] = {
    id: "bot-1",
    nickname: "BotNova",
    avatarEmoji: "🚀",
    avatarColor: "violet",
    score: 60,
    streak: 0,
    isHost: false,
    isBot: true,
    connected: true,
    ready: true,
    joinedMidRound: false,
    validRounds: 1,
    firstPlaceCount: 0,
    bestRarityCount: 40,
  };
  return room;
}

describe("host migration, manual transfer UI, and failover overlays", () => {
  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    await setLocale("en", { includeDeferred: true });
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("hydrates promoted room state with preserved scores, active submissions, and host ownership", () => {
    const base = buildLobbyRoom();
    base.phase = "input";
    base.round = 2;
    base.version = 7;

    const promotion: HostPromotionPayload = {
      hostToken: "rotated-host-token-123",
      hostEpoch: 2,
      promotedPlayerId: "p-maya",
      baseRoom: {
        room: base as unknown as Record<string, unknown>,
        serverNow: Date.now(),
      },
      playerSubmissions: {
        "p-maya": {
          playerId: "p-maya",
          rawName: "Tamar",
          normalizedName: "tamar",
          submittedAt: 12345,
        },
        "p-offline": {
          playerId: "p-offline",
          rawName: "Omer",
          normalizedName: "omer",
          submittedAt: 12350,
        },
      },
      senderToPlayer: {
        "sender-maya": "p-maya",
        "sender-offline": "p-offline",
      },
    };

    const hydrated = hydratePromotedRoomState(promotion, null);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.promotedNickname).toBe("Maya");
    expect(hydrated?.room.players["host_ABCD2"]?.isHost).toBe(false);
    expect(hydrated?.room.players["p-maya"]?.isHost).toBe(true);
    expect(hydrated?.room.players["p-maya"]?.score).toBe(95);
    expect(hydrated?.room.submissions[2]?.["p-maya"]?.rawName).toBe("Tamar");
    expect(hydrated?.room.submissions[2]?.["p-offline"]?.rawName).toBe("Omer");
    expect(hydrated?.room.submittedPlayerIds).toContain("p-maya");
    expect(hydrated?.room.submittedPlayerIds).toContain("p-offline");
    expect(hydrated?.room.version).toBe(8);
    expect(hydrated?.relayPlayerSenders).toEqual({
      "p-offline": "sender-offline",
    });
  });

  it("renders Auto-failover active pill and Make Host two-step confirmation only on connected human guests", () => {
    const room = buildLobbyRoom();
    const onTransferHost = vi.fn();

    const lobby = createLobbyScreen(
      room,
      "host",
      "host_ABCD2",
      "ready",
      "https://namesis.netlify.app",
      "Noam",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateNickname: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onToggleReady: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onTransferHost,
        onToggleRoomLock: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onReconnect: vi.fn(),
      },
      {
        soloMode: false,
        locale: "en",
        relayFailoverActive: true,
      },
    );
    document.body.appendChild(lobby.element);

    // Emerald Auto-failover active pill visible in Players header
    const pill = lobby.element.querySelector<HTMLElement>("#lobby-auto-failover-pill");
    expect(pill).not.toBeNull();
    expect(pill?.hidden).toBe(false);
    expect(pill?.textContent).toContain(t("lobby.autoFailoverActive"));

    // Make Host button appears ONLY on connected human guest Maya
    const makeHostBtns = lobby.element.querySelectorAll<HTMLButtonElement>(
      "[data-transfer-host-btn]",
    );
    expect(makeHostBtns).toHaveLength(1);
    expect(
      makeHostBtns[0]?.closest("[data-lobby-player-id]")?.getAttribute("data-lobby-player-id"),
    ).toBe("p-maya");

    // Step 1: click Make Host -> arms inline confirmation row with <bdi> nickname
    makeHostBtns[0]?.click();
    const mayaRow = lobby.element.querySelector<HTMLElement>('[data-lobby-player-id="p-maya"]');
    const confirmBtn = mayaRow?.querySelector<HTMLButtonElement>(
      '[data-confirm-transfer-host-id="p-maya"]',
    );
    const cancelBtn = mayaRow?.querySelector<HTMLButtonElement>(
      '[data-cancel-transfer-host-id="p-maya"]',
    );
    expect(confirmBtn).not.toBeNull();
    expect(cancelBtn).not.toBeNull();
    expect(mayaRow?.querySelector("bdi")?.textContent).toBe("Maya");

    // Cancel via Escape disarms without calling onTransferHost
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(lobby.element.querySelector('[data-confirm-transfer-host-id="p-maya"]')).toBeNull();
    expect(onTransferHost).not.toHaveBeenCalled();

    // Re-arm and confirm -> calls onTransferHost("p-maya")
    lobby.element.querySelector<HTMLButtonElement>("[data-transfer-host-btn]")?.click();
    lobby.element
      .querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')
      ?.click();
    expect(onTransferHost).toHaveBeenCalledTimes(1);
    expect(onTransferHost).toHaveBeenCalledWith("p-maya");

    // Patching with relayFailoverActive=false hides pill and Make Host buttons (PeerJS-only fallback)
    lobby.patch(room, "ready", undefined, false);
    expect(pill?.hidden).toBe(true);
    expect(lobby.element.querySelectorAll("[data-transfer-host-btn]")).toHaveLength(0);

    lobby.dispose();
  });

  it("renders migrating state in createHostReconnectingOverlay and preserves offline fallback copy", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const overlay = createHostReconnectingOverlay(container, {
      onRetry: vi.fn(),
      onReturnHome: vi.fn(),
    });

    overlay.update({
      status: "migrating",
      attempt: 1,
      maxAttempts: 3,
      reason: null,
    });

    expect(container.textContent).toContain(t("modals.reconnect.migratingTitle"));
    expect(container.textContent).toContain(t("modals.reconnect.migratingDesc"));

    // PeerJS-only / unrecoverable offline state still renders existing offline copy
    overlay.update({
      status: "offline",
      attempt: 3,
      maxAttempts: 3,
      reason: "connection_lost",
    });
    expect(container.textContent).toContain(t("modals.reconnect.lostTitle"));

    overlay.close();
  });

  it("shows host-transfer copy in exit confirmation modal when willTransferHost is true", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const modal = openExitConfirmModal(container, {
      isHost: true,
      soloMode: false,
      willTransferHost: true,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });

    expect(container.textContent).toContain(t("modals.exit.titleHostTransfer"));
    expect(container.textContent).toContain(t("modals.exit.hostTransferDesc"));
    expect(container.textContent).toContain(t("modals.exit.confirmHostTransfer"));
    modal.close();
  });

  it("hostTransport sends host_leave on handoff without sending host_close on subsequent dispose", async () => {
    const postedActions: string[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (parsed.action) postedActions.push(parsed.action);
      if (parsed.action === "host_open") {
        return new Response(JSON.stringify({ ok: true, hostEpoch: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (parsed.action === "host_leave") {
        return new Response(JSON.stringify({ ok: true, transferred: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const onHostSuperseded = vi.fn();
    const transport = createHostTransport(
      {
        onPeerStatusChange: vi.fn(),
        onClientJoin: vi.fn(() => ({ accepted: true })),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onPeerDisconnected: vi.fn(),
        onHostSuperseded,
      },
      {
        relayFetch: fetchMock,
        relayEndpoint: "/api/room",
        eagerPeerFallback: false,
      },
    );

    transport.start("HAND1");
    await vi.waitFor(() => {
      expect(transport.isRelayActive).toBe(true);
    });

    const left = await transport.leaveRoom?.({ handoff: true });
    expect(left).toBe(true);
    transport.dispose();

    expect(postedActions).toContain("host_leave");
    expect(postedActions).not.toContain("host_close");
  });

  it("removes former host in lobby phase, strips its ID from submittedPlayerIds, and avoids nickname suffix on rejoin", () => {
    const base = buildLobbyRoom();
    base.phase = "lobby";
    base.submittedPlayerIds = ["host_ABCD2", "p-maya"];

    const promotion: HostPromotionPayload = {
      hostToken: "rotated-lobby-token",
      hostEpoch: 2,
      promotedPlayerId: "p-maya",
      baseRoom: {
        room: base as unknown as Record<string, unknown>,
        serverNow: Date.now(),
      },
      playerSubmissions: {},
      senderToPlayer: {
        "sender-maya": "p-maya",
      },
    };

    const hydrated = hydratePromotedRoomState(promotion, null);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.room.players["host_ABCD2"]).toBeUndefined();
    expect(hydrated?.room.submittedPlayerIds).not.toContain("host_ABCD2");
    expect(hydrated?.room.submittedPlayerIds).toContain("p-maya");
    expect(hydrated?.room.players["p-maya"]?.isHost).toBe(true);
    expect(hydrated?.room.players["p-maya"]?.connected).toBe(true);
    expect(hydrated?.room.players["p-maya"]?.ready).toBe(true);
    expect(hydrated?.room.players["bot-1"]?.connected).toBe(true);
    expect(hydrated?.room.players["bot-1"]?.ready).toBe(true);

    // Transferring former host rejoins with a fresh player ID and keeps exact original nickname
    const rejoinedNickname = disambiguateNickname(
      "Noam",
      hydrated?.room.players ?? {},
      undefined,
      "en",
    );
    expect(rejoinedNickname).toBe("Noam");
  });

  it("marks former host and absent non-bot humans disconnected in input phase while preserving history and enabling early completion", () => {
    const base = buildLobbyRoom();
    base.phase = "input";
    base.round = 2;
    base.players["p-absent-human"] = {
      id: "p-absent-human",
      nickname: "Yael",
      avatarEmoji: "🐙",
      avatarColor: "pink",
      score: 85,
      streak: 3,
      isHost: false,
      isBot: false,
      connected: true,
      ready: true,
      joinedMidRound: false,
      validRounds: 2,
      firstPlaceCount: 1,
      bestRarityCount: 15,
    };
    base.submissions[1] = {
      host_ABCD2: {
        playerId: "host_ABCD2",
        rawName: "Ariel",
        normalizedName: "ariel",
        submittedAt: 1000,
      },
      "p-absent-human": {
        playerId: "p-absent-human",
        rawName: "Lior",
        normalizedName: "lior",
        submittedAt: 1005,
      },
    };
    base.submissions[2] = {
      "bot-1": {
        playerId: "bot-1",
        rawName: "Shira",
        normalizedName: "shira",
        submittedAt: 2000,
      },
    };
    base.submittedPlayerIds = ["bot-1"];

    const promotion: HostPromotionPayload = {
      hostToken: "rotated-input-token",
      hostEpoch: 2,
      promotedPlayerId: "p-maya",
      baseRoom: {
        room: base as unknown as Record<string, unknown>,
        serverNow: Date.now(),
      },
      playerSubmissions: {
        "p-maya": {
          playerId: "p-maya",
          rawName: "Tamar",
          normalizedName: "tamar",
          submittedAt: 2010,
        },
      },
      senderToPlayer: {
        "sender-maya": "p-maya",
      },
    };

    const hydrated = hydratePromotedRoomState(promotion, null);
    expect(hydrated).not.toBeNull();
    const room = hydrated?.room;
    expect(room).toBeDefined();
    if (!room) return;

    // Former host and absent non-bot human are marked disconnected + not ready, with stats & history preserved
    expect(room.players["host_ABCD2"]?.connected).toBe(false);
    expect(room.players["host_ABCD2"]?.ready).toBe(false);
    expect(room.players["host_ABCD2"]?.isHost).toBe(false);
    expect(room.players["host_ABCD2"]?.score).toBe(120);
    expect(room.players["host_ABCD2"]?.streak).toBe(1);
    expect(room.submissions[1]?.["host_ABCD2"]?.rawName).toBe("Ariel");

    expect(room.players["p-absent-human"]?.connected).toBe(false);
    expect(room.players["p-absent-human"]?.ready).toBe(false);
    expect(room.players["p-absent-human"]?.score).toBe(85);
    expect(room.players["p-absent-human"]?.streak).toBe(3);
    expect(room.submissions[1]?.["p-absent-human"]?.rawName).toBe("Lior");

    // Newly promoted host and bots remain untouched
    expect(room.players["p-maya"]?.isHost).toBe(true);
    expect(room.players["p-maya"]?.connected).toBe(true);
    expect(room.players["p-maya"]?.ready).toBe(true);
    expect(room.players["bot-1"]?.connected).toBe(true);
    expect(room.players["bot-1"]?.ready).toBe(true);

    // Early completion triggers even though departed former host and absent human did not submit
    expect(areAllActiveSubmitted(room)).toBe(true);
  });

  async function mountAndPromoteInputRound(options: {
    baseRoom: RoomState;
    playerSubmissions?: Record<string, Record<string, unknown>>;
    senderToPlayer?: Record<string, string>;
  }): Promise<{
    root: HTMLDivElement;
    dispose: () => void;
    getLastBroadcastRoom: () => RoomState | null;
    broadcasts: RoomState[];
  }> {
    await loadNameDatabaseForCountry("IL");
    const root = document.createElement("div");
    document.body.appendChild(root);

    type ClientCallbacks = Parameters<typeof clientTransportMod.createClientTransport>[0];
    const clientHolder: { callbacks: ClientCallbacks | null } = { callbacks: null };
    const broadcasts: RoomState[] = [];

    const mockClientMod = {
      ...clientTransportMod,
      createClientTransport: ((callbacks: ClientCallbacks) => {
        clientHolder.callbacks = callbacks;
        return {
          status: "connected" as const,
          isLocalTab: false,
          reconnectState: {
            status: "connected" as const,
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          },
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
        roomCode: options.baseRoom.code,
        relayHostToken: "rotated-host-token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(),
        reconnect: vi.fn(),
        broadcast: vi.fn((nextRoom: RoomState) => {
          broadcasts.push(structuredClone(nextRoom));
        }),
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
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
    if (roomInput) {
      roomInput.value = options.baseRoom.code;
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "Maya";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    joinBtn?.click();

    await vi.waitFor(() => {
      expect(clientHolder.callbacks).not.toBeNull();
    });

    clientHolder.callbacks?.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p-maya",
      reconnectToken: "tok-maya",
    });
    clientHolder.callbacks?.onRoomSync(options.baseRoom, Date.now());

    const promotion: HostPromotionPayload = {
      hostToken: "rotated-host-token",
      hostEpoch: 2,
      promotedPlayerId: "p-maya",
      baseRoom: {
        room: options.baseRoom as unknown as Record<string, unknown>,
        serverNow: Date.now(),
      },
      playerSubmissions: options.playerSubmissions ?? {},
      senderToPlayer: options.senderToPlayer ?? {
        "sender-maya": "p-maya",
      },
    };

    clientHolder.callbacks?.onHostPromotion?.(promotion);

    return {
      root,
      dispose,
      getLastBroadcastRoom: () => broadcasts[broadcasts.length - 1] ?? null,
      broadcasts,
    };
  }

  it("finalizes input round immediately on host promotion when all remaining connected players already submitted", async () => {
    const base = buildLobbyRoom();
    base.phase = "input";
    base.round = 1;
    base.roundToken = 3;
    base.constraint = "none";
    base.roundTotalDurationMs = 45_000;
    base.roundRemainingMs = 30_000;
    base.roundEndsAt = Date.now() + 30_000;
    base.submissions[1] = {
      "bot-1": {
        playerId: "bot-1",
        rawName: "Tamar",
        normalizedName: "tamar",
        submittedAt: Date.now() - 2000,
      },
    };
    base.submittedPlayerIds = ["bot-1"];

    const { dispose, broadcasts } = await mountAndPromoteInputRound({
      baseRoom: base,
      playerSubmissions: {
        "p-maya": {
          playerId: "p-maya",
          rawName: "Noa",
          normalizedName: "noa",
          submittedAt: Date.now() - 1000,
        },
      },
    });

    await vi.waitFor(() => {
      expect(broadcasts.some((r) => r.phase === "finalizing" || r.phase === "results")).toBe(true);
    });

    dispose();
  });

  it("reschedules only unsubmitted bots within remaining window on active input failover", async () => {
    vi.useFakeTimers();
    const base = buildLobbyRoom();
    base.phase = "input";
    base.round = 1;
    base.roundToken = 4;
    base.constraint = "none";
    base.roundTotalDurationMs = 45_000;
    base.roundRemainingMs = 12_000;
    base.roundEndsAt = Date.now() + 12_000;
    base.players["bot-2"] = {
      id: "bot-2",
      nickname: "BotLuna",
      avatarEmoji: "🦉",
      avatarColor: "sky",
      score: 0,
      streak: 0,
      isHost: false,
      isBot: true,
      connected: true,
      ready: true,
      joinedMidRound: false,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    // bot-1 already submitted; bot-2 and p-maya have not
    base.submissions[1] = {
      "bot-1": {
        playerId: "bot-1",
        rawName: "Tamar",
        normalizedName: "tamar",
        submittedAt: Date.now() - 3000,
      },
    };
    base.submittedPlayerIds = ["bot-1"];

    const computeDelaySpy = vi.fn(() => 2500);
    const pickGuessSpy = vi.fn(() => "נועה");
    const mockBots = {
      ...botsEngine,
      computeBotDelayMs: computeDelaySpy,
      pickBotGuess: pickGuessSpy,
    };
    vi.spyOn(botsLoader, "get").mockReturnValue(mockBots);
    vi.spyOn(botsLoader, "load").mockResolvedValue(mockBots);

    const { dispose, getLastBroadcastRoom } = await mountAndPromoteInputRound({
      baseRoom: base,
    });

    // Only the unsubmitted bot (bot-2) was scheduled with the ~12s remaining window
    expect(pickGuessSpy).toHaveBeenCalledTimes(1);
    expect(computeDelaySpy).toHaveBeenCalledTimes(1);
    expect(computeDelaySpy).toHaveBeenCalledWith(12, 0, 1);

    // Advance fake timers past 2500ms so bot-2 submits
    await vi.advanceTimersByTimeAsync(2600);

    const latest = getLastBroadcastRoom();
    expect(latest?.submissions[1]?.["bot-1"]?.rawName).toBe("Tamar");
    expect(latest?.submissions[1]?.["bot-2"]?.rawName).toBe("נועה");
    expect(latest?.submittedPlayerIds).toContain("bot-1");
    expect(latest?.submittedPlayerIds).toContain("bot-2");

    dispose();
  });

  it("queues unsubmitted bots in paused input failover and submits them after the new host resumes", async () => {
    vi.useFakeTimers();
    const base = buildLobbyRoom();
    base.phase = "input";
    base.round = 1;
    base.roundToken = 5;
    base.constraint = "none";
    base.isPaused = true;
    base.roundTotalDurationMs = 45_000;
    base.roundRemainingMs = 15_000;
    base.roundEndsAt = null;
    base.players["bot-2"] = {
      id: "bot-2",
      nickname: "BotLuna",
      avatarEmoji: "🦉",
      avatarColor: "sky",
      score: 0,
      streak: 0,
      isHost: false,
      isBot: true,
      connected: true,
      ready: true,
      joinedMidRound: false,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    base.submissions[1] = {
      "bot-1": {
        playerId: "bot-1",
        rawName: "Tamar",
        normalizedName: "tamar",
        submittedAt: Date.now() - 4000,
      },
    };
    base.submittedPlayerIds = ["bot-1"];

    const computeDelaySpy = vi.fn(() => 2000);
    const pickGuessSpy = vi.fn(() => "עומר");
    const mockBots = {
      ...botsEngine,
      computeBotDelayMs: computeDelaySpy,
      pickBotGuess: pickGuessSpy,
    };
    vi.spyOn(botsLoader, "get").mockReturnValue(mockBots);
    vi.spyOn(botsLoader, "load").mockResolvedValue(mockBots);

    const { root, dispose, getLastBroadcastRoom } = await mountAndPromoteInputRound({
      baseRoom: base,
    });

    // Only unsubmitted bot-2 is queued with 15s window
    expect(pickGuessSpy).toHaveBeenCalledTimes(1);
    expect(computeDelaySpy).toHaveBeenCalledWith(15, 0, 1);

    // While paused, advancing time must NOT fire bot-2's submission
    await vi.advanceTimersByTimeAsync(5000);
    expect(getLastBroadcastRoom()?.submissions[1]?.["bot-2"]).toBeUndefined();

    // Unpause via host pause/resume button -> queued bot-2 fires after its 2000ms delay
    const pauseResumeBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    expect(pauseResumeBtn).not.toBeNull();
    pauseResumeBtn?.click();

    await vi.advanceTimersByTimeAsync(2100);
    expect(getLastBroadcastRoom()?.submissions[1]?.["bot-2"]?.rawName).toBe("עומר");
    expect(getLastBroadcastRoom()?.submissions[1]?.["bot-1"]?.rawName).toBe("Tamar");

    dispose();
  });

  it("reports ui.db_preload diagnostic when ensureHostDb fails during handleHostPromotion and ui.host_failover when exitRoomToHome handoff fails", async () => {
    __resetDiagnosticsForTests();
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => records.push(record));

    try {
      const base = buildLobbyRoom();
      base.phase = "lobby";
      base.settings.country = "US";
      base.players["p-omer"] = {
        id: "p-omer",
        nickname: "Omer",
        avatarEmoji: "🐸",
        avatarColor: "sky",
        score: 50,
        streak: 0,
        isHost: false,
        isBot: false,
        connected: true,
        ready: true,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 30,
      };

      const dbSpy = vi
        .spyOn(databaseMod, "loadNameDatabaseForCountry")
        .mockRejectedValueOnce(new Error("Simulated dataset network error"));

      const leaveRoomMock = vi.fn(async () => false);
      const fakeHost = {
        status: "ready" as const,
        roomCode: base.code,
        isRelayActive: true,
        relayHostToken: "rotated-host-token",
        start: vi.fn(),
        broadcast: vi.fn(),
        sendReactionBurst: vi.fn(),
        kickPeer: vi.fn(),
        reconnect: vi.fn(),
        leaveRoom: leaveRoomMock,
        dispose: vi.fn(),
      };
      vi.spyOn(hostTransportLoader, "get").mockReturnValue(hostTransportMod);
      vi.spyOn(hostTransportLoader, "load").mockResolvedValue(hostTransportMod);
      vi.spyOn(hostTransportMod, "createHostTransport").mockReturnValue(
        fakeHost as unknown as ReturnType<typeof createHostTransport>,
      );

      const clientHolder: {
        callbacks: Parameters<typeof clientTransportMod.createClientTransport>[0] | null;
      } = { callbacks: null };
      const fakeClient = {
        status: "ready" as const,
        isLocalTab: false,
        reconnectState: { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(async () => true),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
      vi.spyOn(clientTransportLoader, "get").mockReturnValue(clientTransportMod);
      vi.spyOn(clientTransportLoader, "load").mockResolvedValue(clientTransportMod);
      vi.spyOn(clientTransportMod, "createClientTransport").mockImplementation((cb) => {
        clientHolder.callbacks = cb;
        return fakeClient as unknown as ReturnType<typeof clientTransportMod.createClientTransport>;
      });

      const root = document.createElement("div");
      document.body.appendChild(root);
      const dispose = mountNamesisApp(root);

      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
      const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
      if (roomInput) {
        roomInput.value = base.code;
        roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (nickInput) {
        nickInput.value = "Maya";
        nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      joinBtn?.click();

      await vi.waitFor(() => {
        expect(clientHolder.callbacks).not.toBeNull();
      });

      clientHolder.callbacks?.onJoinAck({
        type: "JOIN_ACK",
        accepted: true,
        playerId: "p-maya",
        reconnectToken: "tok-maya",
      });
      clientHolder.callbacks?.onRoomSync(base, Date.now());

      // Promote Maya to host with US dataset preload rejecting
      clientHolder.callbacks?.onHostPromotion?.({
        hostToken: "rotated-host-token",
        hostEpoch: 2,
        promotedPlayerId: "p-maya",
        baseRoom: {
          room: base as unknown as Record<string, unknown>,
          serverNow: Date.now(),
        },
        playerSubmissions: {},
        senderToPlayer: { "sender-maya": "p-maya" },
      });

      await vi.waitFor(() => {
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "ui.db_preload",
            metadata: expect.objectContaining({
              failureStage: "host_promotion",
              country: "US",
              action: "host_promotion",
            }),
          }),
        );
      });
      expect(dbSpy).toHaveBeenCalled();

      // Trigger exitRoomToHome via exit button + confirm modal while a connected human guest exists
      const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
      expect(exitBtn).not.toBeNull();
      exitBtn?.click();
      const confirmExitBtn = document.querySelector<HTMLButtonElement>("#btn-confirm-exit");
      expect(confirmExitBtn).not.toBeNull();
      confirmExitBtn?.click();

      await vi.waitFor(() => {
        expect(leaveRoomMock).toHaveBeenCalledWith({ handoff: true });
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "ui.host_failover",
            level: "warn",
            metadata: expect.objectContaining({
              failureStage: "host_leave",
              transportMode: "relay",
              action: "host_leave",
              recoverable: true,
            }),
          }),
        );
      });

      dispose();
    } finally {
      unsubscribe();
      __resetDiagnosticsForTests();
    }
  });
});
