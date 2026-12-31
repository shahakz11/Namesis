import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState, sanitizeRoomForPeer } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import type { ClientTransport, createClientTransport } from "@/network/clientTransport";
import type { Player, RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { clientTransportLoader } from "./loaders/screenLoaders";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

type ClientCallbacks = Parameters<typeof createClientTransport>[0];

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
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

function makePodiumRoom(playerId: string, nickname: string): RoomState {
  const room = createRoomState("PDM42", {
    country: "IL",
    roundsCount: 3,
    roundDurationSec: 30,
    hostPlays: false,
  });
  room.phase = "podium";
  room.round = 3;
  room.version = 10;
  room.players = {
    [playerId]: makePlayer({ id: playerId, nickname, score: 180, ready: false }),
    bot_1: makePlayer({ id: "bot_1", nickname: "Bot", isBot: true, score: 120, ready: true }),
  };
  return room;
}

describe("Podium ready check offline feedback", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState({}, "", "/?room=PDM42");
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    clientTransportLoader.reset();
    container.remove();
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("shows app.readySendFailed toast and leaves local ready state unchanged when clientTransport.setReady returns false on the podium", async () => {
    await setLocale("en", { includeDeferred: true });

    const setReadyMock = vi.fn((_ready: boolean) => false);

    clientTransportLoader.register({
      createClientTransport: ((callbacks: ClientCallbacks) => {
        const mockTransport: ClientTransport = {
          status: "ready",
          isLocalTab: true,
          reconnectState: {
            state: "idle",
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          },
          connect: vi.fn((_roomCode, playerId, nickname) => {
            const podiumRoom = makePodiumRoom(playerId, nickname);
            callbacks.onStatusChange("ready");
            callbacks.onJoinAck({
              type: "JOIN_ACK",
              accepted: true,
              playerId,
              role: "player",
              assignedNickname: nickname,
              room: sanitizeRoomForPeer(podiumRoom, playerId),
            });
          }),
          reconnect: vi.fn(() => true),
          updateAvatar: vi.fn(() => true),
          updateNickname: vi.fn(() => true),
          setReady: setReadyMock,
          claimSeat: vi.fn(() => true),
          sendReaction: vi.fn(() => true),
          submitGuess: vi.fn(async () => true),
          leave: vi.fn(),
          dispose: vi.fn(),
        };
        return mockTransport;
      }) as typeof createClientTransport,
    });

    const unmount = mountNamesisApp(container, { locale: "en" });
    try {
      const nickInput = await vi.waitFor(() => {
        const input = container.querySelector<HTMLInputElement>("#inp-nick");
        expect(input).not.toBeNull();
        return input!;
      });
      nickInput.value = "Maya";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));

      const joinBtn = container.querySelector<HTMLButtonElement>("#btn-join-room");
      expect(joinBtn).not.toBeNull();
      joinBtn?.click();

      const readyBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("#btn-podium-ready");
        expect(btn).not.toBeNull();
        return btn!;
      });
      const counter = container.querySelector<HTMLElement>("#podium-ready-counter");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
      expect(counter?.textContent).toContain("0/1");

      // Offline / disconnected send fails -> shows toast and does NOT mutate local ready state
      readyBtn.click();
      expect(setReadyMock).toHaveBeenCalledWith(true);
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
      expect(counter?.textContent).toContain("0/1");

      const toast = container.querySelector<HTMLElement>("#toast-banner");
      expect(toast?.textContent).toContain(t("app.readySendFailed"));

      // Once transport recovers (returns true), clicking ready updates local UI
      setReadyMock.mockReturnValue(true);
      readyBtn.click();
      expect(setReadyMock).toHaveBeenCalledTimes(2);
      expect(readyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(counter?.textContent).toContain("1/1");
    } finally {
      unmount();
    }
  });
});
