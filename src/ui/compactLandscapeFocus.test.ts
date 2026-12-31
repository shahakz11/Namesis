// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import * as hostTransport from "@/network/hostTransport";
import type { Player, RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { createInputScreen } from "./screens/input";

vi.mock("canvas-confetti", () => ({
  default: vi.fn(),
}));

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn((_canvas: unknown, _text: string, _opts: unknown, cb?: (err?: Error) => void) =>
      cb?.(),
    ),
    toDataURL: vi.fn(async () => "data:image/png;base64,stub"),
  },
}));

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
  const room = createRoomState("CMP67", { country: "IL", roundsCount: 5 });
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

describe("Compact landscape header breakpoint and dynamic top scroll padding", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(async () => {
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState({}, "", "/");
    document.documentElement.style.removeProperty("--namesis-sticky-header-offset");
    await setLocale("he", { includeDeferred: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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
    if (originalResizeObserver === undefined) {
      Reflect.deleteProperty(globalThis, "ResizeObserver");
    } else {
      globalThis.ResizeObserver = originalResizeObserver;
    }
    if (originalRaf === undefined) {
      Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    } else {
      globalThis.requestAnimationFrame = originalRaf;
    }
    if (originalCancelRaf === undefined) {
      Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
    } else {
      globalThis.cancelAnimationFrame = originalCancelRaf;
    }
    document.documentElement.style.removeProperty("--namesis-sticky-header-offset");
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    await setLocale("he", { includeDeferred: true });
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

  it("declares --namesis-scroll-padding-top on html and compact media-query fallback in main.css", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const htmlRuleMatch = mainCss.match(/html\s*\{[\s\S]*?\}/);
    expect(htmlRuleMatch).not.toBeNull();
    const normalizedHtmlRule = htmlRuleMatch![0].replace(/\s+/g, " ");
    expect(normalizedHtmlRule).toContain(
      "--namesis-scroll-padding-top: var(--namesis-sticky-header-offset, 0px);",
    );
    expect(normalizedHtmlRule).toContain(
      "scroll-padding-top: var(--namesis-scroll-padding-top, 0px);",
    );

    const fallbackStart = mainCss.indexOf("@media (max-width: 960px) and (max-height: 520px)");
    expect(fallbackStart).toBeGreaterThan(-1);
    const fallbackCss = mainCss.slice(fallbackStart);
    const fallbackHtmlMatch = fallbackCss.match(/html\s*\{[\s\S]*?\}/);
    expect(fallbackHtmlMatch).not.toBeNull();
    expect(fallbackHtmlMatch![0].replace(/\s+/g, " ")).toContain(
      "--namesis-sticky-header-offset: calc(6.5rem + env(safe-area-inset-top, 0px));",
    );
  });

  it("syncs --namesis-sticky-header-offset via ResizeObserver, deduplicates writes, updates on rule-desc toggle, and cleans up on exit and dispose", () => {
    const observedElements: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();
    const rafCallbacks: FrameRequestCallback[] = [];
    const cancelRafSpy = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(target: Element): void {
        observedElements.push(target);
      }
      unobserve(): void {}
      disconnect(): void {
        disconnectSpy();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    globalThis.cancelAnimationFrame = cancelRafSpy;

    const vv = createMockVisualViewport(667, 375);
    setViewport(667, 375, vv);

    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    document.body.appendChild(view.element);

    const stickyHeader = view.element.querySelector<HTMLElement>(".input-sticky-header")!;
    const ruleDesc = view.element.querySelector<HTMLButtonElement>(".input-rule-desc")!;

    // Pre-paint height 0 writes safe fallback
    expect(observedElements).toContain(stickyHeader);
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "calc(6.5rem + env(safe-area-inset-top, 0px))",
    );

    let measuredHeight = 96.4;
    vi.spyOn(stickyHeader, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 0,
          y: 0,
          width: 667,
          height: measuredHeight,
          top: 0,
          right: 667,
          bottom: measuredHeight,
          left: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

    // Post-paint rAF publishes Math.ceil(96.4) + 16 = 113px
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.shift()!(16);
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "113px",
    );
    expect(setPropertySpy).toHaveBeenCalledTimes(1);

    // Repeated ResizeObserver ticks with unchanged height skip redundant DOM writes
    resizeCallback!([], {} as ResizeObserver);
    resizeCallback!([], {} as ResizeObserver);
    expect(setPropertySpy).toHaveBeenCalledTimes(1);

    // Expanding .input-rule-desc increases sticky header height -> updates to Math.ceil(124.2) + 16 = 141px
    measuredHeight = 124.2;
    ruleDesc.click();
    expect(ruleDesc.dataset.ruleExpanded).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "141px",
    );
    expect(setPropertySpy).toHaveBeenCalledTimes(2);

    // Collapsing .input-rule-desc shrinks height back -> updates to 113px
    measuredHeight = 96.4;
    ruleDesc.click();
    expect(ruleDesc.dataset.ruleExpanded).toBe("false");
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "113px",
    );
    expect(setPropertySpy).toHaveBeenCalledTimes(3);

    // Exiting compact mode disconnects ResizeObserver, cancels pending rAF, and removes inline property
    vv.width = 1280;
    vv.height = 800;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("false");
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "",
    );

    // Re-entering compact mode re-observes and restores offset
    vv.width = 667;
    vv.height = 375;
    vv.dispatchEvent(new Event("resize"));
    expect(view.element.dataset.compactMobile).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "113px",
    );

    // dispose() disconnects observer and clears inline property
    view.dispose();
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "",
    );

    // Late ResizeObserver callback after dispose must not write
    measuredHeight = 150;
    resizeCallback!([], {} as ResizeObserver);
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "",
    );
  });

  it("falls back to offsetHeight when ResizeObserver is unavailable and getBoundingClientRect().height is 0", () => {
    Reflect.deleteProperty(globalThis, "ResizeObserver");
    const rafCallbacks: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    setViewport(667, 375, null);
    const view = createInputScreen(makeInputRoom(), "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    document.body.appendChild(view.element);

    const stickyHeader = view.element.querySelector<HTMLElement>(".input-sticky-header")!;
    vi.spyOn(stickyHeader, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 667,
      height: 0,
      top: 0,
      right: 667,
      bottom: 0,
      left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    Object.defineProperty(stickyHeader, "offsetHeight", {
      configurable: true,
      value: 102,
    });

    // Post-paint rAF picks up offsetHeight (102 + 16 = 118px)
    expect(rafCallbacks.length).toBeGreaterThan(0);
    rafCallbacks.shift()!(16);
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "118px",
    );

    view.dispose();
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-header-offset")).toBe(
      "",
    );
  });

  it("keeps in-room top-nav labels compact below lg while preserving 44x44 targets, accessible names, tooltips, and dir in Hebrew and English", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    vi.spyOn(hostTransport, "createHostTransport").mockImplementation((callbacks) => ({
      roomCode: "CMP99",
      status: "ready" as const,
      relayHostToken: "mock_relay_token",
      relayPlayerSenders: {},
      playerReconnectTokens: {},
      start: vi.fn(() => {
        callbacks.onPeerStatusChange("ready", "CMP99");
      }),
      broadcast: vi.fn(),
      kickPeer: vi.fn(),
      reconnect: vi.fn(),
      dispose: vi.fn(),
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      const topNav = root.querySelector<HTMLElement>("nav")!;
      const statusStrip = root.querySelector<HTMLElement>("#header-status-strip")!;
      expect(topNav.className).toContain("flex-wrap lg:flex-nowrap");
      expect(statusStrip.className).toContain("lg:basis-auto lg:flex-nowrap");
      expect(statusStrip.className).not.toMatch(/\border-/);
      expect(topNav.lastElementChild).toBe(statusStrip);

      // Enter multiplayer host room and start active round
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
      const inviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
      const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

      for (const locale of ["he", "en"] as const) {
        if (document.documentElement.lang !== locale) {
          langBtn.click();
          await vi.waitFor(() => {
            expect(document.documentElement.lang).toBe(locale);
          });
        }

        // All compact header buttons keep >= 44x44px hit areas and tooltips
        for (const btn of [exitBtn, inviteBtn, lockBtn, langBtn, helpBtn]) {
          expect(btn.hidden).toBe(false);
          expect(btn.className).toContain("min-h-[44px]");
          expect(btn.className).toContain("min-w-[44px]");
          expect(btn.getAttribute("title")).toBeTruthy();
        }

        // Accessible names preserved on icon-only buttons
        expect(exitBtn.getAttribute("aria-label")).toBeTruthy();
        expect(lockBtn.getAttribute("aria-label")).toBeTruthy();
        expect(helpBtn.getAttribute("aria-label")).toBeTruthy();
        expect(inviteBtn.getAttribute("aria-label")).toBeTruthy();

        // Labels stay hidden below lg inside rooms
        expect(exitBtn.querySelector("span")?.className).toContain("hidden lg:inline");
        expect(lockBtn.querySelector("span")?.className).toContain("hidden lg:inline");
        expect(helpBtn.querySelector("span")?.className).toContain("hidden lg:inline");

        const [heSpan, dividerSpan, enSpan] = Array.from(langBtn.querySelectorAll("span"));
        expect(dividerSpan?.className).toContain("hidden lg:inline");
        if (locale === "he") {
          expect(heSpan?.className).not.toContain("hidden lg:inline");
          expect(enSpan?.className).toContain("hidden lg:inline");
        } else {
          expect(enSpan?.className).not.toContain("hidden lg:inline");
          expect(heSpan?.className).toContain("hidden lg:inline");
        }

        // dir attributes preserved
        expect(langBtn.getAttribute("dir")).toBe("ltr");
        expect(inviteBtn.querySelector("span")?.getAttribute("dir")).toBe("ltr");
      }
    } finally {
      dispose();
    }
  });
});
