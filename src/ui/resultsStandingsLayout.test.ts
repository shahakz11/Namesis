/**
 * Layout regression tests for Results screen standings rows:
 * - Unarmed rows stay single-line (`flex-nowrap`) with `flex-1 min-w-0` on the identity
 *   container and `shrink-0` on rank delta badges so long nicknames truncate instead of
 *   wrapping score pills onto a second line on 360px viewports.
 * - Armed host two-tap kick confirmation rows retain `flex-wrap` so the 44px confirmation
 *   controls do not overflow narrow mobile screens.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { getRarityTier } from "@/engine/scoring";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { RoundResult } from "@/types";
import { createResultsScreen } from "./screens/results";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

describe("Results standings row layout and wrapping", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.body.replaceChildren();
  });

  function buildResultsRoom() {
    const room = createRoomState("WRAP01", {
      country: "US",
      hostPlays: true,
      roundsCount: 3,
    });
    room.phase = "results";
    room.round = 2;
    room.constraint = "starts_a";
    room.roundConstraints = { 1: "starts_a", 2: "starts_a" };

    room.players["p_host"] = {
      id: "p_host",
      nickname: "HostPlayerWithAVeryLongName",
      score: 170,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 2,
      validRounds: 2,
      firstPlaceCount: 1,
      bestRarityCount: 15,
      joinedMidRound: false,
    };
    room.players["p_guest"] = {
      id: "p_guest",
      nickname: "GuestPlayerWithLongNickname",
      score: 120,
      isBot: false,
      isHost: false,
      connected: true,
      streak: 1,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 80,
      joinedMidRound: false,
    };
    room.players["p_bot"] = {
      id: "p_bot",
      nickname: "Maya (Bot)",
      score: 95,
      isBot: true,
      isHost: false,
      connected: true,
      streak: 0,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 120,
      joinedMidRound: false,
    };

    const roundResults: RoundResult[] = [
      {
        playerId: "p_host",
        nickname: "HostPlayerWithAVeryLongName",
        submittedName: "Aurelia",
        canonicalName: "Aurelia",
        count: 15,
        source: "local_db",
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityPct: 99,
        rarityTier: getRarityTier(15),
      },
      {
        playerId: "p_guest",
        nickname: "GuestPlayerWithLongNickname",
        submittedName: "Amelia",
        canonicalName: "Amelia",
        count: 80,
        source: "local_db",
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityPct: 90,
        rarityTier: getRarityTier(80),
      },
      {
        playerId: "p_bot",
        nickname: "Maya (Bot)",
        submittedName: "Alice",
        canonicalName: "Alice",
        count: 120,
        source: "local_db",
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityPct: 80,
        rarityTier: getRarityTier(120),
      },
    ];
    room.roundResults[2] = roundResults;
    return room;
  }

  it("applies flex-nowrap, flex-1 min-w-0 identity container, and shrink-0 rank deltas on unarmed rows", () => {
    const room = buildResultsRoom();
    // Previous ranks produce rankDelta > 0 (p_host), rankDelta < 0 (p_guest), rankDelta === 0 (p_bot)
    const previousRanks = new Map<string, number>([
      ["p_host", 2],
      ["p_guest", 1],
      ["p_bot", 3],
    ]);

    const view = createResultsScreen(
      room,
      "host",
      "p_host",
      previousRanks,
      {
        onNextRound: vi.fn(),
        onKickPlayer: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "en" },
    );
    root.replaceChildren(view.element);

    const rows = Array.from(
      root.querySelectorAll<HTMLLIElement>("#leaderboard-card li[data-leaderboard-player-id]"),
    );
    expect(rows.length).toBe(3);

    for (const row of rows) {
      expect(row.classList.contains("flex-nowrap")).toBe(true);
      expect(row.classList.contains("flex-wrap")).toBe(false);

      const identityContainer = row.children[0] as HTMLElement | undefined;
      expect(identityContainer).toBeDefined();
      expect(identityContainer?.classList.contains("flex-1")).toBe(true);
      expect(identityContainer?.classList.contains("min-w-0")).toBe(true);

      const nicknameSpan = identityContainer?.querySelector<HTMLElement>("span.truncate");
      expect(nicknameSpan).not.toBeNull();

      // Delta node is the last child of the left identity container
      const deltaNode = identityContainer?.lastElementChild as HTMLElement | null;
      expect(deltaNode).not.toBeNull();
      expect(deltaNode?.classList.contains("shrink-0")).toBe(true);
    }

    view.dispose();
  });

  it("switches only the armed two-tap kick row to flex-wrap while other rows keep flex-nowrap", () => {
    const room = buildResultsRoom();

    const view = createResultsScreen(
      room,
      "host",
      "p_host",
      new Map(),
      {
        onNextRound: vi.fn(),
        onKickPlayer: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "en" },
    );
    root.replaceChildren(view.element);

    const kickGuestBtn = root.querySelector<HTMLButtonElement>(
      '#leaderboard-card button[data-kick-btn="true"][data-kick-player-id="p_guest"]',
    );
    expect(kickGuestBtn).not.toBeNull();
    kickGuestBtn!.click();

    const guestRow = root.querySelector<HTMLLIElement>(
      '#leaderboard-card li[data-leaderboard-player-id="p_guest"]',
    );
    const hostRow = root.querySelector<HTMLLIElement>(
      '#leaderboard-card li[data-leaderboard-player-id="p_host"]',
    );
    const botRow = root.querySelector<HTMLLIElement>(
      '#leaderboard-card li[data-leaderboard-player-id="p_bot"]',
    );

    expect(guestRow?.dataset["kickArmed"]).toBe("true");
    expect(guestRow?.classList.contains("flex-wrap")).toBe(true);
    expect(guestRow?.classList.contains("flex-nowrap")).toBe(false);

    expect(hostRow?.classList.contains("flex-nowrap")).toBe(true);
    expect(hostRow?.classList.contains("flex-wrap")).toBe(false);

    expect(botRow?.classList.contains("flex-nowrap")).toBe(true);
    expect(botRow?.classList.contains("flex-wrap")).toBe(false);

    view.dispose();
  });
});
