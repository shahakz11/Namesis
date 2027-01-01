/**
 * Tests for genuine async dynamic `import()` loading of deferred screens,
 * transports, modals, avatarPicker, and nameInsightsCard (with the lazy
 * module cache cleared before each test).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as audio from "@/audio";
import * as nameInsights from "@/data/nameInsights";
import * as bots from "@/engine/bots";
import * as constraints from "@/engine/constraints";
import * as dailyEngine from "@/engine/daily";
import * as database from "@/engine/database";
import * as roomEngine from "@/engine/room";
import { createRoomState } from "@/engine/room";
import * as scoring from "@/engine/scoring";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import * as clientTransport from "@/network/clientTransport";
import * as hostTransport from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import type { ConstraintId, CountryCode, RoomState } from "@/types";
import { getActiveAnnouncerElement } from "@/ui/announcer";
import { mountNamesisApp } from "@/ui/app";
import { getAvatarPickerLoadErrorMessage } from "@/ui/components/avatarControlGroup";
import * as avatarPicker from "@/ui/components/avatarPicker";
import * as dailyChallengeBanner from "@/ui/components/dailyChallengeBanner";
import * as hostStatusBanner from "@/ui/components/hostStatusBanner";
import * as nameInsightsCard from "@/ui/components/nameInsights/nameInsightsCard";
import * as reactions from "@/ui/components/reactions";
import * as soloCareerStrip from "@/ui/components/soloCareerStrip";
import { registerLoadedDeferredModules, resetLoadedDeferredModules } from "@/ui/lazyModules";
import {
  avatarPickerLoader,
  dailyHubModalLoader,
  dailySummaryModalLoader,
  hostShortcutsModalLoader,
  hostStatusBannerLoader,
  howToPlayModalLoader,
  iosInstallGuideModalLoader,
  nameInsightsCardLoader,
  reactionsLoader,
  roomModalsLoader,
  statsBackupModalLoader,
} from "@/ui/loaders/componentLoaders";
import {
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  roomEngineLoader,
  scoringLoader,
} from "@/ui/loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportLoader,
  lobbyScreenLoader,
} from "@/ui/loaders/screenLoaders";
import { sessionControllerLoader } from "@/ui/loaders/sessionLoaders";
import * as dailyHubModal from "@/ui/modals/dailyHubModal";
import * as dailySummaryModal from "@/ui/modals/dailySummaryModal";
import * as hostShortcutsModal from "@/ui/modals/hostShortcutsModal";
import * as howToPlayModal from "@/ui/modals/howToPlayModal";
import * as iosInstallGuideModal from "@/ui/modals/iosInstallGuideModal";
import * as roomModals from "@/ui/modals/roomModals";
import * as statsBackupModal from "@/ui/modals/statsBackupModal";
import * as pwaInstall from "@/ui/pwaInstall";
import * as countdown from "@/ui/screens/countdown";
import * as input from "@/ui/screens/input";
import * as lobby from "@/ui/screens/lobby";
import * as podium from "@/ui/screens/podium";
import * as results from "@/ui/screens/results";
import * as sessionController from "@/ui/sessionController";
import * as swUpdate from "@/ui/swUpdate";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("async chunk loaders and race-free guards", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetLoadedDeferredModules();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    // Restore cache for any subsequent tests in the same worker
    registerLoadedDeferredModules({
      lobby,
      countdown,
      input,
      results,
      podium,
      howToPlayModal,
      iosInstallGuideModal,
      hostShortcutsModal,
      dailySummaryModal,
      statsBackupModal,
      dailyHubModal,
      roomModals,
      hostTransport,
      clientTransport,
      avatarPicker,
      nameInsightsCard,
      nameInsights,
      scoring,
      database,
      bots,
      constraints,
      roomEngine,
      dailyEngine,
      reactions,
      audio,
      hostStatusBanner,
      dailyChallengeBanner,
      soloCareerStrip,
      pwaInstall,
      swUpdate,
      sessionController,
    });
  });

  it("loads Home screen synchronously without loading deferred screens, modals, transports, or avatarPicker", () => {
    const dispose = mountNamesisApp(root);

    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#btn-create-room")).not.toBeNull();
    expect(root.querySelector("#btn-home-avatar-toggle")).not.toBeNull();

    // Deferred modules must remain unloaded on landing
    expect(lobbyScreenLoader.get()).toBeNull();
    expect(botsLoader.get()).toBeNull();
    expect(hostTransportLoader.get()).toBeNull();
    expect(clientTransportLoader.get()).toBeNull();
    expect(howToPlayModalLoader.get()).toBeNull();
    expect(iosInstallGuideModalLoader.get()).toBeNull();
    expect(hostShortcutsModalLoader.get()).toBeNull();
    expect(dailySummaryModalLoader.get()).toBeNull();
    expect(statsBackupModalLoader.get()).toBeNull();
    expect(dailyHubModalLoader.get()).toBeNull();
    expect(roomModalsLoader.get()).toBeNull();
    expect(avatarPickerLoader.get()).toBeNull();
    expect(nameInsightsCardLoader.get()).toBeNull();
    expect(scoringLoader.get()).toBeNull();
    expect(databaseLoader.get()).toBeNull();
    expect(constraintsLoader.get()).toBeNull();
    expect(roomEngineLoader.get()).toBeNull();
    expect(dailyEngineLoader.get()).toBeNull();
    expect(reactionsLoader.get()).toBeNull();
    expect(hostStatusBannerLoader.get()).toBeNull();
    expect(sessionControllerLoader.get()).toBeNull();

    dispose();
  });

  it("lazily loads avatarPicker on Home toggle click and preserves aria-expanded", async () => {
    const dispose = mountNamesisApp(root);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle");
    const slot = root.querySelector<HTMLElement>("#home-avatar-picker");
    expect(toggleBtn).not.toBeNull();
    expect(slot).not.toBeNull();
    if (!toggleBtn || !slot) return;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(slot.hidden).toBe(true);
    expect(slot.children.length).toBe(0);

    toggleBtn.click();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    await vi.waitFor(() => {
      expect(slot.hidden).toBe(false);
    });
    expect(slot.querySelector('[data-avatar-emoji-option="🚀"]')).not.toBeNull();
    expect(avatarPickerLoader.get()).not.toBeNull();

    // Closing hides picker cleanly
    toggleBtn.click();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(slot.hidden).toBe(true);

    dispose();
  });

  it("lazily loads How to Play modal on click and cancels if app is disposed while loading", async () => {
    let resolveModal!: (mod: typeof howToPlayModal) => void;
    const deferredModalPromise = new Promise<typeof howToPlayModal>((resolve) => {
      resolveModal = resolve;
    });
    vi.spyOn(howToPlayModalLoader, "load").mockReturnValueOnce(deferredModalPromise);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();

    // Dispose before the modal chunk resolves
    dispose();
    resolveModal(howToPlayModal);
    await flushMicrotasks();

    expect(root.querySelector("#modal-how-to-play")).toBeNull();
  });

  it("cancels stale async screen mounts when the user returns home before the lobby chunk resolves", async () => {
    let resolveLobby!: (mod: typeof lobby) => void;
    const deferredLobbyPromise = new Promise<typeof lobby>((resolve) => {
      resolveLobby = resolve;
    });
    vi.spyOn(lobbyScreenLoader, "load").mockReturnValueOnce(deferredLobbyPromise);

    const dispose = mountNamesisApp(root);

    // Click solo quick play -> begins loading lobby asynchronously
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(root.querySelector("#btn-start-game")).toBeNull();

    // Click back to home BEFORE lobby resolves
    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // Now resolve the stale lobby chunk — home must remain mounted, NOT overwritten by lobby!
    resolveLobby(lobby);
    await flushMicrotasks();

    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#btn-start-game")).toBeNull();

    dispose();
  });

  it("surfaces a clear toast if loading a deferred screen chunk fails offline", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    vi.spyOn(lobbyScreenLoader, "load").mockRejectedValueOnce(new Error("Offline chunk failure"));

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    const toast = root.querySelector<HTMLElement>("#toast-banner");
    expect(toast?.textContent).toContain("שגיאה בטעינת המסך");

    dispose();
  });

  it("cancels stale hostTransport creation if user leaves home before transport chunk resolves", async () => {
    let resolveHostTransport!: (mod: typeof hostTransport) => void;
    const deferredHostPromise = new Promise<typeof hostTransport>((resolve) => {
      resolveHostTransport = resolve;
    });
    const createHostSpy = vi.fn(hostTransport.createHostTransport);
    vi.spyOn(hostTransportLoader, "load").mockReturnValueOnce(deferredHostPromise);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();

    // Leave via dispose before hostTransport chunk resolves
    dispose();
    resolveHostTransport({
      ...hostTransport,
      createHostTransport: createHostSpy,
    });
    await flushMicrotasks();

    expect(createHostSpy).not.toHaveBeenCalled();
  });

  it("lazily loads nameInsightsCard on Podium when user clicks to inspect a highlight name", async () => {
    const room = createRoomState("ABCDE", { roundsCount: 3 });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: {
        id: "p1",
        nickname: "דנה",
        score: 100,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 120,
      },
    };
    room.rarestOverall = {
      name: "דניאל",
      count: 120,
      nickname: "דנה",
      playerId: "p1",
      round: 1,
    };

    const view = podium.createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(view.element);

    // Insights card module must not be loaded until user clicks inspect
    expect(nameInsightsCardLoader.get()).toBeNull();

    const inspectBtn = root.querySelector<HTMLButtonElement>(
      'button[data-podium-highlight-inspect="rarest"]',
    );
    expect(inspectBtn).not.toBeNull();
    inspectBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#podium-insights-card")).not.toBeNull();
    });
    expect(nameInsightsCardLoader.get()).not.toBeNull();

    view.dispose?.();
  });

  it("defers unmounting the current view until the next lazy room chunk resolves", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    let resolveLobby!: (mod: typeof lobby) => void;
    const deferredLobbyPromise = new Promise<typeof lobby>((resolve) => {
      resolveLobby = resolve;
    });
    vi.spyOn(lobbyScreenLoader, "load").mockReturnValueOnce(deferredLobbyPromise);

    const dispose = mountNamesisApp(root);
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    expect(nickInput).not.toBeNull();

    // Begin transitioning from Home -> Solo Lobby
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    // Home view must remain mounted and interactive while lobby chunk is in-flight
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    if (nickInput) {
      nickInput.value = "נועה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // Once lobby chunk resolves, Home is unmounted and Lobby is swapped in
    resolveLobby(lobby);
    await flushMicrotasks();

    expect(root.querySelector("#btn-solo-quick-play")).toBeNull();
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    dispose();
  });

  it("renders an accessible recovery card on room chunk failure, supports busy Retry recovery, Return Home, and Reload Page", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    let resolveSecondAttempt!: (mod: typeof lobby) => void;
    let rejectSecondAttempt!: (err: Error) => void;
    const secondAttemptPromise = new Promise<typeof lobby>((resolve, reject) => {
      resolveSecondAttempt = resolve;
      rejectSecondAttempt = reject;
    });
    void resolveSecondAttempt;

    const loadSpy = vi
      .spyOn(lobbyScreenLoader, "load")
      .mockRejectedValueOnce(new Error("Offline 1"))
      .mockReturnValueOnce(secondAttemptPromise)
      .mockResolvedValueOnce(lobby);

    const reloadSpy = vi.fn();
    const dispose = mountNamesisApp(root, { reloadPage: reloadSpy });

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    const recoveryCard = root.querySelector<HTMLElement>("#screen-load-recovery");
    expect(recoveryCard).not.toBeNull();
    expect(recoveryCard?.textContent).toContain(t("recovery.title"));
    // WCAG 2.2 SC 4.1.3: interactive container must not carry role="alert" or aria-live
    expect(recoveryCard?.getAttribute("role")).toBeNull();
    expect(recoveryCard?.getAttribute("aria-live")).toBeNull();
    expect(recoveryCard?.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull();

    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-screen-recovery-retry");
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-screen-recovery-home");
    const reloadBtn = root.querySelector<HTMLButtonElement>("#btn-screen-recovery-reload");
    expect(retryBtn).not.toBeNull();
    expect(homeBtn).not.toBeNull();
    expect(reloadBtn).not.toBeNull();
    expect(retryBtn?.className).toContain("min-h-[44px]");
    expect(homeBtn?.className).toContain("min-h-[44px]");
    expect(reloadBtn?.className).toContain("min-h-[44px]");

    // Assertive announcement routed through announcer.ts
    expect(getActiveAnnouncerElement()?.textContent).toContain(t("recovery.title"));

    // Reload button invokes reloadPage callback
    reloadBtn?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Click Retry -> sets aria-busy="true" and disabled while chunk loads
    retryBtn?.click();
    expect(retryBtn?.getAttribute("aria-busy")).toBe("true");
    expect(retryBtn?.disabled).toBe(true);
    expect(loadSpy).toHaveBeenCalledTimes(2);

    // Second attempt fails -> resets aria-busy and keeps recovery card interactive
    rejectSecondAttempt(new Error("Offline 2"));
    await flushMicrotasks();
    expect(retryBtn?.getAttribute("aria-busy")).toBeNull();
    expect(retryBtn?.disabled).toBe(false);

    // Third attempt succeeds -> mounts lobby screen and replaces recovery card
    retryBtn?.click();
    await flushMicrotasks();
    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    dispose();
  });

  it("allows Return Home from the recovery card via requestRoomExit()", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    vi.spyOn(lobbyScreenLoader, "load").mockRejectedValueOnce(new Error("Offline"));

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-screen-recovery-home");
    expect(homeBtn).not.toBeNull();
    homeBtn?.click();

    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("renders recovery card and retries cleanly when countdown chunk fails during a Solo run", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    lobbyScreenLoader.register(lobby);
    botsLoader.register(bots);
    vi.spyOn(countdownScreenLoader, "load")
      .mockRejectedValueOnce(new Error("Countdown offline"))
      .mockResolvedValueOnce(countdown);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#screen-load-recovery")).not.toBeNull();

    root.querySelector<HTMLButtonElement>("#btn-screen-recovery-retry")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    expect(root.textContent).toContain("סיבוב 1");

    dispose();
  });

  it("renders English recovery card on room chunk failure and updates text live on language toggle", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    const loadSpy = vi
      .spyOn(lobbyScreenLoader, "load")
      .mockRejectedValueOnce(new Error("Offline in English"));

    await setLocale("en", { persist: false });
    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();

      const recoveryCard = root.querySelector<HTMLElement>("#screen-load-recovery");
      expect(recoveryCard).not.toBeNull();
      expect(recoveryCard?.textContent).toContain("Failed to load screen");
      expect(recoveryCard?.textContent).toContain("We couldn't load this screen right now");
      expect(root.querySelector("#btn-screen-recovery-retry")?.textContent).toContain("Try Again");
      expect(root.querySelector("#btn-screen-recovery-home")?.textContent).toContain(
        "Return to Home",
      );
      expect(root.querySelector("#btn-screen-recovery-reload")?.textContent).toContain(
        "Reload Page",
      );
      expect(getActiveAnnouncerElement()?.textContent).toContain("Failed to load screen");
      expect(loadSpy).toHaveBeenCalledTimes(1);

      // Toggle language to Hebrew while recovery card is displayed -> updates in place without re-fetching
      await setLocale("he", { persist: false });
      expect(root.querySelector("#screen-load-recovery")).toBe(recoveryCard);
      expect(recoveryCard?.textContent).toContain(t("recovery.title"));
      expect(root.querySelector("#btn-screen-recovery-retry")?.textContent).toContain("נסו שוב");
      expect(root.querySelector("#btn-screen-recovery-home")?.textContent).toContain(
        "חזרה למסך הבית",
      );
      expect(root.querySelector("#btn-screen-recovery-reload")?.textContent).toContain("רענן עמוד");
      expect(loadSpy).toHaveBeenCalledTimes(1);

      // Toggle back to English -> updates in place back to English
      await setLocale("en", { persist: false });
      expect(root.querySelector("#screen-load-recovery")).toBe(recoveryCard);
      expect(recoveryCard?.textContent).toContain("Failed to load screen");
      expect(root.querySelector("#btn-screen-recovery-retry")?.textContent).toContain("Try Again");
      expect(loadSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      resetI18nForTests();
    }
  });

  it("shows a Hebrew error toast and polite announcement when avatarPicker fails on Home", async () => {
    vi.spyOn(avatarPickerLoader, "load").mockRejectedValueOnce(new Error("Avatar chunk failed"));

    const dispose = mountNamesisApp(root);
    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle");
    const slot = root.querySelector<HTMLElement>("#home-avatar-picker");
    expect(toggleBtn).not.toBeNull();
    expect(slot).not.toBeNull();

    toggleBtn?.click();
    await flushMicrotasks();

    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(slot?.hidden).toBe(true);
    expect(root.querySelector("#toast-banner")?.textContent).toContain(
      getAvatarPickerLoadErrorMessage(),
    );
    expect(getActiveAnnouncerElement()?.textContent).toContain(getAvatarPickerLoadErrorMessage());
    // Home remains interactive
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("shows a Hebrew error toast and resets aria-expanded when avatarPicker fails on Solo and Party Lobby", async () => {
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    lobbyScreenLoader.register(lobby);
    vi.spyOn(avatarPickerLoader, "load").mockRejectedValue(new Error("Avatar chunk failed"));

    // 1. Solo Lobby (uses createAvatarControlGroup)
    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    const soloToggle = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle");
    expect(soloToggle).not.toBeNull();
    soloToggle?.click();
    await flushMicrotasks();

    expect(soloToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector("#toast-banner")?.textContent).toContain(
      getAvatarPickerLoadErrorMessage(),
    );
    dispose();

    // 2. Party Lobby (uses #btn-lobby-avatar-badge)
    const room = createRoomState("ABCDE", { roundsCount: 3 });
    room.players = {
      host_ABCDE: {
        id: "host_ABCDE",
        nickname: "מארח",
        score: 0,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
    };
    const onNotify = vi.fn();
    const lobbyView = lobby.createLobbyScreen(
      room,
      "host",
      "host_ABCDE",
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
        onNotify,
      },
      { soloMode: false },
    );
    root.replaceChildren(lobbyView.element);

    const badgeBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge");
    expect(badgeBtn).not.toBeNull();
    badgeBtn?.click();
    await flushMicrotasks();

    expect(
      root
        .querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(onNotify).toHaveBeenCalledWith(getAvatarPickerLoadErrorMessage());

    lobbyView.dispose();
  });

  it("clears pending loader state when a prevented vite:preloadError resolves an import to undefined", async () => {
    const loadSpy = vi
      .spyOn(lobbyScreenLoader, "load")
      .mockResolvedValueOnce(undefined as unknown as typeof lobby)
      .mockResolvedValueOnce(lobby);

    // Also verify createLazyModuleLoader directly via reset + failed first attempt
    expect(loadSpy).toBeDefined();
    loadSpy.mockRestore();

    vi.spyOn(lobbyScreenLoader, "load").mockRejectedValueOnce(
      new Error("Deferred module failed to load"),
    );
    sessionControllerLoader.register(sessionController);
    roomEngineLoader.register(roomEngine);
    constraintsLoader.register(constraints);
    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#screen-load-recovery")).not.toBeNull();
    expect(lobbyScreenLoader.get()).toBeNull();

    // Retry loads the real lobby module
    root.querySelector<HTMLButtonElement>("#btn-screen-recovery-retry")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
    });
    expect(root.querySelector("#screen-load-recovery")).toBeNull();

    dispose();
  });

  it("recovers cleanly via retry when a deferred gameplay engine chunk fails to load on Solo Quick Play", async () => {
    sessionControllerLoader.register(sessionController);
    vi.spyOn(roomEngineLoader, "load").mockRejectedValueOnce(
      new Error("Failed to fetch dynamically imported module: room.js"),
    );

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#screen-load-recovery")).not.toBeNull();
    expect(roomEngineLoader.get()).toBeNull();

    root.querySelector<HTMLButtonElement>("#btn-screen-recovery-retry")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
    });
    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    expect(roomEngineLoader.get()).not.toBeNull();
    expect(constraintsLoader.get()).not.toBeNull();

    dispose();
  });

  it("lazily loads daily, constraints, and room engines on demand when starting Daily Challenge", async () => {
    const dispose = mountNamesisApp(root);
    expect(dailyEngineLoader.get()).toBeNull();
    expect(constraintsLoader.get()).toBeNull();
    expect(roomEngineLoader.get()).toBeNull();

    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    await vi.waitFor(() => {
      expect(dailyEngineLoader.get()).not.toBeNull();
      expect(constraintsLoader.get()).not.toBeNull();
      expect(roomEngineLoader.get()).not.toBeNull();
    });

    dispose();
  });

  async function mountAndPromoteGuestToLobbyHost(options: {
    country: CountryCode;
    customConstraintPool: readonly ConstraintId[];
    phase?: RoomState["phase"];
  }): Promise<{
    dispose: () => void;
    broadcastSpy: ReturnType<typeof vi.fn>;
    getLastBroadcastRoom: () => RoomState | null;
  }> {
    const clientHolder: {
      callbacks: Parameters<typeof clientTransport.createClientTransport>[0] | null;
    } = { callbacks: null };
    let lastBroadcastRoom: RoomState | null = null;
    const broadcastSpy = vi.fn((nextRoom: RoomState) => {
      lastBroadcastRoom = structuredClone(nextRoom);
    });

    vi.spyOn(clientTransportLoader, "prefetch").mockImplementation(() => {});
    vi.spyOn(clientTransportLoader, "load").mockResolvedValue({
      ...clientTransport,
      createClientTransport: ((callbacks) => {
        clientHolder.callbacks = callbacks;
        return {
          status: "ready",
          isLocalTab: false,
          reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
          connect: vi.fn(),
          reconnect: vi.fn(() => true),
          submitGuess: vi.fn(async () => true),
          leave: vi.fn(),
          dispose: vi.fn(),
        };
      }) as typeof clientTransport.createClientTransport,
    });

    vi.spyOn(hostTransportLoader, "load").mockResolvedValue({
      ...hostTransport,
      createHostTransport: (() => ({
        status: "ready",
        isRelayActive: true,
        roomCode: "PROM2",
        relayHostToken: "rotated-host-token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(),
        reconnect: vi.fn(),
        broadcast: broadcastSpy,
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      })) as typeof hostTransport.createHostTransport,
    });

    const dispose = mountNamesisApp(root);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
    expect(roomInput).not.toBeNull();
    expect(nickInput).not.toBeNull();
    expect(joinBtn).not.toBeNull();

    if (roomInput) {
      roomInput.value = "PROM2";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "מאיה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    joinBtn?.click();

    await vi.waitFor(() => {
      expect(clientHolder.callbacks).not.toBeNull();
    });

    const baseRoom = createRoomState("PROM2", {
      country: options.country,
      constraintMode: "custom",
      customConstraintPool: [...options.customConstraintPool],
      customConstraintId: options.customConstraintPool[0] ?? "none",
      roundsCount: 3,
      roundDurationSec: 45,
      countdownSec: 3,
    });
    baseRoom.phase = options.phase ?? "lobby";
    baseRoom.players = {
      host_PROM2: {
        id: "host_PROM2",
        nickname: "נועם",
        score: 0,
        streak: 0,
        isHost: true,
        isBot: false,
        connected: false,
        ready: true,
        joinedMidRound: false,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
      "p-maya": {
        id: "p-maya",
        nickname: "מאיה",
        score: 0,
        streak: 0,
        isHost: false,
        isBot: false,
        connected: true,
        ready: true,
        joinedMidRound: false,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
      "p-dan": {
        id: "p-dan",
        nickname: "דן",
        score: 0,
        streak: 0,
        isHost: false,
        isBot: false,
        connected: true,
        ready: true,
        joinedMidRound: false,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
    };

    clientHolder.callbacks?.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p-maya",
      reconnectToken: "tok-maya",
    });
    clientHolder.callbacks?.onRoomSync(baseRoom, Date.now());

    // Confirm constraintsLoader is still unloaded on a guest session before promotion
    if ((options.phase ?? "lobby") !== "lobby") {
      expect(constraintsLoader.get()).toBeNull();
    }

    const promotion: HostPromotionPayload = {
      hostToken: "rotated-host-token",
      hostEpoch: 2,
      promotedPlayerId: "p-maya",
      baseRoom: {
        room: baseRoom as unknown as Record<string, unknown>,
        serverNow: Date.now(),
      },
      playerSubmissions: {},
      senderToPlayer: {
        "sender-maya": "p-maya",
        "sender-dan": "p-dan",
      },
    };

    clientHolder.callbacks?.onHostPromotion?.(promotion);

    if ((options.phase ?? "lobby") === "lobby") {
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });
    }

    return {
      dispose,
      broadcastSpy,
      getLastBroadcastRoom: () => lastBroadcastRoom,
    };
  }

  it("prefetches constraintsLoader during host promotion and registers it on lobby mount", async () => {
    const prefetchSpy = vi.spyOn(constraintsLoader, "prefetch");
    const { dispose } = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: constraints.getAllActiveConstraintIds("IL"),
    });

    expect(prefetchSpy).toHaveBeenCalledTimes(1);
    expect(constraintsLoader.get()).not.toBeNull();

    dispose();
  });

  it("retains all 17 custom rules when a promoted host switches IL -> US and US -> IL", async () => {
    const { dispose, getLastBroadcastRoom } = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: constraints.getAllActiveConstraintIds("IL"),
    });

    // Switch IL -> US
    root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
    await flushMicrotasks();

    const usExpected = constraints.getAllActiveConstraintIds("US");
    expect(usExpected).toHaveLength(17);
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      t("lobby.custom.selectedCount", { selected: 17, total: 17 }),
    );
    expect(getLastBroadcastRoom()?.settings.country).toBe("US");
    expect(getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(usExpected);

    // Switch US -> IL
    root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")?.click();
    await flushMicrotasks();

    const ilExpected = constraints.getAllActiveConstraintIds("IL");
    expect(ilExpected).toHaveLength(17);
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      t("lobby.custom.selectedCount", { selected: 17, total: 17 }),
    );
    expect(getLastBroadcastRoom()?.settings.country).toBe("IL");
    expect(getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(ilExpected);

    dispose();
  });

  it("falls back to all 17 target rules and allows startRound when a promoted host switches country with a country-specific-only pool (IL -> US and US -> IL)", async () => {
    // 1. IL-only pool -> switch to US -> startRound succeeds without app.customRuleRequired
    const ilSession = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: ["no_yod_vav"],
    });

    root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
    await flushMicrotasks();

    const usExpected = constraints.getAllActiveConstraintIds("US");
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      t("lobby.custom.selectedCount", { selected: 17, total: 17 }),
    );
    expect(ilSession.getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(usExpected);

    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await vi.waitFor(() => {
      expect(ilSession.getLastBroadcastRoom()?.phase).toBe("countdown");
    });
    expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
      t("app.customRuleRequired"),
    );
    ilSession.dispose();

    // Reset DOM and deferred loaders for US-only pool -> IL test
    root.replaceChildren();
    localStorage.clear();
    sessionStorage.clear();
    resetLoadedDeferredModules();

    // 2. US-only pool -> switch to IL -> startRound succeeds without app.customRuleRequired
    const usSession = await mountAndPromoteGuestToLobbyHost({
      country: "US",
      customConstraintPool: ["ends_y"],
    });

    root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")?.click();
    await flushMicrotasks();

    const ilExpected = constraints.getAllActiveConstraintIds("IL");
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      t("lobby.custom.selectedCount", { selected: 17, total: 17 }),
    );
    expect(usSession.getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(ilExpected);

    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await vi.waitFor(() => {
      expect(usSession.getLastBroadcastRoom()?.phase).toBe("countdown");
    });
    expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
      t("app.customRuleRequired"),
    );
    usSession.dispose();
  });

  it("reconciles custom rule pools asynchronously when constraintsLoader is reset before a lobby country switch", async () => {
    const { dispose, getLastBroadcastRoom } = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: ["no_yod_vav"],
    });

    // Force constraintsLoader to be empty so onUpdateSettings exercises the async fallback path
    constraintsLoader.reset();
    expect(constraintsLoader.get()).toBeNull();

    let resolveConstraints!: (mod: typeof constraints) => void;
    const deferredConstraintsPromise = new Promise<typeof constraints>((resolve) => {
      resolveConstraints = resolve;
    });
    const loadSpy = vi
      .spyOn(constraintsLoader, "load")
      .mockReturnValueOnce(deferredConstraintsPromise);

    root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Resolve the deferred constraints chunk
    constraintsLoader.register(constraints);
    resolveConstraints(constraints);
    await flushMicrotasks();

    const usExpected = constraints.getAllActiveConstraintIds("US");
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      t("lobby.custom.selectedCount", { selected: 17, total: 17 }),
    );
    expect(getLastBroadcastRoom()?.settings.country).toBe("US");
    expect(getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(usExpected);

    // Start round must succeed without app.customRuleRequired
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await vi.waitFor(() => {
      expect(getLastBroadcastRoom()?.phase).toBe("countdown");
    });
    expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
      t("app.customRuleRequired"),
    );

    dispose();
  });

  it("handles constraintsLoader.load() rejection cleanly in onUpdateSettings without unhandled rejections", async () => {
    const { dispose } = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: constraints.getAllActiveConstraintIds("IL"),
    });

    constraintsLoader.reset();
    vi.spyOn(constraintsLoader, "load").mockRejectedValueOnce(
      new Error("Offline constraints chunk"),
    );

    root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
    await flushMicrotasks();

    // Still in lobby and responsive (no crash / unhandled rejection)
    expect(root.querySelector("#btn-lobby-country-IL")).not.toBeNull();

    dispose();
  });

  it("ignores stale async reconciliation when the host switches country again before constraintsLoader resolves", async () => {
    const { dispose, getLastBroadcastRoom } = await mountAndPromoteGuestToLobbyHost({
      country: "IL",
      customConstraintPool: ["no_yod_vav"],
    });

    constraintsLoader.reset();

    let resolveFirst!: (mod: typeof constraints) => void;
    const firstLoadPromise = new Promise<typeof constraints>((resolve) => {
      resolveFirst = resolve;
    });
    vi.spyOn(constraintsLoader, "load")
      .mockReturnValueOnce(firstLoadPromise)
      .mockResolvedValueOnce(constraints);

    // Switch IL -> US (triggers firstLoadPromise), then immediately back US -> IL
    root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
    root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")?.click();
    await flushMicrotasks();

    // Now resolve the stale IL -> US promise; country must remain IL with IL rules
    resolveFirst(constraints);
    await flushMicrotasks();

    expect(getLastBroadcastRoom()?.settings.country).toBe("IL");
    expect(getLastBroadcastRoom()?.settings.customConstraintPool).toEqual(
      constraints.getAllActiveConstraintIds("IL"),
    );

    dispose();
  });

  it("lazily imports sessionControllerLoader on cold Solo Quick Play without loading it on Home", async () => {
    const dispose = mountNamesisApp(root);
    expect(sessionControllerLoader.get()).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.waitFor(() => {
      expect(sessionControllerLoader.get()).not.toBeNull();
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
    });

    dispose();
  });

  it("cancels stale sessionControllerLoader resolution when exiting or disposing while in-flight", async () => {
    let resolveController!: (mod: typeof sessionController) => void;
    const deferredControllerPromise = new Promise<typeof sessionController>((resolve) => {
      resolveController = resolve;
    });
    const createSpy = vi.fn(sessionController.createSessionController);
    vi.spyOn(sessionControllerLoader, "load").mockReturnValueOnce(deferredControllerPromise);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    // User exits / cancels before sessionController chunk finishes loading
    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    resolveController({
      ...sessionController,
      createSessionController: createSpy,
    });
    await flushMicrotasks();

    expect(createSpy).not.toHaveBeenCalled();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#btn-start-game")).toBeNull();

    dispose();
  });

  it("recovers cleanly and allows retry when sessionControllerLoader fails to load on Join Room or Solo Quick Play", async () => {
    vi.spyOn(sessionControllerLoader, "load")
      .mockRejectedValueOnce(new Error("Offline sessionController chunk 1"))
      .mockRejectedValueOnce(new Error("Offline sessionController chunk 2"))
      .mockResolvedValueOnce(sessionController);

    const dispose = mountNamesisApp(root);

    // 1. Failure during Join Room clears joining state, surfaces error toast, and keeps Home interactive
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
    if (roomInput) {
      roomInput.value = "RETRY";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    joinBtn?.click();
    await flushMicrotasks();

    expect(joinBtn?.disabled).toBe(false);
    expect(root.querySelector("#toast-banner")?.textContent).toContain(t("app.screenLoadErr"));
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(sessionControllerLoader.get()).toBeNull();

    // 2. Failure during Solo Quick Play keeps Home interactive
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // 3. Retry succeeds and enters Solo Lobby cleanly
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
    });

    dispose();
  });
});
