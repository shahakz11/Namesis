import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import { MAX_PLAYERS_PER_ROOM, type Player, type RoomState } from "@/types";
import { createInputScreen } from "./screens/input";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";
import { loadShadowGuess, saveShadowGuess } from "./shadowGuessStore";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

function makePlayer(overrides: Partial<Player> & { id: string }): Player {
  return {
    nickname: overrides.id,
    isHost: false,
    isBot: false,
    connected: true,
    score: 100,
    streak: 0,
    validRounds: 1,
    firstPlaceCount: 0,
    bestRarityCount: null,
    joinedMidRound: false,
    ...overrides,
  };
}

function makeActiveRoom(phase: RoomState["phase"]): RoomState {
  const room = createRoomState("CLM77");
  room.phase = phase;
  room.round = 2;
  room.settings.roundsCount = 5;
  room.players.host_1 = makePlayer({ id: "host_1", nickname: "Host", isHost: true, score: 120 });
  room.players.p_2 = makePlayer({ id: "p_2", nickname: "Noa", score: 140 });
  room.players.p_3 = makePlayer({ id: "p_3", nickname: "Ori", score: 90 });
  room.spectators = {
    spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 10 },
  };
  room.roundResults[2] = [
    {
      playerId: "host_1",
      nickname: "Host",
      submittedName: "דניאל",
      canonicalName: "דניאל",
      status: "valid",
      count: 500,
      rarityPct: 60,
      rank: 2,
      basePoints: 60,
      rarityBonus: 0,
      points: 60,
      rarityTier: "rare",
      source: "local_db",
    },
    {
      playerId: "p_2",
      nickname: "Noa",
      submittedName: "תמר",
      canonicalName: "תמר",
      status: "valid",
      count: 120,
      rarityPct: 88,
      rank: 1,
      basePoints: 100,
      rarityBonus: 0,
      points: 100,
      rarityTier: "rare",
      source: "local_db",
    },
  ];
  return room;
}

