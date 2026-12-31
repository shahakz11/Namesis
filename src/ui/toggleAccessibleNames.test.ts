// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import type { Player, RoomState } from "@/types";
import { createInvitePanel } from "./components/invitePanel";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";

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

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    isHost: false,
    isBot: false,
    connected: true,
    joinedMidRound: false,
    ...overrides,
  };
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

describe("WCAG 2.2 SC 4.1.2 stable toggle accessible names and desktop static rule description", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;

  beforeEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he", { persist: false });
  });

  afterEach(async () => {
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
    await setLocale("he", { persist: false });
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

  it("keeps InvitePanel lockToggleBtn accessible name and visible label fixed to nav.lockRoom across locked/unlocked states in Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const expectedLabel = t("nav.lockRoom");
      let locked = false;

      const panel = createInvitePanel({
        roomCode: "LOCK1",
        baseUrl: "https://namesis.app/",
        isLocked: locked,
        canToggleLock: true,
        onToggleLock: () => {
          locked = !locked;
          panel.update("LOCK1", "https://namesis.app/", locked);
        },
        onNotify: vi.fn(),
        ids: { lockToggleBtn: "btn-test-lock" },
      });

      const lockBtn = panel.element.querySelector<HTMLButtonElement>("#btn-test-lock")!;
      expect(lockBtn).not.toBeNull();
      expect(lockBtn.getAttribute("role")).toBe("switch");
      expect(lockBtn.getAttribute("aria-checked")).toBe("false");
      expect(lockBtn.getAttribute("aria-label")).toBe(expectedLabel);
      expect(lockBtn.textContent?.trim()).toBe(expectedLabel);

      // Toggle locked -> true: only aria-checked changes, accessible name & visible label remain fixed
      lockBtn.click();
      expect(lockBtn.getAttribute("role")).toBe("switch");
      expect(lockBtn.getAttribute("aria-checked")).toBe("true");
      expect(lockBtn.getAttribute("aria-label")).toBe(expectedLabel);
      expect(lockBtn.textContent?.trim()).toBe(expectedLabel);

      // Toggle locked -> false
      lockBtn.click();
      expect(lockBtn.getAttribute("aria-checked")).toBe("false");
      expect(lockBtn.getAttribute("aria-label")).toBe(expectedLabel);
      expect(lockBtn.textContent?.trim()).toBe(expectedLabel);

      panel.dispose();
    }
  });

  it("keeps #btn-toggle-ready accessible name fixed with decorative checkmark when connected and omits aria-pressed when disconnected", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const room: RoomState = {
        ...createRoomState("RDY99"),
        phase: "lobby",
        players: {
          host_1: makePlayer({ id: "host_1", nickname: "Host", isHost: true }),
          guest_1: makePlayer({ id: "guest_1", nickname: "Guest", ready: false }),
        },
      };

      const lobby = createLobbyScreen(
        room,
        "player",
        "guest_1",
        "connecting",
        "https://namesis.app/",
        "Host",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );

      const readyBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
      // Disconnected: disabled and aria-pressed omitted
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.hasAttribute("aria-pressed")).toBe(false);

      // Connected & not ready
      lobby.patch(room, "ready");
      const expectedLabel = t("lobby.guest.ready");
      expect(readyBtn.disabled).toBe(false);
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
      expect(readyBtn.textContent).toBe(expectedLabel);
      expect(readyBtn.querySelector('svg[aria-hidden="true"]')).toBeNull();

      // Connected & ready: accessible name stays fixed, checkmark icon is aria-hidden="true"
      const readyRoom: RoomState = {
        ...room,
        players: {
          ...room.players,
          guest_1: { ...room.players["guest_1"]!, ready: true },
        },
      };
      lobby.patch(readyRoom, "ready");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(readyBtn.textContent).toBe(expectedLabel);
      expect(readyBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

      lobby.dispose();
    }
  });

  it("keeps #btn-podium-ready accessible name fixed with decorative checkmark in Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const room: RoomState = {
        ...createRoomState("POD99"),
        phase: "podium",
        players: {
          host_1: makePlayer({ id: "host_1", nickname: "Host", isHost: true, score: 200 }),
          guest_1: makePlayer({ id: "guest_1", nickname: "Guest", ready: false, score: 150 }),
        },
      };

      const podium = createPodiumScreen(
        room,
        "player",
        "guest_1",
        "https://namesis.app/",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onToggleReady: vi.fn(),
        },
        { suppressCelebration: true },
      );

      const expectedLabel = t("podium.readyForRematch");
      const readyBtn = podium.element.querySelector<HTMLButtonElement>("#btn-podium-ready")!;
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
      expect(readyBtn.textContent).toBe(expectedLabel);
      expect(readyBtn.querySelector('svg[aria-hidden="true"]')).toBeNull();

      room.players["guest_1"]!.ready = true;
      podium.patch(room);
      expect(readyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(readyBtn.textContent).toBe(expectedLabel);
      expect(readyBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

      podium.dispose?.();
    }
  });

  it("safely transfers focus off the compact mobile rule <button> when leaving compact mobile mode", () => {
    const vv = createMockVisualViewport(390, 400);
    setViewport(390, 400, vv);

    const room = createRoomState("FOC01", { country: "IL", roundsCount: 5 });
    room.phase = "input";
    room.round = 1;
    room.constraint = "none";
    room.roundConstraints = { 1: "none" };
    room.roundRemainingMs = 20_000;
    room.roundTotalDurationMs = 30_000;
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "דנה", isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "נועם" }),
    };

    const view = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    document.body.appendChild(view.element);

    const compactBtn = view.element.querySelector<HTMLButtonElement>("button.input-rule-desc")!;
    expect(compactBtn).not.toBeNull();
    compactBtn.focus();
    expect(document.activeElement).toBe(compactBtn);

    // Leave compact mobile mode -> <button> is replaced by <p> and focus moves safely to #inp-guess
    vv.width = 1280;
    vv.height = 800;
    setViewport(1280, 800, vv);
    vv.dispatchEvent(new Event("resize"));

    expect(view.element.dataset.compactMobile).toBe("false");
    const staticP = view.element.querySelector<HTMLElement>(".input-rule-desc")!;
    expect(staticP.tagName).toBe("P");
    expect(staticP.hasAttribute("disabled")).toBe(false);
    expect(staticP.hasAttribute("aria-expanded")).toBe(false);
    expect(document.activeElement).toBe(view.element.querySelector("#inp-guess"));

    view.dispose();
  });
});
