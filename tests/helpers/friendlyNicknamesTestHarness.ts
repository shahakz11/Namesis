import { vi } from "vitest";
import * as roomEngine from "@/engine/room";
import type { createHostTransport, HostTransport } from "@/network/hostTransport";
import { getFallbackAvatar, type Player, type RoomState, type UiLocale } from "@/types";
import {
  type AppHostTransportContext,
  createAppHostTransportWithBridge,
} from "@/ui/hostTransportBridge";
import { roomEngineLoader } from "@/ui/loaders/engineLoaders";
import { makePlayer as makeBasePlayer } from "./roomFixtures";

export function makePlayer(overrides: Partial<Player> = {}): Player {
  const id = overrides.id ?? "p_guest";
  const fallback = getFallbackAvatar(id);
  return makeBasePlayer({
    id,
    nickname: overrides.nickname ?? "Alex",
    avatarEmoji: fallback.emoji,
    avatarColor: fallback.color,
    ready: false,
    ...overrides,
  });
}

export function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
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

export function createHostBridgeHarness(initialRoom: RoomState, locale: UiLocale = "en") {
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
