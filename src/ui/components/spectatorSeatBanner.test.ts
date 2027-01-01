import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import type { Player, RoomState } from "@/types";
import { createPodiumScreen } from "../screens/podium";
import { createResultsScreen } from "../screens/results";
import { createSpectatorSeatBanner } from "./spectatorSeatBanner";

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

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("BNR01");
  room.phase = overrides.phase ?? "results";
  room.round = overrides.round ?? 2;
  room.settings.roundsCount = 5;
  room.players.host_1 = makePlayer({ id: "host_1", nickname: "Host", isHost: true, score: 120 });
  room.players.p_2 = makePlayer({ id: "p_2", nickname: "Noa", score: 140 });
  room.spectators = {
    spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 10 },
  };
  room.roundResults[room.round] = [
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
  return { ...room, ...overrides };
}

describe("createSpectatorSeatBanner copy variants", () => {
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

  it.each(["en", "he"] as const)(
    "renders nextRound copy by default and preserves it after pending reset (%s)",
    (locale) => {
      setLocale(locale);
      const room = makeRoom();
      const onClaimSeat = vi.fn(() => true);
      const banner = createSpectatorSeatBanner(room, { onClaimSeat });
      document.body.appendChild(banner.element);

      const title = banner.element.querySelector("#spectator-open-seat-title");
      const btn = banner.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");

      expect(banner.element.getAttribute("aria-label")).toBe(t("match.spectator.bannerAria"));
      expect(title?.textContent).toBe(t("match.spectator.openSeatTitle"));
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRound"));

      btn?.click();
      expect(btn?.disabled).toBe(true);
      expect(btn?.textContent).toBe(t("match.spectator.joining"));

      banner.resetPending();
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRound"));
    },
  );

  it.each(["en", "he"] as const)(
    "renders nextRematch copy and restores rematch button label after pending reset (%s)",
    (locale) => {
      setLocale(locale);
      const room = makeRoom({ phase: "podium", round: 5 });
      const onClaimSeat = vi.fn(() => true);
      const banner = createSpectatorSeatBanner(room, {
        layout: "compact",
        copyVariant: "nextRematch",
        onClaimSeat,
      });
      document.body.appendChild(banner.element);

      const title = banner.element.querySelector("#spectator-open-seat-title");
      const btn = banner.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");

      expect(banner.element.getAttribute("aria-label")).toBe(
        t("match.spectator.rematchBannerAria"),
      );
      expect(title?.textContent).toBe(t("match.spectator.rematchOpenSeatTitle"));
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRematch"));

      btn?.click();
      expect(btn?.disabled).toBe(true);
      expect(btn?.textContent).toBe(t("match.spectator.joining"));

      banner.resetPending();
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRematch"));
    },
  );

  it.each(["en", "he"] as const)(
    "uses nextRound copy on non-final Results and nextRematch copy on final-round Results (%s)",
    (locale) => {
      setLocale(locale);

      const nonFinalRoom = makeRoom({ phase: "results", round: 2 });
      const nonFinalView = createResultsScreen(
        nonFinalRoom,
        "spectator",
        "spec_1",
        new Map(),
        {
          onNextRound: vi.fn(),
          onPlayCue: vi.fn(),
          onClaimSeat: vi.fn(() => true),
        },
        { skipReveal: true },
      );
      expect(nonFinalView.element.querySelector("#spectator-open-seat-title")?.textContent).toBe(
        t("match.spectator.openSeatTitle"),
      );
      expect(nonFinalView.element.querySelector("#btn-spectator-claim-seat")?.textContent).toBe(
        t("match.spectator.joinNextRound"),
      );
      expect(
        nonFinalView.element
          .querySelector("#spectator-open-seat-banner")
          ?.getAttribute("aria-label"),
      ).toBe(t("match.spectator.bannerAria"));
      nonFinalView.dispose();

      const finalRoom = makeRoom({ phase: "results", round: 5 });
      const finalView = createResultsScreen(
        finalRoom,
        "spectator",
        "spec_1",
        new Map(),
        {
          onNextRound: vi.fn(),
          onPlayCue: vi.fn(),
          onClaimSeat: vi.fn(() => true),
        },
        { skipReveal: true },
      );
      const finalBtn = finalView.element.querySelector<HTMLButtonElement>(
        "#btn-spectator-claim-seat",
      );
      expect(finalView.element.querySelector("#spectator-open-seat-title")?.textContent).toBe(
        t("match.spectator.rematchOpenSeatTitle"),
      );
      expect(finalBtn?.textContent).toBe(t("match.spectator.joinNextRematch"));
      expect(
        finalView.element.querySelector("#spectator-open-seat-banner")?.getAttribute("aria-label"),
      ).toBe(t("match.spectator.rematchBannerAria"));

      finalBtn?.click();
      expect(finalBtn?.textContent).toBe(t("match.spectator.joining"));
      finalView.resetClaimPending?.();
      expect(finalBtn?.textContent).toBe(t("match.spectator.joinNextRematch"));
      finalView.dispose();
    },
  );

  it.each(["en", "he"] as const)(
    "uses nextRematch copy on Podium screen including after pending reset (%s)",
    (locale) => {
      setLocale(locale);
      const room = makeRoom({ phase: "podium", round: 5 });
      const view = createPodiumScreen(
        room,
        "spectator",
        "spec_1",
        "https://namesis.app",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onClaimSeat: vi.fn(() => true),
        },
        { suppressCelebration: true },
      );
      const btn = view.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat");
      expect(view.element.querySelector("#spectator-open-seat-title")?.textContent).toBe(
        t("match.spectator.rematchOpenSeatTitle"),
      );
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRematch"));
      expect(
        view.element.querySelector("#spectator-open-seat-banner")?.getAttribute("aria-label"),
      ).toBe(t("match.spectator.rematchBannerAria"));

      btn?.click();
      expect(btn?.textContent).toBe(t("match.spectator.joining"));
      view.resetClaimPending?.();
      expect(btn?.textContent).toBe(t("match.spectator.joinNextRematch"));
      view.dispose?.();
    },
  );
});
