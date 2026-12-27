import { describe, expect, it, vi } from "vitest";
import { createRoomState, US_ROUND_CONSTRAINTS } from "@/engine";
import { createCountdownScreen } from "./screens/countdown";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen, normalizeCustomConstraintPool } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

function makePlayer(id: string, nickname: string, isHost = false) {
  return {
    id,
    nickname,
    score: 100,
    isBot: false,
    isHost,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 1,
    firstPlaceCount: 1,
    bestRarityCount: 50,
  };
}

describe("country-aware UI constraint packs (IL vs US)", () => {
  it("renders English constraint examples in US lobbies and preserves Hebrew examples in IL lobbies", () => {
    const usRoom = createRoomState("USLB1", { country: "US", constraintMode: "classic" });
    usRoom.players = {
      host_1: makePlayer("host_1", "Host", true),
      p2: makePlayer("p2", "Guest"),
    };

    const onUpdateSettings = vi.fn();
    const usLobby = createLobbyScreen(
      usRoom,
      "host",
      "host_1",
      "ready",
      "https://namesis.app",
      "Host",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );

    const usPreview = usLobby.element.querySelector("#mode-preview-text");
    expect(usPreview?.textContent).toContain("English");
    expect(usPreview?.textContent).toContain("A, J, M");
    expect(usPreview?.textContent).not.toMatch(/[\u05D0-\u05EA]/);

    // Switching to spicy updates preview to English spicy examples
    usRoom.settings = { ...usRoom.settings, constraintMode: "spicy" };
    usLobby.patch(usRoom, "ready");
    expect(usPreview?.textContent).toContain("Q/X/Z");
    expect(usPreview?.textContent).not.toMatch(/[\u05D0-\u05EA]/);

    // Custom rule drawer exposes all 17 active US English constraints
    const usRuleCheckboxes = usLobby.element.querySelectorAll<HTMLInputElement>(
      "input[data-custom-rule-id]",
    );
    expect(usRuleCheckboxes).toHaveLength(17);
    const renderedIds = Array.from(usRuleCheckboxes).map((cb) => cb.dataset["customRuleId"]);
    for (const rule of US_ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
      expect(renderedIds).toContain(rule.id);
    }
    usLobby.dispose();

    // IL lobby preserves Hebrew examples
    const ilRoom = createRoomState("ILLB1", { country: "IL", constraintMode: "spicy" });
    ilRoom.players = {
      host_1: makePlayer("host_1", "מארח", true),
      p2: makePlayer("p2", "אורח"),
    };
    const ilLobby = createLobbyScreen(
      ilRoom,
      "host",
      "host_1",
      "ready",
      "https://namesis.app",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    const ilPreview = ilLobby.element.querySelector("#mode-preview-text");
    expect(ilPreview?.textContent).toContain("בלי י׳/ו׳");
    ilLobby.dispose();

    // normalizeCustomConstraintPool filters strictly by country pack
    expect(normalizeCustomConstraintPool(["starts_a", "starts_alef", "unisex"], "US")).toEqual([
      "starts_a",
      "unisex",
    ]);
    expect(normalizeCustomConstraintPool(["starts_a", "starts_alef", "unisex"], "IL")).toEqual([
      "starts_alef",
      "unisex",
    ]);
  });

  it("renders US constraint labels and validates Latin live input across countdown, input, results, and podium screens", () => {
    const room = createRoomState("USGM1", { country: "US", roundsCount: 5 });
    room.phase = "input";
    room.round = 2;
    room.constraint = "starts_a";
    room.roundConstraints = { 1: "none", 2: "starts_a" };
    room.roundRemainingMs = 20_000;
    room.roundTotalDurationMs = 30_000;
    room.players = {
      p1: makePlayer("p1", "Alex", true),
      p2: makePlayer("p2", "Sam"),
    };

    const countdown = createCountdownScreen(room, 3);
    expect(countdown.element.textContent).toContain("Starts with A");

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    expect(inputView.element.textContent).toContain("Starts with A");
    const guessInput = inputView.element.querySelector<HTMLInputElement>("#inp-guess");
    const feedback = inputView.element.querySelector<HTMLElement>("#live-constraint-feedback");
    const submitBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-submit-guess");

    expect(guessInput?.getAttribute("dir")).toBe("ltr");
    expect(guessInput?.getAttribute("lang")).toBe("en");

    if (guessInput) {
      guessInput.value = "Alice";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(feedback?.textContent).toContain("Matches round constraint");
    expect(submitBtn?.getAttribute("aria-disabled")).toBeNull();

    if (guessInput) {
      guessInput.value = "דוד";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(feedback?.textContent).toContain("English letters only");
    expect(submitBtn?.getAttribute("aria-disabled")).toBe("true");
    inputView.dispose();

    room.phase = "results";
    room.roundResults = {
      2: [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: "Alice",
          canonicalName: "Alice",
          count: 500_000,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "mainstream",
          rarityPct: 10,
          source: "local_db",
        },
      ],
    };

    const resultsView = createResultsScreen(room, "player", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(resultsView.element.textContent).toContain("Starts with A");
    resultsView.dispose();

    room.phase = "podium";
    const podiumView = createPodiumScreen(room, "player", "p1", "https://namesis.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(podiumView.element.textContent).toContain("Starts with A");
    podiumView.dispose?.();
  });
});
