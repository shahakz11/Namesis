// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import type { Player } from "@/types";
import { openExitConfirmModal } from "./exitConfirmDialog";
import { openHowToPlayModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";
import { createToastController } from "./shell/toastController";

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

describe("Toast and sticky bar scroll-padding composition", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    document.body.innerHTML = "";
    document.documentElement.style.removeProperty("--namesis-sticky-bar-offset");
    document.documentElement.style.removeProperty("--namesis-toast-offset");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    document.documentElement.style.removeProperty("--namesis-sticky-bar-offset");
    document.documentElement.style.removeProperty("--namesis-toast-offset");
    document.body.innerHTML = "";
  });

  it("defines composed --namesis-scroll-padding-bottom on html and .namesis-dialog-scroll-body rule in main.css", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const htmlRuleMatch = mainCss.match(/html\s*\{[\s\S]*?\}/);
    expect(htmlRuleMatch).not.toBeNull();
    const normalizedHtmlRule = htmlRuleMatch![0].replace(/\s+/g, " ");
    expect(normalizedHtmlRule).toContain(
      "var(--namesis-sticky-bar-offset, 0px) + var(--namesis-toast-offset, 0px)",
    );
    expect(normalizedHtmlRule).toContain(
      "scroll-padding-bottom: var(--namesis-scroll-padding-bottom, 0px);",
    );

    const dialogBodyMatch = mainCss.match(/\.namesis-dialog-scroll-body\s*\{[\s\S]*?\}/);
    expect(dialogBodyMatch).not.toBeNull();
    expect(dialogBodyMatch![0]).toContain(
      "scroll-padding-bottom: var(--namesis-toast-offset, 0px);",
    );
  });

  it("applies .namesis-dialog-scroll-body to standard modal scrollBody", () => {
    const modalRoot = document.createElement("div");
    document.body.appendChild(modalRoot);
    const modal = openHowToPlayModal(modalRoot, () => {});
    try {
      const scrollBody = modalRoot.querySelector<HTMLElement>(".namesis-dialog-scroll-body");
      expect(scrollBody).not.toBeNull();
      expect(scrollBody?.getAttribute("role")).toBe("region");
    } finally {
      modal.close();
    }
  });

  it("syncs --namesis-toast-offset on show, rAF, ResizeObserver changes, offsetHeight fallback, modal inset, and cleans up on dismiss", () => {
    const observedElements: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();
    const rafCallbacks: FrameRequestCallback[] = [];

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
    globalThis.cancelAnimationFrame = vi.fn();

    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    document.body.append(root, modalRoot);

    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);
    const toastBanner = controller.element.querySelector<HTMLElement>("#toast-banner")!;

    let measuredHeight = 0;
    vi.spyOn(toastBanner, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 16,
          y: 500,
          width: 358,
          height: measuredHeight,
          top: 500,
          right: 374,
          bottom: 500 + measuredHeight,
          left: 16,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    try {
      // Pre-paint height 0 falls back safely
      controller.showToast("Update available", {
        action: { label: "Update now", onClick: vi.fn() },
        durationMs: 0,
        persistAcrossNav: true,
        tag: "sw-update",
      });
      expect(observedElements).toContain(toastBanner);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "calc(5.5rem + env(safe-area-inset-bottom, 0px))",
      );

      // Post-open rAF measures painted toast height (58px + 12px gap + 16px buffer = 86px)
      measuredHeight = 57.4;
      expect(rafCallbacks.length).toBeGreaterThan(0);
      rafCallbacks.shift()!(16);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "86px",
      );

      // ResizeObserver update for wrapped multi-line toast on narrow 390px viewport (96px + 28px = 124px)
      measuredHeight = 96;
      expect(resizeCallback).not.toBeNull();
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "124px",
      );

      // Modal-mounted toast includes 16px bottom inset + 16px buffer (96px + 32px = 128px)
      controller.syncBottomOffset(true);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "128px",
      );

      // Falls back to offsetHeight when getBoundingClientRect().height is 0
      measuredHeight = 0;
      Object.defineProperty(toastBanner, "offsetHeight", {
        configurable: true,
        value: 64,
      });
      controller.syncBottomOffset(false);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "92px",
      );

      // Dismiss disconnects observer and removes --namesis-toast-offset
      controller.dismissToast();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe("");
    } finally {
      controller.dispose();
    }
  });

  it("preserves active --namesis-toast-offset when host lobby unmounts", () => {
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    document.body.append(root, modalRoot);

    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);
    const toastBanner = controller.element.querySelector<HTMLElement>("#toast-banner")!;
    vi.spyOn(toastBanner, "getBoundingClientRect").mockReturnValue({
      x: 16,
      y: 500,
      width: 448,
      height: 58,
      top: 500,
      right: 464,
      bottom: 558,
      left: 16,
      toJSON: () => ({}),
    } as DOMRect);

    const room = createRoomState("CMP43", { hostPlays: true });
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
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
    root.appendChild(lobby.element);

    try {
      controller.showToast("Update available", {
        action: { label: "Update now", onClick: vi.fn() },
        durationMs: 0,
        persistAcrossNav: true,
        tag: "sw-update",
      });

      expect(
        document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset"),
      ).not.toBe("");
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "86px",
      );

      // Disposing host lobby clears only --namesis-sticky-bar-offset and leaves --namesis-toast-offset intact
      lobby.dispose();
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "",
      );
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "86px",
      );
    } finally {
      controller.dispose();
    }
  });

  it("removes --namesis-toast-offset and disconnects ResizeObserver on timed auto-hide", () => {
    vi.useFakeTimers();
    const disconnectSpy = vi.fn();

    class MockResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        disconnectSpy();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    document.body.append(root, modalRoot);

    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);
    const toastBanner = controller.element.querySelector<HTMLElement>("#toast-banner")!;
    vi.spyOn(toastBanner, "getBoundingClientRect").mockReturnValue({
      x: 16,
      y: 600,
      width: 240,
      height: 44,
      top: 600,
      right: 256,
      bottom: 644,
      left: 16,
      toJSON: () => ({}),
    } as DOMRect);

    try {
      controller.showToast("Link copied!", { durationMs: 2000 });
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe(
        "72px",
      );

      vi.advanceTimersByTime(2000);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-toast-offset")).toBe("");
    } finally {
      controller.dispose();
    }
  });

  it("skips redundant DOM writes when the computed --namesis-toast-offset value is unchanged", () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    document.body.append(root, modalRoot);

    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);
    const toastBanner = controller.element.querySelector<HTMLElement>("#toast-banner")!;

    let measuredHeight = 58;
    vi.spyOn(toastBanner, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 16,
          y: 500,
          width: 448,
          height: measuredHeight,
          top: 500,
          right: 464,
          bottom: 500 + measuredHeight,
          left: 16,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

    try {
      controller.showToast("Update available", {
        action: { label: "Update now", onClick: vi.fn() },
        durationMs: 0,
        persistAcrossNav: true,
        tag: "sw-update",
      });
      expect(setPropertySpy).toHaveBeenCalledTimes(1);
      expect(setPropertySpy).toHaveBeenCalledWith("--namesis-toast-offset", "86px");

      // Repeated ResizeObserver and syncBottomOffset calls with same height perform zero extra writes
      resizeCallback!([], {} as ResizeObserver);
      resizeCallback!([], {} as ResizeObserver);
      controller.syncBottomOffset(false);
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      // Height change triggers exactly one new write
      measuredHeight = 84;
      resizeCallback!([], {} as ResizeObserver);
      expect(setPropertySpy).toHaveBeenCalledTimes(2);
      expect(setPropertySpy).toHaveBeenLastCalledWith("--namesis-toast-offset", "112px");
    } finally {
      controller.dispose();
    }
  });

  it("mounts #toast-banner inside the topmost stacked dialog and hands it off to the remaining dialog on close", () => {
    const appShell = document.createElement("div");
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    appShell.append(root, modalRoot);
    document.body.appendChild(appShell);

    const controller = createToastController(root, modalRoot);
    appShell.appendChild(controller.element);
    const toastRegion = controller.element;
    const toastBanner = toastRegion.querySelector<HTMLElement>("#toast-banner")!;

    const lowerModal = openHowToPlayModal(modalRoot, () => {});
    const upperModal = openExitConfirmModal(modalRoot, {
      isHost: false,
      onConfirm: vi.fn(),
    });

    try {
      controller.showToast("Stacked toast", { durationMs: 0 });
      expect(toastBanner.parentElement).toBe(upperModal.element);
      expect(toastRegion.hidden).toBe(true);

      // Closing the topmost dialog transfers the active toast into the remaining lower dialog
      upperModal.close();
      expect(toastBanner.parentElement).toBe(lowerModal.element);
      expect(toastRegion.hidden).toBe(true);

      // Closing the last dialog restores the active toast back to #toast-region
      lowerModal.close();
      expect(toastBanner.parentElement).toBe(toastRegion);
      expect(toastRegion.hidden).toBe(false);
    } finally {
      upperModal.close();
      lowerModal.close();
      controller.dispose();
    }
  });

  it("falls back to the last open raw <dialog open> in modalRoot when dialogs are not stack-registered", () => {
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    document.body.append(root, modalRoot);

    const rawFirst = document.createElement("dialog");
    rawFirst.setAttribute("open", "");
    const rawSecond = document.createElement("dialog");
    rawSecond.setAttribute("open", "");
    modalRoot.append(rawFirst, rawSecond);

    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);
    const toastBanner = controller.element.querySelector<HTMLElement>("#toast-banner")!;

    try {
      controller.showToast("Fallback toast", { durationMs: 0 });
      expect(toastBanner.parentElement).toBe(rawSecond);
    } finally {
      controller.dispose();
    }
  });
});
