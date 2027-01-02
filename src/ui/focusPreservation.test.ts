// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAILY_LAUNCH_DATE_KEY } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import { saveRulePreset } from "@/network/rulePresets";
import type { Player } from "@/types";
import { mountNamesisApp } from "./app";
import { createImportedPresetBanner } from "./components/importedPresetBanner";
import { createScorecardShareButton } from "./components/scorecardShareButton";
import { createSpectatorSeatBanner } from "./components/spectatorSeatBanner";
import { setDisabledPreservingFocus } from "./dom";
import { nameInsightsCardLoader } from "./loaders/componentLoaders";
import { openDailyHubModal } from "./modals";
import { openStatsBackupModal } from "./modals/statsBackupModal";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import type { SwUpdateCoordinator, SwUpdateListener, SwUpdateState } from "./swUpdate";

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
    type NameInsightsCardModule = typeof import("./components/nameInsights/nameInsightsCard");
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

      const actualMod = await import("./components/nameInsights/nameInsightsCard");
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

  it("Daily Archive month navigation buttons transfer focus cleanly at month boundaries without stealing focus", () => {
    // Pick a date in the month right after DAILY_LAUNCH_DATE_KEY so there are exactly 2 available months
    const [launchYearStr, launchMonthStr] = DAILY_LAUNCH_DATE_KEY.split("-");
    const launchYear = Number(launchYearStr);
    const launchMonth = Number(launchMonthStr);
    const nextYear = launchMonth === 12 ? launchYear + 1 : launchYear;
    const nextMonth = launchMonth === 12 ? 1 : launchMonth + 1;
    const todayDateKey = `${nextYear}-${String(nextMonth).padStart(2, "0")}-15`;

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.appendChild(outsideBtn);

    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);

    const handle = openDailyHubModal(modalRoot, {
      country: "IL",
      todayDateKey,
      storage: {
        version: 1,
        currentStreak: 0,
        bestStreak: 0,
        lastCompletedDateKey: null,
        streakFreezes: 0,
        streakFreezeProgress: 0,
        frozenDateKeys: [],
        history: {},
        updatedAt: 0,
      },
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
      onClose: vi.fn(),
    });

    try {
      const prevBtn = modalRoot.querySelector<HTMLButtonElement>("#daily-archive-prev-month")!;
      const nextBtn = modalRoot.querySelector<HTMLButtonElement>("#daily-archive-next-month")!;
      const monthSelect = modalRoot.querySelector<HTMLSelectElement>(
        "#daily-archive-month-select",
      )!;
      expect(prevBtn).not.toBeNull();
      expect(nextBtn).not.toBeNull();
      expect(prevBtn.disabled).toBe(false);
      expect(nextBtn.disabled).toBe(true);

      // 1. Focus prevMonthBtn and navigate to earliest month -> prevBtn disables, focus moves to nextBtn
      prevBtn.focus();
      expect(document.activeElement).toBe(prevBtn);
      prevBtn.click();
      expect(prevBtn.disabled).toBe(true);
      expect(nextBtn.disabled).toBe(false);
      expect(document.activeElement).toBe(nextBtn);
      expect(document.activeElement).not.toBe(document.body);

      // 2. Focus nextMonthBtn and navigate back to latest month -> nextBtn disables, focus moves to prevBtn
      nextBtn.click();
      expect(nextBtn.disabled).toBe(true);
      expect(prevBtn.disabled).toBe(false);
      expect(document.activeElement).toBe(prevBtn);
      expect(document.activeElement).not.toBe(document.body);

      // 3. Non-stealing: navigating while focus sits on monthSelect leaves focus untouched
      monthSelect.focus();
      prevBtn.click();
      expect(prevBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(monthSelect);
    } finally {
      handle.close();
    }
  });

  it("Lobby saved rule preset chips preserve focus across deletion and fall back to customPresetNameInput", () => {
    localStorage.clear();
    saveRulePreset({ name: "Alpha", country: "IL", ruleIds: ["long_5"] });
    saveRulePreset({ name: "Beta", country: "IL", ruleIds: ["ends_he"] });
    saveRulePreset({ name: "Gamma", country: "IL", ruleIds: ["ends_vowel"] });

    const room = createRoomState("PRST1", {
      hostPlays: true,
      constraintMode: "custom",
      customConstraintPool: ["long_5", "ends_he", "ends_vowel"],
    });
    room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.appendChild(outsideBtn);

    const lobby = createLobbyScreen(room, "host", "host", "ready", "https://example.com", "", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.appendChild(lobby.element);

    try {
      const getDeleteBtns = (): HTMLButtonElement[] =>
        Array.from(
          lobby.element.querySelectorAll<HTMLButtonElement>(
            "#custom-preset-chips-list button[data-preset-delete-id]",
          ),
        );
      const nameInput = lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      expect(getDeleteBtns()).toHaveLength(3);

      // 1. Delete middle chip (index 1) -> focus moves to next surviving chip's delete button (index 1)
      const beforeMid = getDeleteBtns();
      const expectedNextId = beforeMid[2]!.dataset.presetDeleteId;
      beforeMid[1]!.focus();
      beforeMid[1]!.click();
      const afterMid = getDeleteBtns();
      expect(afterMid).toHaveLength(2);
      expect(document.activeElement).toBe(afterMid[1]);
      expect((document.activeElement as HTMLElement).dataset.presetDeleteId).toBe(expectedNextId);

      // 2. Delete last chip (index 1) -> focus moves to previous surviving chip's delete button (index 0)
      afterMid[1]!.focus();
      afterMid[1]!.click();
      const afterLast = getDeleteBtns();
      expect(afterLast).toHaveLength(1);
      expect(document.activeElement).toBe(afterLast[0]);

      // 3. Delete final remaining chip -> focus falls back to #inp-custom-preset-name
      afterLast[0]!.focus();
      afterLast[0]!.click();
      expect(getDeleteBtns()).toHaveLength(0);
      expect(document.activeElement).toBe(nameInput);
      expect(document.activeElement).not.toBe(document.body);

      // 4. Non-stealing: deleting a chip while focus is outside leaves focus untouched
      saveRulePreset({ name: "Delta", country: "IL", ruleIds: ["unisex"] });
      lobby.patch(room, "ready");
      const [deltaDelete] = getDeleteBtns();
      expect(deltaDelete).toBeDefined();
      outsideBtn.focus();
      deltaDelete!.click();
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      lobby.dispose?.();
      localStorage.clear();
    }
  });

  it("Scorecard share button transfers focus while generating and restores focus only if user stayed on fallback", async () => {
    let settle!: () => void;
    const onClick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );

    const container = document.createElement("div");
    const siblingBtn = document.createElement("button");
    siblingBtn.type = "button";
    siblingBtn.textContent = "Copy Summary";
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";

    const shareBtn = createScorecardShareButton({
      id: "btn-test-scorecard-share",
      label: "Share Image",
      onClick,
    });
    container.append(shareBtn.wrapper, siblingBtn);
    root.append(container, outsideBtn);

    // 1. Focused click -> transfers focus to siblingBtn while disabled, then restores to shareBtn.button
    shareBtn.button.focus();
    shareBtn.button.click();
    expect(shareBtn.button.disabled).toBe(true);
    expect(document.activeElement).toBe(siblingBtn);
    expect(document.activeElement).not.toBe(document.body);

    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(shareBtn.button.disabled).toBe(false);
    expect(document.activeElement).toBe(shareBtn.button);

    // 2. User tabs away before completion -> must NOT steal focus back
    shareBtn.button.click();
    expect(document.activeElement).toBe(siblingBtn);
    outsideBtn.focus();
    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(shareBtn.button.disabled).toBe(false);
    expect(document.activeElement).toBe(outsideBtn);

    // 3. Click while focus is outside -> never steals focus
    outsideBtn.focus();
    shareBtn.button.click();
    expect(document.activeElement).toBe(outsideBtn);
    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("Imported preset banner save button moves focus to host or dismiss button on save without stealing focus", () => {
    localStorage.clear();
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.appendChild(outsideBtn);

    const banner1 = createImportedPresetBanner({
      preset: { country: "IL", ruleIds: ["long_5"], name: "Preset One" },
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    root.appendChild(banner1);

    const saveBtn1 = banner1.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!;
    const hostBtn1 = banner1.querySelector<HTMLButtonElement>("#btn-host-imported-preset")!;
    saveBtn1.focus();
    saveBtn1.click();
    expect(saveBtn1.disabled).toBe(true);
    expect(document.activeElement).toBe(hostBtn1);
    expect(document.activeElement).not.toBe(document.body);

    // When hostBtn is unavailable, falls back to dismissBtn
    const banner2 = createImportedPresetBanner({
      preset: { country: "IL", ruleIds: ["ends_he"], name: "Preset Two" },
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    root.appendChild(banner2);
    const saveBtn2 = banner2.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!;
    const hostBtn2 = banner2.querySelector<HTMLButtonElement>("#btn-host-imported-preset")!;
    const dismissBtn2 = banner2.querySelector<HTMLButtonElement>("#btn-dismiss-imported-preset")!;
    hostBtn2.disabled = true;
    saveBtn2.focus();
    saveBtn2.click();
    expect(saveBtn2.disabled).toBe(true);
    expect(document.activeElement).toBe(dismissBtn2);

    // Non-stealing when focus sits outside
    const banner3 = createImportedPresetBanner({
      preset: { country: "IL", ruleIds: ["ends_vowel"], name: "Preset Three" },
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    root.appendChild(banner3);
    const saveBtn3 = banner3.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!;
    outsideBtn.focus();
    saveBtn3.click();
    expect(saveBtn3.disabled).toBe(true);
    expect(document.activeElement).toBe(outsideBtn);

    localStorage.clear();
  });

  it("SW update action toast preserves focus and popover open state when action button disables on apply", () => {
    let state: SwUpdateState = {
      updateAvailable: false,
      shouldShowPrompt: false,
      phase: "home",
      dismissed: false,
      applyingUpdate: false,
    };
    const listeners = new Set<SwUpdateListener>();
    const emit = (): void => {
      for (const listener of listeners) listener(state);
    };
    const mockSwUpdate: SwUpdateCoordinator = {
      attachRegistration: vi.fn(),
      checkForUpdate: vi.fn(),
      setScreenPhase: vi.fn(),
      notifyUpdateAvailable: vi.fn(),
      applyUpdate: vi.fn(() => {
        state = { ...state, applyingUpdate: true };
        emit();
      }),
      dismissPrompt: vi.fn(() => {
        state = { ...state, dismissed: true, shouldShowPrompt: false };
        emit();
      }),
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        listener(state);
        return () => listeners.delete(listener);
      },
      dispose: vi.fn(),
    };

    const app = mountNamesisApp(root, { swUpdate: mockSwUpdate });
    try {
      const toastContainer = root.querySelector<HTMLDivElement>("#toast-banner")!;
      let popoverOpen = false;
      const showPopoverSpy = vi.fn(() => {
        popoverOpen = true;
        toastContainer.style.display = "flex";
      });
      const hidePopoverSpy = vi.fn(() => {
        popoverOpen = false;
        toastContainer.style.display = "none";
        if (
          document.activeElement instanceof HTMLElement &&
          toastContainer.contains(document.activeElement)
        ) {
          document.activeElement.blur();
        }
      });
      Object.defineProperty(toastContainer, "showPopover", {
        value: showPopoverSpy,
        configurable: true,
      });
      Object.defineProperty(toastContainer, "hidePopover", {
        value: hidePopoverSpy,
        configurable: true,
      });
      const origMatches = toastContainer.matches.bind(toastContainer);
      vi.spyOn(toastContainer, "matches").mockImplementation((sel) =>
        sel === ":popover-open" ? popoverOpen : origMatches(sel),
      );

      // Show the SW update toast after mount & popover spy attachment
      state = { ...state, updateAvailable: true, shouldShowPrompt: true };
      emit();
      expect(showPopoverSpy).toHaveBeenCalledTimes(1);
      hidePopoverSpy.mockClear();

      const actionBtn = toastContainer.querySelector<HTMLButtonElement>(
        'button[data-toast-action="true"]',
      )!;
      expect(actionBtn).not.toBeNull();
      expect(actionBtn.disabled).toBe(false);

      // Focus the update action button and click it -> disables action button, moves focus to dismiss button, does NOT hidePopover
      actionBtn.focus();
      expect(document.activeElement).toBe(actionBtn);
      actionBtn.click();

      const updatedActionBtn = toastContainer.querySelector<HTMLButtonElement>(
        'button[data-toast-action="true"]',
      )!;
      const dismissBtn = toastContainer.querySelector<HTMLButtonElement>(
        'button[data-toast-dismiss="true"]',
      )!;
      expect(updatedActionBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(dismissBtn);
      expect(document.activeElement).not.toBe(document.body);
      expect(hidePopoverSpy).not.toHaveBeenCalled();

      // Non-stealing: updating toast while focus is outside leaves focus untouched
      const outsideBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      outsideBtn.focus();
      state = { ...state, applyingUpdate: false };
      emit();
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      app();
    }
  });

  it("Input screen setSendingVisualState and syncRoomState preserve focus across submit, extend-timer, and early-finish without stealing focus", async () => {
    const mainEl = document.createElement("main");
    mainEl.id = "main-content";
    mainEl.setAttribute("tabindex", "-1");
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.append(outsideBtn, mainEl);

    const makeActiveRoom = () => {
      const room = createRoomState("INPF1", { hostPlays: true, roundDurationSec: 30 });
      room.phase = "input";
      room.round = 1;
      room.roundEndsAt = Date.now() + 30_000;
      room.roundTotalDurationMs = 30_000;
      room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
      room.players["p2"] = makePlayer({ id: "p2", nickname: "דנה" });
      return room;
    };

    let settleSubmit!: (delivered: boolean) => void;
    const room = makeActiveRoom();
    const inputView = createInputScreen(
      room,
      "host",
      "host",
      {
        onSubmitGuess: vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              settleSubmit = resolve;
            }),
        ),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onExtendTimer: vi.fn(),
        onTogglePause: vi.fn(),
      },
      { soloMode: false },
    );
    mainEl.appendChild(inputView.element);

    try {
      const guessInput = inputView.element.querySelector<HTMLInputElement>("#inp-guess")!;
      const submitBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
      const pauseBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
      const extendBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
      const earlyFinishBtn =
        inputView.element.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;

      // 1. Focusing #btn-submit-guess and submitting (async) transfers focus to #btn-toggle-pause (never document.body)
      inputView.updateTimer(30_000, 30_000);
      guessInput.value = "איתן";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(submitBtn.disabled).toBe(false);
      submitBtn.focus();
      expect(document.activeElement).toBe(submitBtn);
      submitBtn.click();
      expect(submitBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Simulate delivery failure so input re-enables for the next check
      settleSubmit(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(guessInput.disabled).toBe(false);

      // 2. Submitting form while focused on #inp-guess transfers focus to #btn-toggle-pause
      guessInput.focus();
      guessInput.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(guessInput.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      settleSubmit(false);
      await Promise.resolve();
      await Promise.resolve();

      // 3. Focusing #btn-extend-timer when extensions max out transfers focus to #btn-toggle-pause
      extendBtn.focus();
      expect(document.activeElement).toBe(extendBtn);
      const maxedRoom = makeActiveRoom();
      maxedRoom.roundTotalDurationMs = 30_000 + 3 * 15_000;
      inputView.patchRoom(maxedRoom);
      expect(extendBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      // 4. Focusing #btn-confirm-finish-round-early when round finalizes preserves focus (never document.body)
      inputView.updateTimer(20_000, 30_000);
      expect(earlyFinishBtn.disabled).toBe(false);
      earlyFinishBtn.click();
      const confirmEarlyBtn = inputView.element.querySelector<HTMLButtonElement>(
        "#btn-confirm-finish-round-early",
      )!;
      confirmEarlyBtn.focus();
      expect(document.activeElement).toBe(confirmEarlyBtn);
      const finalizingRoom = makeActiveRoom();
      finalizingRoom.phase = "finalizing";
      finalizingRoom.isFinalizingRound = true;
      inputView.patchRoom(finalizingRoom);
      expect(confirmEarlyBtn.disabled).toBe(true);
      expect(document.activeElement).not.toBe(document.body);

      // 5. Non-stealing: remote room update disabling controls while focus sits outside does not steal focus
      const activeAgainRoom = makeActiveRoom();
      inputView.patchRoom(activeAgainRoom);
      outsideBtn.focus();
      const maxedRemoteRoom = makeActiveRoom();
      maxedRemoteRoom.roundTotalDurationMs = 30_000 + 3 * 15_000;
      inputView.patchRoom(maxedRemoteRoom);
      expect(extendBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      inputView.dispose?.();
    }
  });

  it("topNav places headerStartGroup, headerEndGroup, headerStatusStrip in visual DOM order with no CSS order overrides", () => {
    const app = mountNamesisApp(root);
    try {
      const topNav = root.querySelector<HTMLElement>("nav")!;
      const children = Array.from(topNav.children) as HTMLElement[];
      expect(children).toHaveLength(3);

      const [startGroup, endGroup, statusStrip] = children;
      expect(startGroup!.querySelector("#btn-exit-room")).not.toBeNull();
      expect(endGroup!.querySelector("#btn-mute")).not.toBeNull();
      expect(statusStrip!.id).toBe("header-status-strip");

      for (const group of children) {
        expect(group.className).not.toMatch(/\b(?:sm:|md:|lg:|xl:|2xl:)?order-\d+\b/);
      }
    } finally {
      app();
    }
  });

  it("preserves focus across all eight gameplay and shadow controls on pause, timer expiry, and round finalizing without stealing outside focus", () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    const mainEl = document.createElement("main");
    mainEl.id = "main-content";
    mainEl.tabIndex = -1;
    root.append(outsideBtn, mainEl);

    const makeActiveRoom = () => {
      const room = createRoomState("INPL1", { hostPlays: true, roundDurationSec: 30 });
      room.phase = "input";
      room.round = 1;
      room.roundRemainingMs = 30_000;
      room.roundTotalDurationMs = 30_000;
      room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
      room.players["p2"] = makePlayer({ id: "p2", nickname: "דנה" });
      return room;
    };

    // Part A: Primary player controls (#inp-guess, #btn-submit-guess, #btn-edit-guess, #btn-cancel-edit-guess)
    const hostRoom = makeActiveRoom();
    const hostView = createInputScreen(
      hostRoom,
      "host",
      "host",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onExtendTimer: vi.fn(),
        onTogglePause: vi.fn(),
      },
      { soloMode: false },
    );
    mainEl.appendChild(hostView.element);

    try {
      const guessInput = hostView.element.querySelector<HTMLInputElement>("#inp-guess")!;
      const submitBtn = hostView.element.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
      const pauseBtn = hostView.element.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;

      // 1. Pause while focused on #inp-guess transfers focus to #btn-toggle-pause
      guessInput.focus();
      expect(document.activeElement).toBe(guessInput);
      hostView.patchRoom({ ...makeActiveRoom(), isPaused: true, version: 2 });
      expect(guessInput.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Resume and test #btn-submit-guess on timer expiry (0ms)
      hostView.patchRoom({ ...makeActiveRoom(), isPaused: false, version: 3 });
      hostView.updateTimer(20_000, 30_000);
      guessInput.value = "איתן";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      submitBtn.focus();
      expect(document.activeElement).toBe(submitBtn);
      hostView.updateTimer(0, 30_000);
      expect(submitBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Restore time, submit a guess so #btn-edit-guess renders, then pause while focused on #btn-edit-guess
      hostView.updateTimer(20_000, 30_000);
      const submittedRoom = makeActiveRoom();
      submittedRoom.submittedPlayerIds = ["host"];
      submittedRoom.submissions[1] = {
        host: {
          playerId: "host",
          rawName: "איתן",
          normalizedName: "איתן",
          submittedAt: Date.now(),
        },
      };
      hostView.patchRoom({ ...submittedRoom, version: 4 });
      const editGuessBtn = hostView.element.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
      editGuessBtn.focus();
      expect(document.activeElement).toBe(editGuessBtn);
      hostView.patchRoom({ ...submittedRoom, isPaused: true, version: 5 });
      expect(editGuessBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(pauseBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Unpause, enter edit mode so #btn-cancel-edit renders, then finalize while focused on #btn-cancel-edit
      hostView.patchRoom({ ...submittedRoom, isPaused: false, version: 6 });
      editGuessBtn.click();
      const cancelEditBtn = hostView.element.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
      cancelEditBtn.focus();
      expect(document.activeElement).toBe(cancelEditBtn);
      hostView.patchRoom({
        ...submittedRoom,
        phase: "finalizing",
        isFinalizingRound: true,
        version: 7,
      });
      expect(cancelEditBtn.disabled).toBe(true);
      expect(document.activeElement).not.toBe(cancelEditBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Non-stealing: locking controls while focus sits on outsideBtn keeps focus on outsideBtn
      hostView.patchRoom({ ...makeActiveRoom(), version: 8 });
      hostView.updateTimer(20_000, 30_000);
      outsideBtn.focus();
      hostView.patchRoom({ ...makeActiveRoom(), isPaused: true, version: 9 });
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      hostView.dispose();
      hostView.element.remove();
    }

    // Part B: Spectator shadow play-along controls (#inp-shadow-guess, #btn-submit-shadow-guess, #btn-edit-shadow-guess, #btn-cancel-edit-shadow-guess)
    const specRoom = makeActiveRoom();
    const specView = createInputScreen(
      specRoom,
      "spectator",
      null,
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { soloMode: false },
    );
    mainEl.appendChild(specView.element);

    try {
      const shadowInput = specView.element.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      const shadowSubmitBtn =
        specView.element.querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")!;

      // 1. Pause while focused on #inp-shadow-guess transfers focus to #main-content
      shadowInput.focus();
      expect(document.activeElement).toBe(shadowInput);
      specView.patchRoom({ ...makeActiveRoom(), isPaused: true, version: 2 });
      expect(shadowInput.disabled).toBe(true);
      expect(document.activeElement).toBe(mainEl);
      expect(document.activeElement).not.toBe(document.body);

      // 2. Timer expiry (0ms) while focused on #btn-submit-shadow-guess transfers focus to #main-content
      specView.patchRoom({ ...makeActiveRoom(), isPaused: false, version: 3 });
      specView.updateTimer(20_000, 30_000);
      shadowInput.value = "נועה";
      shadowInput.dispatchEvent(new Event("input", { bubbles: true }));
      shadowSubmitBtn.focus();
      expect(document.activeElement).toBe(shadowSubmitBtn);
      specView.updateTimer(0, 30_000);
      expect(shadowSubmitBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(mainEl);
      expect(document.activeElement).not.toBe(document.body);

      // 3. Submit shadow guess -> focus #btn-edit-shadow-guess -> pause transfers focus
      specView.updateTimer(20_000, 30_000);
      shadowSubmitBtn.click();
      const shadowEditBtn =
        specView.element.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")!;
      shadowEditBtn.focus();
      expect(document.activeElement).toBe(shadowEditBtn);
      specView.patchRoom({ ...makeActiveRoom(), isPaused: true, version: 4 });
      expect(shadowEditBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(mainEl);
      expect(document.activeElement).not.toBe(document.body);

      // 4. Unpause, enter shadow edit mode -> focus #btn-cancel-shadow-edit -> finalizing transfers focus
      specView.patchRoom({ ...makeActiveRoom(), isPaused: false, version: 5 });
      shadowEditBtn.click();
      const shadowCancelBtn =
        specView.element.querySelector<HTMLButtonElement>("#btn-cancel-shadow-edit")!;
      shadowCancelBtn.focus();
      expect(document.activeElement).toBe(shadowCancelBtn);
      specView.patchRoom({
        ...makeActiveRoom(),
        phase: "finalizing",
        isFinalizingRound: true,
        version: 6,
      });
      expect(shadowCancelBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(mainEl);
      expect(document.activeElement).not.toBe(document.body);

      // Non-stealing: locking shadow controls while focus sits on outsideBtn keeps focus on outsideBtn
      specView.patchRoom({ ...makeActiveRoom(), version: 7 });
      specView.updateTimer(20_000, 30_000);
      outsideBtn.focus();
      specView.patchRoom({ ...makeActiveRoom(), isPaused: true, version: 8 });
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      specView.dispose();
      specView.element.remove();
    }
  });

  it("preserves focus when spectator claims an open seat and restores focus on resetPending only if focus stayed on the fallback", () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    const callerFallback = document.createElement("button");
    callerFallback.type = "button";
    callerFallback.textContent = "Caller Fallback";
    root.append(outsideBtn, callerFallback);

    const room = createRoomState("SPEC1", { hostPlays: true });
    room.phase = "input";
    room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });

    const banner = createSpectatorSeatBanner(room, {
      onClaimSeat: () => true,
      getFocusFallback: () => callerFallback,
    });
    root.appendChild(banner.element);

    const titleEl = banner.element.querySelector<HTMLElement>("#spectator-open-seat-title")!;
    const claimBtn = banner.element.querySelector<HTMLButtonElement>("#btn-spectator-claim-seat")!;
    expect(titleEl.getAttribute("tabindex")).toBe("-1");

    // 1. Clicking #btn-spectator-claim-seat while focused moves focus to #spectator-open-seat-title
    claimBtn.focus();
    expect(document.activeElement).toBe(claimBtn);
    claimBtn.click();
    expect(claimBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(titleEl);
    expect(document.activeElement).not.toBe(document.body);

    // 2. resetPending() restores focus to #btn-spectator-claim-seat when user stayed on fallback
    banner.resetPending();
    expect(claimBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(claimBtn);

    // 3. If user tabs away while pending, resetPending() does NOT steal focus
    claimBtn.click();
    expect(document.activeElement).toBe(titleEl);
    outsideBtn.focus();
    banner.resetPending();
    expect(claimBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(outsideBtn);

    // 4. Non-stealing: clicking claim button programmatically while focus sits outside does not steal focus
    outsideBtn.focus();
    claimBtn.click();
    expect(claimBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("preserves focus when lobby bot buttons disable at the 6-bot cap in multiplayer and solo modes without stealing outside focus", () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    const mainEl = document.createElement("main");
    mainEl.id = "main-content";
    mainEl.tabIndex = -1;
    root.append(outsideBtn, mainEl);

    const makeRoomWithBots = (botCount: number) => {
      const room = createRoomState("BOT01", { hostPlays: true });
      room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
      for (let i = 1; i <= botCount; i += 1) {
        room.players[`bot_${i}`] = makePlayer({
          id: `bot_${i}`,
          nickname: `בוט ${i}`,
          isBot: true,
        });
      }
      return room;
    };

    const lobbyCallbacks = {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    };

    // 1. Multiplayer mode: #btn-add-bot and #btn-add-3-bots transfer focus to #btn-toggle-host-plays
    const mpLobby = createLobbyScreen(
      makeRoomWithBots(5),
      "host",
      "host",
      "ready",
      "https://namesis.app/",
      "מארח",
      lobbyCallbacks,
    );
    mainEl.appendChild(mpLobby.element);

    try {
      const addOneBtn = mpLobby.element.querySelector<HTMLButtonElement>("#btn-add-bot")!;
      const addThreeBtn = mpLobby.element.querySelector<HTMLButtonElement>("#btn-add-3-bots")!;
      const hostPlaysSwitch =
        mpLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!;

      addOneBtn.focus();
      expect(document.activeElement).toBe(addOneBtn);
      mpLobby.patch(makeRoomWithBots(6), "ready");
      expect(addOneBtn.disabled).toBe(true);
      expect(addThreeBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(hostPlaysSwitch);
      expect(document.activeElement).not.toBe(document.body);

      // Reset to 5 bots, focus #btn-add-3-bots, hit 6 bots -> transfers to #btn-host-plays
      mpLobby.patch(makeRoomWithBots(5), "ready");
      addThreeBtn.focus();
      expect(document.activeElement).toBe(addThreeBtn);
      mpLobby.patch(makeRoomWithBots(6), "ready");
      expect(addThreeBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(hostPlaysSwitch);
      expect(document.activeElement).not.toBe(document.body);

      // Non-stealing: reaching 6 bots while focus sits on outsideBtn does not steal focus
      mpLobby.patch(makeRoomWithBots(5), "ready");
      outsideBtn.focus();
      mpLobby.patch(makeRoomWithBots(6), "ready");
      expect(addOneBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      mpLobby.dispose();
      mpLobby.element.remove();
    }

    // 2. Solo mode: #btn-add-bot transfers focus to #inp-host-nick
    const soloLobby = createLobbyScreen(
      makeRoomWithBots(5),
      "host",
      "host",
      "ready",
      "https://namesis.app/",
      "שחקן",
      lobbyCallbacks,
      { soloMode: true },
    );
    mainEl.appendChild(soloLobby.element);

    try {
      const addOneBtn = soloLobby.element.querySelector<HTMLButtonElement>("#btn-add-bot")!;
      const hostNickInput = soloLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;

      addOneBtn.focus();
      expect(document.activeElement).toBe(addOneBtn);
      soloLobby.patch(makeRoomWithBots(6), "ready");
      expect(addOneBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(hostNickInput);
      expect(document.activeElement).not.toBe(document.body);

      // Non-stealing in solo mode
      soloLobby.patch(makeRoomWithBots(5), "ready");
      outsideBtn.focus();
      soloLobby.patch(makeRoomWithBots(6), "ready");
      expect(addOneBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      soloLobby.dispose();
      soloLobby.element.remove();
    }
  });

  it("preserves focus in CustomRuleDrawer when dismissing country notice or resolving preset name collisions without stealing outside focus", () => {
    localStorage.clear();
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside";
    root.appendChild(outsideBtn);

    let currentRoom = createRoomState("CSTM1", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["unisex", "ends_vowel", "no_yod_vav"],
      hostPlays: true,
    });
    currentRoom.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });

    let lobby!: ReturnType<typeof createLobbyScreen>;
    lobby = createLobbyScreen(
      currentRoom,
      "host",
      "host",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: (patch) => {
          currentRoom = {
            ...currentRoom,
            version: currentRoom.version + 1,
            settings: { ...currentRoom.settings, ...patch },
          };
          lobby.patch(currentRoom, "ready");
        },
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
      const presetAllBtn =
        lobby.element.querySelector<HTMLButtonElement>("#btn-custom-preset-all")!;
      const presetNameInput =
        lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      const savePresetBtn =
        lobby.element.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!;
      const countryNotice = lobby.element.querySelector<HTMLElement>(
        "#custom-pool-country-notice",
      )!;
      const dismissBtn = lobby.element.querySelector<HTMLButtonElement>(
        "#btn-custom-country-notice-dismiss",
      )!;
      const selectAllNoticeBtn = lobby.element.querySelector<HTMLButtonElement>(
        "#btn-custom-country-notice-select-all",
      )!;

      // 1. Trigger country switch notice (IL -> US drops IL-only `no_yod_vav`), then dismiss via #btn-custom-country-notice-dismiss
      currentRoom = {
        ...currentRoom,
        version: currentRoom.version + 1,
        settings: {
          ...currentRoom.settings,
          country: "US",
          customConstraintPool: ["unisex", "ends_vowel"],
        },
      };
      lobby.patch(currentRoom, "ready");
      expect(countryNotice.hidden).toBe(false);

      dismissBtn.focus();
      expect(document.activeElement).toBe(dismissBtn);
      dismissBtn.click();
      expect(countryNotice.hidden).toBe(true);
      expect(document.activeElement).toBe(presetAllBtn);
      expect(document.activeElement).not.toBe(document.body);

      // 2. Re-trigger country switch notice (US -> IL with US-only rule, or IL -> US again), then click #btn-custom-country-notice-select-all
      currentRoom = {
        ...currentRoom,
        version: currentRoom.version + 1,
        settings: {
          ...currentRoom.settings,
          country: "IL",
          customConstraintPool: ["unisex", "ends_vowel", "no_yod_vav"],
        },
      };
      lobby.patch(currentRoom, "ready");
      currentRoom = {
        ...currentRoom,
        version: currentRoom.version + 1,
        settings: {
          ...currentRoom.settings,
          country: "US",
          customConstraintPool: ["unisex", "ends_vowel"],
        },
      };
      lobby.patch(currentRoom, "ready");
      expect(countryNotice.hidden).toBe(false);

      selectAllNoticeBtn.focus();
      expect(document.activeElement).toBe(selectAllNoticeBtn);
      selectAllNoticeBtn.click();
      expect(countryNotice.hidden).toBe(true);
      expect(document.activeElement).toBe(presetAllBtn);
      expect(document.activeElement).not.toBe(document.body);

      // 3. Preset name collision: clicking #btn-custom-preset-replace transfers focus to #inp-custom-preset-name
      saveRulePreset({ name: "Party Pack", country: "US", ruleIds: ["unisex"] });
      presetNameInput.value = "Party Pack";
      savePresetBtn.click();
      const replaceBtn = lobby.element.querySelector<HTMLButtonElement>(
        "#btn-custom-preset-replace",
      )!;
      expect(replaceBtn).not.toBeNull();
      replaceBtn.focus();
      expect(document.activeElement).toBe(replaceBtn);
      replaceBtn.click();
      expect(document.activeElement).toBe(presetNameInput);
      expect(document.activeElement).not.toBe(document.body);

      // 4. Preset name collision: clicking #btn-custom-preset-save-copy transfers focus to #inp-custom-preset-name
      presetNameInput.value = "Party Pack";
      savePresetBtn.click();
      const saveCopyBtn = lobby.element.querySelector<HTMLButtonElement>(
        "#btn-custom-preset-save-copy",
      )!;
      expect(saveCopyBtn).not.toBeNull();
      saveCopyBtn.focus();
      expect(document.activeElement).toBe(saveCopyBtn);
      saveCopyBtn.click();
      expect(document.activeElement).toBe(presetNameInput);
      expect(document.activeElement).not.toBe(document.body);

      // 5. Non-stealing: clearing collision prompt while focus sits on outsideBtn keeps focus on outsideBtn
      presetNameInput.value = "Party Pack";
      savePresetBtn.click();
      const replaceBtnAgain = lobby.element.querySelector<HTMLButtonElement>(
        "#btn-custom-preset-replace",
      )!;
      expect(replaceBtnAgain).not.toBeNull();
      outsideBtn.focus();
      replaceBtnAgain.click();
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      lobby.dispose();
      localStorage.clear();
    }
  });

  it("setDisabledPreservingFocus falls back to enclosing dialog controls and erasure keeps focus on confirmPanel", () => {
    const dlg = document.createElement("dialog");
    dlg.setAttribute("open", "");
    dlg.setAttribute("tabindex", "-1");
    const keepBtn = document.createElement("button");
    keepBtn.type = "button";
    const targetBtn = document.createElement("button");
    targetBtn.type = "button";
    const unfocusableDiv = document.createElement("div");
    dlg.append(keepBtn, targetBtn, unfocusableDiv);
    root.appendChild(dlg);

    targetBtn.focus();
    expect(setDisabledPreservingFocus(targetBtn, true, unfocusableDiv)).toBe(keepBtn);
    expect(targetBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(keepBtn);

    // When no other enabled control exists in dialog, falls back to dialog itself
    expect(setDisabledPreservingFocus(keepBtn, true, unfocusableDiv)).toBe(dlg);
    expect(document.activeElement).toBe(dlg);
    dlg.remove();

    // Local data erasure: clicking confirmBtn keeps focus on confirmPanel instead of document.body
    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);
    const handle = openStatsBackupModal(modalRoot, { onReload: vi.fn() });
    try {
      const triggerBtn = handle.element.querySelector<HTMLButtonElement>(
        "#btn-backup-erase-trigger",
      )!;
      const confirmPanel = handle.element.querySelector<HTMLElement>(
        "#backup-erase-confirm-panel",
      )!;
      const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
        "#btn-backup-erase-confirm",
      )!;
      expect(confirmPanel.getAttribute("tabindex")).toBe("-1");
      triggerBtn.click();
      confirmBtn.focus();
      expect(document.activeElement).toBe(confirmBtn);
      confirmBtn.click();
      expect(confirmBtn.disabled).toBe(true);
      expect(document.activeElement).toBe(confirmPanel);
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      handle.close();
    }
  });
});
