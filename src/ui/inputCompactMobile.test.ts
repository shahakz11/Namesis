// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import type { Player, RoomState } from "@/types";
import { createInputScreen } from "./screens/input";

function makePlayer(id: string, nickname: string, isHost = false): Player {
  return {
    id,
    nickname,
    score: 0,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    isHost,
    isBot: false,
    connected: true,
    joinedMidRound: false,
  };
}

function makeInputRoom(): RoomState {
  const room = createRoomState("MOB01", { country: "IL", roundsCount: 5 });
  room.phase = "input";
  room.round = 1;
  room.constraint = "none";
  room.roundConstraints = { 1: "none" };
  room.roundRemainingMs = 24_000;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    p1: makePlayer("p1", "דנה", true),
    p2: makePlayer("p2", "נועם"),
  };
  return room;
}

interface MockVisualViewport extends EventTarget {
  width: number;
  height: number;
}

function createMockVisualViewport(width: number, height: number): MockVisualViewport {
  const target = new EventTarget() as MockVisualViewport;
  target.width = width;
  target.height = height;
  return target;
}

describe("createInputScreen compact mobile sticky timer and rule bar", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: originalInnerHeight,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      writable: true,
      value: originalVisualViewport,
    });
  });

  function setViewport(innerWidth: number, innerHeight: number, vv?: MockVisualViewport | null) {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: innerWidth,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: innerHeight,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      writable: true,
      value: vv === undefined ? createMockVisualViewport(innerWidth, innerHeight) : vv,
    });
  }

  it("activates compact mobile mode when visualViewport height <= 520 on narrow viewports", () => {
    setViewport(390, 400);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(view.element.dataset.compactMobile).toBe("true");
    expect(view.element.querySelector(".input-sticky-header")).not.toBeNull();
    expect(view.element.querySelector("#timer-pill")).not.toBeNull();
    expect(view.element.querySelector("#timer-seconds")).not.toBeNull();
    expect(view.element.querySelector("#timer-bar-fill")).not.toBeNull();
    expect(view.element.querySelector("#inp-guess")).not.toBeNull();
    expect(view.element.querySelector("#guess-feedback-slot")).not.toBeNull();
    expect(view.element.querySelector("#btn-submit-guess")).not.toBeNull();
    expect(view.element.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "24",
    );

    view.dispose();
  });

  it("activates compact mobile mode when visualViewport shrinks by more than 150px below innerHeight", () => {
    const vv = createMockVisualViewport(390, 844);
    setViewport(390, 844, vv);

    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    // Keyboard closed at 390x844 -> spacious layout
    expect(view.element.dataset.compactMobile).toBe("false");

    // Keyboard opens: visualViewport shrinks from 844 to 560 (delta = 284 > 150)
    vv.height = 560;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("true");

    // Tap rule description to expand, then close keyboard and confirm expansion resets
    const desc = view.element.querySelector<HTMLElement>(".input-rule-desc");
    expect(desc).not.toBeNull();
    desc?.click();
    expect(desc?.dataset.ruleExpanded).toBe("true");

    vv.height = 844;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("false");
    expect(desc?.dataset.ruleExpanded).toBe("false");

    view.dispose();
  });

  it("keeps compact mobile mode inactive on desktop widths (>= 640px)", () => {
    setViewport(1280, 400);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(view.element.dataset.compactMobile).toBe("false");
    view.dispose();
  });

  it("falls back to window.innerHeight when window.visualViewport is unavailable", () => {
    setViewport(390, 400, null);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(view.element.dataset.compactMobile).toBe("true");
    view.dispose();
  });

  it("removes visualViewport and window resize listeners inside dispose()", () => {
    const vv = createMockVisualViewport(390, 844);
    const vvAddSpy = vi.spyOn(vv, "addEventListener");
    const vvRemoveSpy = vi.spyOn(vv, "removeEventListener");
    const winAddSpy = vi.spyOn(window, "addEventListener");
    const winRemoveSpy = vi.spyOn(window, "removeEventListener");

    setViewport(390, 844, vv);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(vvAddSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(winAddSpy).toHaveBeenCalledWith("resize", expect.any(Function));

    view.dispose();

    expect(vvRemoveSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(winRemoveSpy).toHaveBeenCalledWith("resize", expect.any(Function));

    // Dispatching resize after dispose must not mutate state
    vv.height = 380;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("false");

    winAddSpy.mockRestore();
    winRemoveSpy.mockRestore();
  });
});
