import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import { createHostTransport } from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import type { RoomState } from "@/types";
import { hydratePromotedRoomState } from "./hostTransportBridge";
import { createHostReconnectingOverlay, openExitConfirmModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";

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
    await setLocale("en", { includeDeferred: true });
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.innerHTML = "";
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
});
