// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import type { Player } from "@/types";
import { setDisabledPreservingFocus } from "./dom";
import { nameInsightsCardLoader } from "./lazyModules";
import { createHomeScreen } from "./screens/home";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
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

describe("Focus preservation across retry, claim, and offline flows", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("setDisabledPreservingFocus transfers focus before disabling and never steals focus from outside", () => {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = "Target";
    const disabledFallback = document.createElement("button");
    disabledFallback.type = "button";
    disabledFallback.disabled = true;
    const validFallback = document.createElement("button");
    validFallback.type = "button";
    validFallback.textContent = "Fallback";
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.append(control, disabledFallback, validFallback, outsideBtn);

    // Focused outside -> disabling does not steal focus
    outsideBtn.focus();
    expect(setDisabledPreservingFocus(control, true, disabledFallback, validFallback)).toBeNull();
    expect(control.disabled).toBe(true);
    expect(document.activeElement).toBe(outsideBtn);

    // Re-enabling does not move focus
    expect(setDisabledPreservingFocus(control, false, validFallback)).toBeNull();
    expect(control.disabled).toBe(false);
    expect(document.activeElement).toBe(outsideBtn);

    // Focused on control -> disabling transfers focus to first focusable fallback (skipping disabled/self)
    control.focus();
    expect(
      setDisabledPreservingFocus(control, true, control, disabledFallback, validFallback),
    ).toBe(validFallback);
    expect(control.disabled).toBe(true);
    expect(document.activeElement).toBe(validFallback);
  });

  it("preserves focus across Podium insights retry loading, repeated error, and success without stealing focus on tab-away", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsightsCard");
    let settleSecond!: (action: "resolve" | "reject", mod?: NameInsightsCardModule) => void;
    let settleThird!: (action: "resolve" | "reject", mod?: NameInsightsCardModule) => void;
    let settleFourth!: (action: "resolve" | "reject", mod?: NameInsightsCardModule) => void;
    let callCount = 0;

    const loadSpy = vi.spyOn(nameInsightsCardLoader, "load").mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(new Error("Initial chunk error"));
      }
      return new Promise<NameInsightsCardModule>((resolve, reject) => {
        const setter = (action: "resolve" | "reject", mod?: NameInsightsCardModule) => {
          if (action === "resolve" && mod) resolve(mod);
          else reject(new Error("Retry chunk error"));
        };
        if (callCount === 2) settleSecond = setter;
        else if (callCount === 3) settleThird = setter;
        else settleFourth = setter;
      });
    });

    const podiumRoom = createRoomState("PODF1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside control";
    root.appendChild(outsideBtn);

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODF1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.appendChild(podiumView.element);

    const rarestBtn = podiumView.element.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const slot = podiumView.element.querySelector<HTMLElement>("#podium-insights-slot")!;
    expect(slot.getAttribute("tabindex")).toBe("-1");

    try {
      // Initial click while focused on outsideBtn -> error must not steal focus
      outsideBtn.focus();
      rarestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.activeElement).toBe(outsideBtn);

      // 1. Focus retry button and activate -> focus moves to temporary anchor (rarestBtn), never body
      const firstRetryBtn = slot.querySelector<HTMLButtonElement>(
        '[data-podium-insights-retry="true"]',
      )!;
      expect(firstRetryBtn).not.toBeNull();
      firstRetryBtn.focus();
      firstRetryBtn.click();
      expect(document.activeElement).toBe(rarestBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Repeated error while focus stayed on anchor -> restores focus to new retry button
      settleSecond("reject");
      await Promise.resolve();
      await Promise.resolve();
      const secondRetryBtn = slot.querySelector<HTMLButtonElement>(
        '[data-podium-insights-retry="true"]',
      )!;
      expect(secondRetryBtn).not.toBeNull();
      expect(secondRetryBtn).not.toBe(firstRetryBtn);
      expect(document.activeElement).toBe(secondRetryBtn);

      // 2. Activate retry, then tab away to outsideBtn before settlement -> must NOT steal focus
      secondRetryBtn.click();
      expect(document.activeElement).toBe(rarestBtn);
      outsideBtn.focus();
      settleThird("reject");
      await Promise.resolve();
      await Promise.resolve();
      expect(document.activeElement).toBe(outsideBtn);

      // 3. Focus retry button and succeed -> restores focus to loaded card heading/switcher
      const thirdRetryBtn = slot.querySelector<HTMLButtonElement>(
        '[data-podium-insights-retry="true"]',
      )!;
      thirdRetryBtn.focus();
      thirdRetryBtn.click();
      expect(document.activeElement).toBe(rarestBtn);

      const actualMod = await import("./components/nameInsightsCard");
      settleFourth("resolve", actualMod);
      await Promise.resolve();
      await Promise.resolve();

      const loadedCard = slot.querySelector<HTMLElement>("#podium-insights-card")!;
      expect(loadedCard).not.toBeNull();
      const expectedTarget =
        loadedCard.querySelector<HTMLButtonElement>(
          '[data-winner-switch-index][aria-pressed="true"]',
        ) ?? loadedCard.querySelector<HTMLElement>("h2");
      expect(document.activeElement).toBe(expectedTarget);
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
      nameInsightsCardLoader.reset();
    }
  });

  it("preserves focus on spectator seat claim submission and restores on resetClaimPending without stealing focus", () => {
    const room = createRoomState("SPCF1", { hostPlays: true });
    room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    room.spectators = {
      spec_dana: {
        id: "spec_dana",
        nickname: "דנה",
        connected: true,
        joinedAt: Date.now(),
      },
    };

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside control";
    root.appendChild(outsideBtn);

    const lobby = createLobbyScreen(
      room,
      "spectator",
      "spec_dana",
      "ready",
      "https://example.com",
      "",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onClaimSeat: vi.fn(() => true),
      },
      { spectatorAvatar: { emoji: "🦊", color: "amber" } },
    );
    root.appendChild(lobby.element);

    const headingEl = root.querySelector<HTMLElement>("#spectator-claim-heading")!;
    const claimBtn = root.querySelector<HTMLButtonElement>("#btn-claim-seat")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")!;
    expect(headingEl.getAttribute("tabindex")).toBe("-1");

    // 1. Submitting via #btn-claim-seat moves focus to heading and resetClaimPending restores #btn-claim-seat
    claimBtn.focus();
    claimBtn.click();
    expect(claimBtn.disabled).toBe(true);
    expect(headingEl.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(headingEl);

    lobby.resetClaimPending?.();
    expect(claimBtn.disabled).toBe(false);
    expect(headingEl.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(claimBtn);

    // 2. Submitting via Enter in #inp-spectator-claim-nick moves focus to heading and restores #inp-spectator-claim-nick
    nickInput.focus();
    nickInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(nickInput.disabled).toBe(true);
    expect(document.activeElement).toBe(headingEl);

    lobby.resetClaimPending?.();
    expect(nickInput.disabled).toBe(false);
    expect(document.activeElement).toBe(nickInput);

    // 3. Tabbing away before resetClaimPending must NOT steal focus
    claimBtn.focus();
    claimBtn.click();
    expect(document.activeElement).toBe(headingEl);
    outsideBtn.focus();
    lobby.resetClaimPending?.();
    expect(document.activeElement).toBe(outsideBtn);

    // 4. Locking room while focus sits on outsideBtn must NOT steal focus
    outsideBtn.focus();
    room.isLocked = true;
    lobby.patch(room, "ready");
    expect(claimBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(outsideBtn);

    lobby.dispose?.();
  });

  it("transfers focus to offline-safe fallback when Home setOffline(true) disables any of the eight online buttons", () => {
    const homeView = createHomeScreen(
      {
        initialRoomCode: "ABCD",
        initialNickname: "נועה",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeHostSession: {
          roomCode: "HOST1",
          phase: "lobby",
          round: 1,
          roundsCount: 5,
          playerCount: 3,
        },
        resumeSession: {
          roomCode: "PLAY1",
          nickname: "נועה",
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(homeView.element);

    // Make error/recovery & spectator buttons visible so all 8 online buttons can be focused
    homeView.updateJoinStatus(false, "Room full", "form", { canSpectate: true, spectatorCount: 2 });

    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;

    const onlineButtonSelectors = [
      "#btn-join-room",
      "#btn-join-spectator",
      "#btn-home-join-spectator",
      "#btn-home-retry-join",
      "#btn-resume-session",
      "#btn-resume-host-session",
      "#btn-create-room",
      "#btn-home-create-from-error",
    ];

    for (const selector of onlineButtonSelectors) {
      homeView.setOffline(false);
      // Configure error/spectate state so the target online button is visible and enabled
      if (selector === "#btn-join-room" || selector === "#btn-join-spectator") {
        homeView.updateJoinStatus(false, "");
      } else if (selector === "#btn-home-join-spectator") {
        homeView.updateJoinStatus(false, "Room full", "form", {
          canSpectate: true,
          spectatorCount: 2,
        });
      } else {
        homeView.updateJoinStatus(false, "Connection failed", "form");
      }

      const btn = root.querySelector<HTMLButtonElement>(selector)!;
      expect(btn, `Expected button ${selector} to exist`).not.toBeNull();
      expect(btn.disabled, `Expected button ${selector} to be enabled online`).toBe(false);
      btn.focus();
      expect(document.activeElement).toBe(btn);

      homeView.setOffline(true);
      expect(btn.disabled).toBe(true);
      expect(document.activeElement).toBe(soloBtn);
      expect(document.activeElement).not.toBe(document.body);
    }

    // Fallback order: when soloBtn is hidden, falls back to roomInput; when roomInput is also hidden, falls back to nickInput
    homeView.setOffline(false);
    const createHostBtn = root.querySelector<HTMLButtonElement>("#btn-create-room")!;
    soloBtn.hidden = true;
    createHostBtn.focus();
    homeView.setOffline(true);
    expect(document.activeElement).toBe(roomInput);

    homeView.setOffline(false);
    roomInput.hidden = true;
    createHostBtn.focus();
    homeView.setOffline(true);
    expect(document.activeElement).toBe(nickInput);

    // Non-stealing: when focus sits on an unrelated control (nickInput), setOffline(true) leaves focus untouched
    soloBtn.hidden = false;
    roomInput.hidden = false;
    homeView.setOffline(false);
    nickInput.focus();
    homeView.setOffline(true);
    expect(document.activeElement).toBe(nickInput);

    homeView.dispose?.();
  });
});
