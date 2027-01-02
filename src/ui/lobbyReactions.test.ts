import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { type Player, REACTION_EMOJIS, type ReactionEmoji, type RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { createLobbyScreen } from "./screens/lobby";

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

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: overrides.id ?? "p1",
    nickname: overrides.nickname ?? "Maya",
    score: overrides.score ?? 0,
    isBot: overrides.isBot ?? false,
    isHost: overrides.isHost ?? false,
    connected: overrides.connected ?? true,
    joinedMidRound: overrides.joinedMidRound ?? false,
    streak: overrides.streak ?? 0,
    validRounds: overrides.validRounds ?? 0,
    firstPlaceCount: overrides.firstPlaceCount ?? 0,
    bestRarityCount: overrides.bestRarityCount ?? null,
    ...overrides,
  };
}

function makeLobbyRoom(
  overrides: Omit<Partial<RoomState>, "settings"> & {
    settings?: Partial<RoomState["settings"]>;
  } = {},
): RoomState {
  const room = createRoomState("LBY42", {
    country: "IL",
    roundsCount: 5,
    roundDurationSec: 30,
    hostPlays: false,
    ...overrides.settings,
  });
  room.phase = "lobby";
  room.players = overrides.players ?? {
    p_guest_1: makePlayer({ id: "p_guest_1", nickname: "Daniel" }),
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

function makeBaseCallbacks(onSendReaction?: (emoji: ReactionEmoji) => void) {
  return {
    onUpdateSettings: vi.fn(),
    onToggleHostPlays: vi.fn(),
    onHostNicknameChange: vi.fn(),
    onAddBot: vi.fn(),
    onKickPlayer: vi.fn(),
    onStartGame: vi.fn(),
    onSendReaction,
    onNotify: vi.fn(),
    onReconnect: vi.fn(),
  };
}

describe("Multiplayer lobby emoji reactions", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState({}, "", "/");
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("mounts #lobby-reaction-tray between playersCard and settingsCard in multiplayer host, player, and spectator lobbies", async () => {
    await setLocale("en");
    const room = makeLobbyRoom({
      spectators: {
        spec_1: { id: "spec_1", nickname: "Noa", connected: true, joinedAt: Date.now() },
      },
    });

    // Host view
    const onHostReact = vi.fn();
    const hostView = createLobbyScreen(
      room,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "Host",
      makeBaseCallbacks(onHostReact),
      { locale: "en" },
    );
    container.appendChild(hostView.element);

    const hostTray = hostView.element.querySelector<HTMLElement>("#lobby-reaction-tray");
    expect(hostTray).not.toBeNull();
    const hostRightColumn = hostTray?.parentElement;
    expect(hostRightColumn).not.toBeNull();
    const hostChildren = Array.from(hostRightColumn?.children ?? []);
    expect(hostChildren).toHaveLength(3);
    expect(hostChildren[1]).toBe(hostTray);
    expect(hostChildren[0]?.querySelector("#player-list")).not.toBeNull();
    expect(hostChildren[2]?.textContent).toContain("Game Settings");

    // Player view
    hostView.dispose();
    container.replaceChildren();
    const onPlayerReact = vi.fn();
    const playerView = createLobbyScreen(
      room,
      "player",
      "p_guest_1",
      "ready",
      "https://namesis.app/",
      "Daniel",
      makeBaseCallbacks(onPlayerReact),
      { locale: "en" },
    );
    container.appendChild(playerView.element);
    const playerTray = playerView.element.querySelector<HTMLElement>("#lobby-reaction-tray");
    expect(playerTray).not.toBeNull();
    expect(Array.from(playerTray?.parentElement?.children ?? [])[1]).toBe(playerTray);

    // Spectator view (settingsCard -> reactionTray -> playersCard)
    playerView.dispose();
    container.replaceChildren();
    const onSpectatorReact = vi.fn();
    const spectatorView = createLobbyScreen(
      room,
      "spectator",
      "spec_1",
      "ready",
      "https://namesis.app/",
      "Noa",
      makeBaseCallbacks(onSpectatorReact),
      { locale: "en" },
    );
    container.appendChild(spectatorView.element);
    const spectatorTray = spectatorView.element.querySelector<HTMLElement>("#lobby-reaction-tray");
    expect(spectatorTray).not.toBeNull();
    const spectatorChildren = Array.from(spectatorTray?.parentElement?.children ?? []);
    expect(spectatorChildren).toHaveLength(3);
    expect(spectatorChildren[1]).toBe(spectatorTray);
    spectatorView.dispose();
  });

  it("omits #lobby-reaction-tray in solo lobbies even if onSendReaction is supplied", async () => {
    await setLocale("en");
    const room = makeLobbyRoom({
      settings: { hostPlays: true },
      players: {
        host_LBY42: makePlayer({ id: "host_LBY42", nickname: "Maya", isHost: true }),
      },
    });
    const soloView = createLobbyScreen(
      room,
      "host",
      "host_LBY42",
      "ready",
      "https://namesis.app/",
      "Maya",
      makeBaseCallbacks(vi.fn()),
      { soloMode: true, locale: "en" },
    );
    container.appendChild(soloView.element);
    expect(soloView.element.querySelector("#lobby-reaction-tray")).toBeNull();
    soloView.dispose();
  });

  it("exposes accessible 44px emoji buttons in both Hebrew (RTL) and English (LTR), dispatches clicks, and cleans up highlight timers on dispose", async () => {
    vi.useFakeTimers();
    try {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale);
        const onSendReaction = vi.fn();
        const room = makeLobbyRoom();
        const view = createLobbyScreen(
          room,
          "host",
          null,
          "ready",
          "https://namesis.app/",
          "Host",
          makeBaseCallbacks(onSendReaction),
          { locale },
        );
        container.replaceChildren(view.element);

        const tray = view.element.querySelector<HTMLElement>("#lobby-reaction-tray");
        expect(tray).not.toBeNull();
        expect(tray?.getAttribute("role")).toBe("group");
        expect(tray?.getAttribute("aria-label")).toBeTruthy();
        expect(tray?.className).toContain("px-1");
        expect(tray?.className).toContain("sm:px-2.5");
        expect(tray?.className).toContain("gap-0.5");
        expect(tray?.className).toContain("sm:gap-1");

        const buttons = Array.from(tray?.querySelectorAll<HTMLButtonElement>("button") ?? []);
        expect(buttons).toHaveLength(REACTION_EMOJIS.length);
        for (const [idx, btn] of buttons.entries()) {
          expect(btn.textContent?.trim()).toBe(REACTION_EMOJIS[idx]);
          expect(btn.className).toContain("min-w-[44px]");
          expect(btn.className).toContain("min-h-[44px]");
          expect(btn.getAttribute("aria-label")).toBeTruthy();
          expect(btn.getAttribute("aria-pressed")).toBe("false");
        }

        buttons[0]?.click();
        expect(onSendReaction).toHaveBeenCalledTimes(1);
        expect(onSendReaction).toHaveBeenCalledWith("🔥");
        expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
        expect(buttons[0]?.classList.contains("reaction-tray-btn-active")).toBe(true);

        // Disposing clears active highlight immediately and cancels timer
        view.dispose();
        expect(buttons[0]?.getAttribute("aria-pressed")).toBe("false");
        expect(buttons[0]?.classList.contains("reaction-tray-btn-active")).toBe(false);
        vi.advanceTimersByTime(1_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a non-playing multiplayer host (hostPlays: false, localPlayerId: null) to react in lobby and clears overlay when game starts", async () => {
    await setLocale("en");
    const app = mountNamesisApp(container);
    try {
      const createRoomBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("#btn-create-room");
        expect(btn).not.toBeNull();
        return btn!;
      });
      createRoomBtn.click();

      const lobbyTray = await vi.waitFor(() => {
        const tray = container.querySelector<HTMLElement>("#lobby-reaction-tray");
        expect(tray).not.toBeNull();
        return tray!;
      });

      // Confirm hostPlays is false by default (non-playing host)
      const hostPlaysToggle = container.querySelector<HTMLButtonElement>("#btn-toggle-host-plays");
      expect(hostPlaysToggle?.getAttribute("aria-checked")).toBe("false");

      // Click the fire emoji button
      const fireBtn = lobbyTray.querySelector<HTMLButtonElement>(
        'button[data-reaction-emoji="🔥"]',
      );
      expect(fireBtn).not.toBeNull();
      fireBtn?.click();

      // Reaction overlay renders a burst node for the non-playing host
      const burstNode = await vi.waitFor(() => {
        const node = container.querySelector<HTMLElement>(
          '#reaction-overlay [data-reaction-node="true"]',
        );
        expect(node).not.toBeNull();
        return node!;
      });
      expect(burstNode.dataset["reactionEmoji"]).toBe("🔥");
      expect(burstNode.dataset["reactionPlayerId"]).toMatch(/^host_/);

      // Add 3 bots and start the game -> lobby unmounts and overlay bubbles are cleared
      const add3BotsBtn = container.querySelector<HTMLButtonElement>("#btn-add-3-bots");
      expect(add3BotsBtn).not.toBeNull();
      add3BotsBtn?.click();

      const startBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("#btn-start-game");
        expect(btn).not.toBeNull();
        expect(btn?.disabled).toBe(false);
        return btn!;
      });
      startBtn.click();

      await vi.waitFor(() => {
        expect(container.querySelector("#lobby-reaction-tray")).toBeNull();
        expect(
          container.querySelectorAll('#reaction-overlay [data-reaction-node="true"]'),
        ).toHaveLength(0);
      });
    } finally {
      app();
    }
  });

  it("omits #lobby-reaction-tray in solo quick-play lobby inside mountNamesisApp", async () => {
    await setLocale("en");
    const app = mountNamesisApp(container);
    try {
      const soloBtn = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
        expect(btn).not.toBeNull();
        return btn!;
      });
      soloBtn.click();

      await vi.waitFor(() => {
        expect(container.querySelector("#solo-setup-card")).not.toBeNull();
      });
      expect(container.querySelector("#lobby-reaction-tray")).toBeNull();
    } finally {
      app();
    }
  });

  it("hides #lobby-reaction-tray at 0 players and reveals it when a player joins or Host also plays is enabled", async () => {
    await setLocale("en");
    const emptyRoom = makeLobbyRoom({ players: {} });
    const lobby = createLobbyScreen(
      emptyRoom,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "Host",
      makeBaseCallbacks(vi.fn()),
      { locale: "en" },
    );
    container.appendChild(lobby.element);

    const tray = lobby.element.querySelector<HTMLElement>("#lobby-reaction-tray");
    expect(tray).not.toBeNull();
    expect(tray?.hidden).toBe(true);

    // A guest player joins -> tray becomes visible
    const withPlayer = makeLobbyRoom({
      players: {
        p1: makePlayer({ id: "p1", nickname: "Maya" }),
      },
    });
    lobby.patch(withPlayer, "ready");
    expect(tray?.hidden).toBe(false);

    // Player leaves -> back to 0 players -> tray hides again
    lobby.patch(makeLobbyRoom({ players: {} }), "ready");
    expect(tray?.hidden).toBe(true);

    // Host enables "Host also plays" (adds host player) -> tray becomes visible
    lobby.patch(
      makeLobbyRoom({
        settings: { hostPlays: true },
        players: {
          host_LBY42: makePlayer({ id: "host_LBY42", nickname: "Host", isHost: true }),
        },
      }),
      "ready",
    );
    expect(tray?.hidden).toBe(false);

    lobby.dispose();
  });
});
