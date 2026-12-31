// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

    // Keyboard closed at 390x844 -> spacious layout renders static <p>
    expect(view.element.dataset.compactMobile).toBe("false");

    const staticDesc = view.element.querySelector<HTMLElement>(".input-rule-desc");
    expect(staticDesc).not.toBeNull();
    expect(staticDesc?.tagName).toBe("P");
    expect(staticDesc?.hasAttribute("disabled")).toBe(false);
    expect(staticDesc?.hasAttribute("aria-expanded")).toBe(false);
    expect(
      staticDesc?.querySelector(".input-rule-desc-text")?.textContent?.trim().length,
    ).toBeGreaterThan(0);
    expect(staticDesc?.querySelector("svg.input-rule-desc-chevron")).toBeNull();

    // Keyboard opens: visualViewport shrinks from 844 to 560 (delta = 284 > 150)
    vv.height = 560;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("true");
    const compactDesc = view.element.querySelector<HTMLButtonElement>(".input-rule-desc");
    expect(compactDesc).not.toBeNull();
    expect(compactDesc?.tagName).toBe("BUTTON");
    expect(compactDesc?.type).toBe("button");
    expect(compactDesc?.disabled).toBe(false);
    expect(compactDesc?.getAttribute("aria-expanded")).toBe("false");
    expect(compactDesc?.dataset.ruleExpanded).toBe("false");
    const chevron = compactDesc?.querySelector("svg.input-rule-desc-chevron");
    expect(chevron).not.toBeNull();
    expect(chevron?.getAttribute("aria-hidden")).toBe("true");

    // Tap rule description to expand, collapse, expand again, then close keyboard and confirm reset
    compactDesc?.click();
    expect(compactDesc?.dataset.ruleExpanded).toBe("true");
    expect(compactDesc?.getAttribute("aria-expanded")).toBe("true");

    compactDesc?.click();
    expect(compactDesc?.dataset.ruleExpanded).toBe("false");
    expect(compactDesc?.getAttribute("aria-expanded")).toBe("false");

    compactDesc?.click();
    expect(compactDesc?.dataset.ruleExpanded).toBe("true");
    expect(compactDesc?.getAttribute("aria-expanded")).toBe("true");

    vv.height = 844;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("false");
    const restoredDesc = view.element.querySelector<HTMLElement>(".input-rule-desc");
    expect(restoredDesc?.tagName).toBe("P");
    expect(restoredDesc?.hasAttribute("disabled")).toBe(false);
    expect(restoredDesc?.hasAttribute("aria-expanded")).toBe(false);
    expect(compactDesc?.dataset.ruleExpanded).toBe("false");
    expect(compactDesc?.getAttribute("aria-expanded")).toBe("false");

    view.dispose();
  });

  it("keeps compact mobile mode inactive on desktop widths (> 960px)", () => {
    setViewport(1280, 400);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(view.element.dataset.compactMobile).toBe("false");
    const desc = view.element.querySelector<HTMLElement>(".input-rule-desc");
    expect(desc?.tagName).toBe("P");
    expect(desc?.hasAttribute("disabled")).toBe(false);
    expect(desc?.hasAttribute("aria-expanded")).toBe(false);
    view.dispose();
  });

  it("activates compact mobile mode on landscape phones (844x390 and 667x375) in RTL and LTR", () => {
    for (const [width, height] of [
      [844, 390],
      [667, 375],
    ] as const) {
      for (const locale of ["he", "en"] as const) {
        setViewport(width, height);
        const view = createInputScreen(
          makeInputRoom(),
          "player",
          "p1",
          {
            onSubmitGuess: vi.fn(() => true),
            onFinishRoundEarly: vi.fn(),
            onKickPlayer: vi.fn(),
          },
          { locale },
        );

        expect(view.element.dataset.compactMobile).toBe("true");
        const desc = view.element.querySelector<HTMLButtonElement>(".input-rule-desc");
        expect(desc?.disabled).toBe(false);
        expect(desc?.getAttribute("dir")).toBe(locale === "he" ? "rtl" : "ltr");
        expect(desc?.getAttribute("lang")).toBe(locale);
        expect(desc?.getAttribute("aria-expanded")).toBe("false");

        desc?.click();
        expect(desc?.dataset.ruleExpanded).toBe("true");
        expect(desc?.getAttribute("aria-expanded")).toBe("true");

        desc?.click();
        expect(desc?.dataset.ruleExpanded).toBe("false");
        expect(desc?.getAttribute("aria-expanded")).toBe("false");

        view.dispose();
      }
    }
  });

  it("enforces the 960px width and 520px height boundaries for compact mobile mode", () => {
    const cases: Array<{
      width: number;
      height: number;
      vv?: MockVisualViewport | null;
      expected: "true" | "false";
    }> = [
      { width: 960, height: 520, expected: "true" },
      { width: 961, height: 520, expected: "false" },
      { width: 844, height: 521, expected: "false" },
      { width: 1280, height: 800, expected: "false" },
      { width: 844, height: 390, vv: null, expected: "true" },
    ];

    for (const { width, height, vv, expected } of cases) {
      setViewport(width, height, vv);
      const view = createInputScreen(makeInputRoom(), "player", "p1", {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });

      expect(view.element.dataset.compactMobile).toBe(expected);
      view.dispose();
    }
  });

  it("activates compact mobile mode on a landscape phone when the soft keyboard shrinks visualViewport", () => {
    const vv = createMockVisualViewport(844, 560);
    setViewport(844, 560, vv);

    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });

    expect(view.element.dataset.compactMobile).toBe("false");

    vv.height = 360;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("true");

    vv.height = 560;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("false");

    view.dispose();
  });

  it("preserves UI locale dir and lang attributes on the rule disclosure button", () => {
    setViewport(390, 400);
    const heView = createInputScreen(
      makeInputRoom(),
      "player",
      "p1",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "he" },
    );
    const heDesc = heView.element.querySelector<HTMLButtonElement>(".input-rule-desc");
    expect(heDesc?.getAttribute("dir")).toBe("rtl");
    expect(heDesc?.getAttribute("lang")).toBe("he");
    heView.dispose();

    const enView = createInputScreen(
      makeInputRoom(),
      "player",
      "p1",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "en" },
    );
    const enDesc = enView.element.querySelector<HTMLButtonElement>(".input-rule-desc");
    expect(enDesc?.getAttribute("dir")).toBe("ltr");
    expect(enDesc?.getAttribute("lang")).toBe("en");
    enView.dispose();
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

  it("applies safe-area inset padding to both compact .input-sticky-header rules and scroll-margin-top to both #inp-guess rules in main.css", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const dataAttrStickyMatch = mainCss.match(
      /\.input-screen\[data-compact-mobile="true"\]\s+\.input-sticky-header\s*\{[\s\S]*?\}/,
    );
    expect(dataAttrStickyMatch).not.toBeNull();
    const dataAttrStickyRule = dataAttrStickyMatch![0].replace(/\s+/g, " ");
    expect(dataAttrStickyRule).toContain("top: 0;");
    expect(dataAttrStickyRule).toContain(
      "padding-top: calc(0.5rem + env(safe-area-inset-top, 0px));",
    );
    expect(dataAttrStickyRule).toContain("padding-bottom: 0.5rem;");
    expect(dataAttrStickyRule).toContain(
      "padding-left: calc(1rem + env(safe-area-inset-left, 0px));",
    );
    expect(dataAttrStickyRule).toContain(
      "padding-right: calc(1rem + env(safe-area-inset-right, 0px));",
    );

    const dataAttrGuessMatch = mainCss.match(
      /\.input-screen\[data-compact-mobile="true"\]\s+#inp-guess\s*\{[\s\S]*?\}/,
    );
    expect(dataAttrGuessMatch).not.toBeNull();
    expect(dataAttrGuessMatch![0].replace(/\s+/g, " ")).toContain(
      "scroll-margin-top: calc(6.5rem + env(safe-area-inset-top, 0px));",
    );

    const fallbackStart = mainCss.indexOf("@media (max-width: 960px) and (max-height: 520px)");
    expect(fallbackStart).toBeGreaterThan(-1);
    const fallbackCss = mainCss.slice(fallbackStart);

    const fallbackStickyMatch = fallbackCss.match(
      /\.input-screen\s+\.input-sticky-header\s*\{[\s\S]*?\}/,
    );
    expect(fallbackStickyMatch).not.toBeNull();
    const fallbackStickyRule = fallbackStickyMatch![0].replace(/\s+/g, " ");
    expect(fallbackStickyRule).toContain("top: 0;");
    expect(fallbackStickyRule).toContain(
      "padding-top: calc(0.5rem + env(safe-area-inset-top, 0px));",
    );
    expect(fallbackStickyRule).toContain("padding-bottom: 0.5rem;");
    expect(fallbackStickyRule).toContain(
      "padding-left: calc(1rem + env(safe-area-inset-left, 0px));",
    );
    expect(fallbackStickyRule).toContain(
      "padding-right: calc(1rem + env(safe-area-inset-right, 0px));",
    );

    const fallbackGuessMatch = fallbackCss.match(/\.input-screen\s+#inp-guess\s*\{[\s\S]*?\}/);
    expect(fallbackGuessMatch).not.toBeNull();
    expect(fallbackGuessMatch![0].replace(/\s+/g, " ")).toContain(
      "scroll-margin-top: calc(6.5rem + env(safe-area-inset-top, 0px));",
    );
  });

  it("allows .input-rule-title to wrap naturally without ellipsis clipping in both compact mobile CSS blocks", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const dataAttrWrapMatch = mainCss.match(
      /\.input-screen\[data-compact-mobile="true"\]\s+\.input-rule-title-wrap\s*\{[\s\S]*?\}/,
    );
    expect(dataAttrWrapMatch).not.toBeNull();
    const dataAttrWrapRule = dataAttrWrapMatch![0].replace(/\s+/g, " ");
    expect(dataAttrWrapRule).toContain("min-width: 0;");
    expect(dataAttrWrapRule).toContain("max-width: 100%;");

    const dataAttrTitleMatch = mainCss.match(
      /\.input-screen\[data-compact-mobile="true"\]\s+\.input-rule-title\s*\{[\s\S]*?\}/,
    );
    expect(dataAttrTitleMatch).not.toBeNull();
    const dataAttrTitleRule = dataAttrTitleMatch![0].replace(/\s+/g, " ");
    expect(dataAttrTitleRule).not.toContain("white-space: nowrap");
    expect(dataAttrTitleRule).not.toContain("overflow: hidden");
    expect(dataAttrTitleRule).not.toContain("text-overflow: ellipsis");
    expect(dataAttrTitleRule).toContain("white-space: normal;");
    expect(dataAttrTitleRule).toContain("overflow: visible;");
    expect(dataAttrTitleRule).toContain("text-overflow: clip;");
    expect(dataAttrTitleRule).toContain("overflow-wrap: break-word;");
    expect(dataAttrTitleRule).toContain("text-align: center;");

    const fallbackStart = mainCss.indexOf("@media (max-width: 960px) and (max-height: 520px)");
    expect(fallbackStart).toBeGreaterThan(-1);
    const fallbackCss = mainCss.slice(fallbackStart);

    const fallbackWrapMatch = fallbackCss.match(
      /\.input-screen\s+\.input-rule-title-wrap\s*\{[\s\S]*?\}/,
    );
    expect(fallbackWrapMatch).not.toBeNull();
    const fallbackWrapRule = fallbackWrapMatch![0].replace(/\s+/g, " ");
    expect(fallbackWrapRule).toContain("min-width: 0;");
    expect(fallbackWrapRule).toContain("max-width: 100%;");

    const fallbackTitleMatch = fallbackCss.match(
      /\.input-screen\s+\.input-rule-title\s*\{[\s\S]*?\}/,
    );
    expect(fallbackTitleMatch).not.toBeNull();
    const fallbackTitleRule = fallbackTitleMatch![0].replace(/\s+/g, " ");
    expect(fallbackTitleRule).not.toContain("white-space: nowrap");
    expect(fallbackTitleRule).not.toContain("overflow: hidden");
    expect(fallbackTitleRule).not.toContain("text-overflow: ellipsis");
    expect(fallbackTitleRule).toContain("white-space: normal;");
    expect(fallbackTitleRule).toContain("overflow: visible;");
    expect(fallbackTitleRule).toContain("text-overflow: clip;");
    expect(fallbackTitleRule).toContain("overflow-wrap: break-word;");
    expect(fallbackTitleRule).toContain("text-align: center;");
  });
});