describe("Mid-match spectator open-seat claim banner", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    setLocale("en");
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("renders the cyan open-seat banner on input for spectators, supports pending/reset, and hides on lock, full, or finalizing", () => {
    const room = makeActiveRoom("input");
    const onClaimSeat = vi.fn(() => true);
    const view = createInputScreen(room, "spectator", "spec_1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onClaimSeat,
    });
    document.body.appendChild(view.element);

    const banner = view.element.querySelector<HTMLElement>("#spectator-open-seat-banner");
    const btn = view.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");
    const subtitle = view.element.querySelector<HTMLElement>("#spectator-open-seat-subtitle");
    expect(banner).not.toBeNull();
    expect(banner?.hidden).toBe(false);
    expect(subtitle?.textContent).toContain(`3/${MAX_PLAYERS_PER_ROOM}`);
    expect(btn?.textContent).toContain(t("match.spectator.joinNextRound"));

    // Clicking triggers onClaimSeat and enters pending state
    btn?.click();
    expect(onClaimSeat).toHaveBeenCalledTimes(1);
    expect(btn?.disabled).toBe(true);
    expect(btn?.getAttribute("aria-busy")).toBe("true");
    expect(btn?.textContent).toContain(t("match.spectator.joining"));

    // Duplicate click while pending is ignored
    btn?.click();
    expect(onClaimSeat).toHaveBeenCalledTimes(1);

    // resetClaimPending restores interactive button
    view.resetClaimPending?.();
    expect(btn?.disabled).toBe(false);
    expect(btn?.hasAttribute("aria-busy")).toBe(false);
    expect(btn?.textContent).toContain(t("match.spectator.joinNextRound"));

    // Locking the room hides the banner immediately
    view.patchRoom({ ...room, isLocked: true });
    expect(banner?.hidden).toBe(true);

    // Unlocking brings it back
    view.patchRoom({ ...room, isLocked: false });
    expect(banner?.hidden).toBe(false);

    // Entering finalizing hides the banner
    view.patchRoom({ ...room, phase: "finalizing", isFinalizingRound: true });
    expect(banner?.hidden).toBe(true);

    // Back to input, filling the room to capacity hides the banner
    const fullPlayers: Record<string, Player> = { ...room.players };
    for (let i = 0; Object.keys(fullPlayers).length < MAX_PLAYERS_PER_ROOM; i++) {
      fullPlayers[`p_extra_${i}`] = makePlayer({ id: `p_extra_${i}` });
    }
    view.patchRoom({ ...room, phase: "input", isFinalizingRound: false, players: fullPlayers });
    expect(banner?.hidden).toBe(true);

    view.dispose();
  });

  it("does not render the spectator banner for active players or hosts on input", () => {
    const room = makeActiveRoom("input");
    const playerView = createInputScreen(room, "player", "p_2", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onClaimSeat: vi.fn(() => true),
    });
    expect(playerView.element.querySelector("#spectator-open-seat-banner")).toBeNull();
    playerView.dispose();

    const hostView = createInputScreen(room, "host", "host_1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onClaimSeat: vi.fn(() => true),
    });
    expect(hostView.element.querySelector("#spectator-open-seat-banner")).toBeNull();
    hostView.dispose();
  });

  it("preserves a local shadow guess when remounting input as a joinedMidRound player after promotion", () => {
    const room = makeActiveRoom("input");
    saveShadowGuess(room.code, room.round, "תמר");
    expect(loadShadowGuess(room.code, room.round)).toBe("תמר");

    const promotedRoom: RoomState = {
      ...room,
      spectators: {},
      players: {
        ...room.players,
        spec_1: makePlayer({ id: "spec_1", nickname: "Dana", joinedMidRound: true }),
      },
    };
    const promotedView = createInputScreen(promotedRoom, "player", "spec_1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    document.body.appendChild(promotedView.element);

    expect(promotedView.element.querySelector("#spectator-open-seat-banner")).toBeNull();
    const midRoundCard = promotedView.element.querySelector("#mid-round-shadow-card");
    expect(midRoundCard).not.toBeNull();
    expect(midRoundCard?.textContent).toContain("תמר");
    promotedView.dispose();
  });

  it("renders and syncs the spectator banner on results screen", () => {
    const room = makeActiveRoom("results");
    const onClaimSeat = vi.fn(() => true);
    const view = createResultsScreen(
      room,
      "spectator",
      "spec_1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onClaimSeat,
      },
      { skipReveal: true },
    );
    document.body.appendChild(view.element);

    const banner = view.element.querySelector<HTMLElement>("#spectator-open-seat-banner");
    const btn = view.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");
    expect(banner?.hidden).toBe(false);

    btn?.click();
    expect(onClaimSeat).toHaveBeenCalledTimes(1);
    expect(btn?.disabled).toBe(true);

    view.resetClaimPending?.();
    expect(btn?.disabled).toBe(false);

    view.patch({ ...room, isLocked: true });
    expect(banner?.hidden).toBe(true);
    view.dispose();
  });

  it("renders and syncs the spectator banner on podium screen and shows player ready state after promotion", () => {
    const room = makeActiveRoom("podium");
    const onClaimSeat = vi.fn(() => true);
    const specView = createPodiumScreen(
      room,
      "spectator",
      "spec_1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onClaimSeat,
      },
      { suppressCelebration: true },
    );
    document.body.appendChild(specView.element);

    const banner = specView.element.querySelector<HTMLElement>("#spectator-open-seat-banner");
    const btn = specView.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");
    expect(banner?.hidden).toBe(false);

    btn?.click();
    expect(onClaimSeat).toHaveBeenCalledTimes(1);
    expect(btn?.disabled).toBe(true);

    specView.resetClaimPending?.();
    expect(btn?.disabled).toBe(false);

    specView.patch({ ...room, isLocked: true });
    expect(banner?.hidden).toBe(true);
    specView.dispose?.();

    // After promotion on podium, remounted player view omits spectator banner and shows Ready button
    const promotedRoom: RoomState = {
      ...room,
      spectators: {},
      players: {
        ...room.players,
        spec_1: makePlayer({ id: "spec_1", nickname: "Dana", joinedMidRound: false }),
      },
    };
    const playerView = createPodiumScreen(
      promotedRoom,
      "player",
      "spec_1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onToggleReady: vi.fn(),
      },
      { suppressCelebration: true },
    );
    expect(playerView.element.querySelector("#spectator-open-seat-banner")).toBeNull();
    expect(playerView.element.querySelector("#btn-podium-ready")).not.toBeNull();
    playerView.dispose?.();
  });
});
