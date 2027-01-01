import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as audio from "@/audio";
import * as nameInsights from "@/data/nameInsights";
import * as bots from "@/engine/bots";
import * as constraints from "@/engine/constraints";
import * as dailyEngine from "@/engine/daily";
import * as database from "@/engine/database";
import * as roomEngine from "@/engine/room";
import * as scoring from "@/engine/scoring";
import {
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  registerHeCatalog,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import * as clientTransport from "@/network/clientTransport";
import * as hostTransport from "@/network/hostTransport";
import { saveHostSession } from "@/network/matchRecorder";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { loadHostSession, loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { mountNamesisApp } from "./app";
import * as avatarPicker from "./components/avatarPicker";
import * as dailyChallengeBanner from "./components/dailyChallengeBanner";
import * as hostStatusBanner from "./components/hostStatusBanner";
import * as nameInsightsCard from "./components/nameInsights/nameInsightsCard";
import * as reactions from "./components/reactions";
import * as soloCareerStrip from "./components/soloCareerStrip";
import { openExitConfirmModal } from "./exitConfirmDialog";
import * as hostTransportBridge from "./hostTransportBridge";
import { registerLoadedDeferredModules, resetLoadedDeferredModules } from "./lazyModules";
import {
  dailyHubModalLoader,
  dailySummaryModalLoader,
  hostShortcutsModalLoader,
  howToPlayModalLoader,
  iosInstallGuideModalLoader,
  roomModalsLoader,
  statsBackupModalLoader,
} from "./loaders/componentLoaders";
import { countdownScreenLoader } from "./loaders/screenLoaders";
import * as dailyHubModal from "./modals/dailyHubModal";
import * as dailySummaryModal from "./modals/dailySummaryModal";
import * as hostShortcutsModal from "./modals/hostShortcutsModal";
import * as howToPlayModal from "./modals/howToPlayModal";
import * as iosInstallGuideModal from "./modals/iosInstallGuideModal";
import * as roomModals from "./modals/roomModals";
import * as statsBackupModal from "./modals/statsBackupModal";
import * as pwaInstall from "./pwaInstall";
import * as countdown from "./screens/countdown";
import * as input from "./screens/input";
import * as lobby from "./screens/lobby";
import * as podium from "./screens/podium";
import * as results from "./screens/results";
import * as sessionController from "./sessionController";
import * as swUpdate from "./swUpdate";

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

function registerNonModalModules(): void {
  registerLoadedDeferredModules({
    lobby,
    countdown,
    input,
    results,
    podium,
    hostTransport,
    hostTransportBridge,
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
}

function registerAllModalModules(): void {
  registerLoadedDeferredModules({
    howToPlayModal,
    iosInstallGuideModal,
    hostShortcutsModal,
    dailySummaryModal,
    statsBackupModal,
    dailyHubModal,
    roomModals,
  });
}

function mockAllModalLoadersRejected(): Array<ReturnType<typeof vi.spyOn>> {
  const loaders = [
    howToPlayModalLoader,
    iosInstallGuideModalLoader,
    hostShortcutsModalLoader,
    dailySummaryModalLoader,
    statsBackupModalLoader,
    dailyHubModalLoader,
    roomModalsLoader,
  ];
  return loaders.map((loader) =>
    vi.spyOn(loader, "load").mockRejectedValue(new Error("Offline modal chunk")),
  );
}

describe("Core bundled exit confirmation dialog and direct screen recovery exit", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    resetI18nForTests();
    registerHeCatalog(deferredHeCatalog);
    resetLoadedDeferredModules();
    registerNonModalModules();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    registerHeCatalog(deferredHeCatalog);
    registerNonModalModules();
    registerAllModalModules();
  });

  it("renders localized Hebrew and English strings for Solo, Party guest, Party host, and host transfer without loading deferred catalogs", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    expect(isDeferredHebrewCatalogLoaded()).toBe(false);
    expect(isDeferredEnglishCatalogLoaded()).toBe(false);

    // Hebrew (core he.ts)
    const heSolo = openExitConfirmModal(root, { isHost: true, soloMode: true, onConfirm: vi.fn() });
    expect(heSolo.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "יציאה מהמשחק?",
    );
    expect(heSolo.element.querySelector("#btn-confirm-exit")?.textContent).toContain(
      "יציאה למסך הבית",
    );
    heSolo.close();

    const heTransfer = openExitConfirmModal(root, {
      isHost: true,
      soloMode: false,
      willTransferHost: true,
      onConfirm: vi.fn(),
    });
    expect(heTransfer.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "לעזוב ולהעביר את ניהול החדר?",
    );
    expect(heTransfer.element.querySelector("#btn-confirm-exit")?.textContent).toContain(
      "העבר ניהול וצא",
    );
    heTransfer.close();

    expect(isDeferredHebrewCatalogLoaded()).toBe(false);

    // English (core en.ts only, no deferredEn)
    await setLocale("en", { persist: false, includeDeferred: false });
    expect(isDeferredEnglishCatalogLoaded()).toBe(false);

    const enSolo = openExitConfirmModal(root, { isHost: true, soloMode: true, onConfirm: vi.fn() });
    expect(enSolo.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "Exit Game?",
    );
    expect(enSolo.element.querySelector("#btn-confirm-exit")?.textContent).toContain(
      "Exit to Home",
    );
    enSolo.close();

    const enHost = openExitConfirmModal(root, {
      isHost: true,
      soloMode: false,
      willTransferHost: false,
      onConfirm: vi.fn(),
    });
    expect(enHost.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "Close Room?",
    );
    expect(enHost.element.querySelector("#btn-confirm-exit")?.textContent).toContain("Close Room");
    enHost.close();

    const enTransfer = openExitConfirmModal(root, {
      isHost: true,
      soloMode: false,
      willTransferHost: true,
      onConfirm: vi.fn(),
    });
    expect(enTransfer.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "Leave & Transfer Host?",
    );
    expect(enTransfer.element.querySelector("#btn-confirm-exit")?.textContent).toContain(
      "Transfer & Leave",
    );
    enTransfer.close();

    const enGuest = openExitConfirmModal(root, {
      isHost: false,
      soloMode: false,
      onConfirm: vi.fn(),
    });
    expect(enGuest.element.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "Leave Game?",
    );
    expect(enGuest.element.querySelector("#btn-confirm-exit")?.textContent).toContain("Leave Room");
    enGuest.close();

    expect(isDeferredEnglishCatalogLoaded()).toBe(false);
  });

  it("opens #modal-exit-confirm synchronously on header exit and popstate even when deferred modal loaders reject, and exits Solo cleanly", async () => {
    const loadSpies = mockAllModalLoadersRejected();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();

    // 1. Header exit opens #modal-exit-confirm synchronously without calling any modal loader
    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-exit-confirm");
    expect(dialog).not.toBeNull();
    for (const spy of loadSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    // Dismiss via Escape / cancel event
    dialog?.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();

    // 2. Browser back (popstate) opens #modal-exit-confirm synchronously and preserves history guard
    const pushStateSpy = vi.spyOn(window.history, "pushState");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy).toHaveBeenCalled();
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    for (const spy of loadSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    // 3. Confirming exit returns to Home cleanly
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("exits Daily Challenge via core exit confirmation dialog when deferred modal loaders reject", async () => {
    const loadSpies = mockAllModalLoadersRejected();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    for (const spy of loadSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-daily-challenge")).not.toBeNull();

    dispose();
  });

  it("reopens #modal-exit-confirm in the new locale on language toggle without calling deferred modal loaders", async () => {
    const loadSpies = mockAllModalLoadersRejected();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    expect(root.querySelector("#modal-exit-confirm-title")?.textContent).toBe("יציאה מהמשחק?");

    await setLocale("en", { persist: false, includeDeferred: false });
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    expect(root.querySelector("#modal-exit-confirm-title")?.textContent).toBe("Exit Game?");
    for (const spy of loadSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    dispose();
  });

  it("exits directly via exitRoomToHome from screen recovery Return to Home in active Solo round without opening a modal", async () => {
    const loadSpies = mockAllModalLoadersRejected();
    countdownScreenLoader.reset();
    vi.spyOn(countdownScreenLoader, "load").mockRejectedValueOnce(new Error("Countdown offline"));

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();

    const recoveryCard = root.querySelector("#screen-load-recovery");
    expect(recoveryCard).not.toBeNull();

    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-screen-recovery-home");
    expect(homeBtn).not.toBeNull();
    homeBtn?.click();

    // Must return directly to Home with no confirmation modal and no deferred modal loader call
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#screen-load-recovery")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    for (const spy of loadSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    dispose();
  });

  it("runs relay host handoff and clears host session when exiting Party room via recovery Return to Home or core exit dialog", async () => {
    const leaveRoomMock = vi.fn().mockResolvedValue(true);
    vi.spyOn(hostTransport, "createHostTransport").mockImplementation((callbacks) => {
      return {
        status: "ready",
        isRelayActive: true,
        roomCode: "PRTY1",
        relayHostToken: "relay_host_token_12345678901234567890123456",
        relayPlayerSenders: { p_guest: "sender_guest" },
        playerReconnectTokens: { p_guest: "token_guest_1234567890123456789012345678" },
        start: vi.fn((initialCode: string) => {
          callbacks.onPeerStatusChange("ready", initialCode);
          callbacks.onClientJoin("p_guest", "Guest", true);
        }),
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        leaveRoom: leaveRoomMock,
        dispose: vi.fn(),
      } as unknown as hostTransport.HostTransport;
    });
    mockAllModalLoadersRejected();

    const savedRoom = roomEngine.createRoomState("PRTY1", { hostPlays: true });
    savedRoom.phase = "countdown";
    savedRoom.roundRemainingMs = 3000;
    savedRoom.roundEndsAt = Date.now() + 3000;
    savedRoom.players["p_host"] = {
      id: "p_host",
      nickname: "Host",
      score: 0,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
    };
    savedRoom.players["p_guest"] = {
      id: "p_guest",
      nickname: "Guest",
      score: 0,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
    };
    saveHostSession({
      roomCode: "PRTY1",
      relayHostToken: "relay_host_token_12345678901234567890123456",
      hostNickname: "Host",
      localPlayerId: "p_host",
      isSolo: false,
      room: savedRoom,
      savedAt: Date.now(),
    });
    savePlayerSession({
      playerId: "p_guest",
      roomCode: "PRTY1",
      nickname: "Guest",
      role: "player",
      savedAt: Date.now(),
    });

    countdownScreenLoader.reset();
    vi.spyOn(countdownScreenLoader, "load").mockRejectedValueOnce(new Error("Countdown offline"));

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#screen-load-recovery")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-screen-recovery-home")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(leaveRoomMock).toHaveBeenCalledWith({ handoff: true });
    expect(loadHostSession()).toBeNull();
    expect(loadPlayerSession()).not.toBeNull();

    dispose();
  });

  it("preserves focus trapping, background inertness, and focus restoration in openExitConfirmModal", () => {
    const appShell = document.createElement("div");
    const mainContent = document.createElement("main");
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.textContent = "Exit";
    mainContent.appendChild(triggerBtn);
    const modalRoot = document.createElement("div");
    appShell.appendChild(mainContent);
    appShell.appendChild(modalRoot);
    root.appendChild(appShell);

    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    const handle = openExitConfirmModal(modalRoot, {
      isHost: false,
      onConfirm: vi.fn(),
    });

    // Background sibling is marked inert while dialog is open
    expect(mainContent.hasAttribute("inert")).toBe(true);

    // Tab cycles inside dialog buttons
    const buttons = Array.from(handle.element.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.length).toBe(3);
    const firstBtn = buttons[0]!;
    const lastBtn = buttons[buttons.length - 1]!;
    expect(document.activeElement).toBe(firstBtn);

    // Shift+Tab from first button wraps to last button
    const shiftTab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true });
    document.dispatchEvent(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastBtn);

    // Tab from last button wraps to first button
    const forwardTab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    document.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstBtn);

    // Closing removes inert and restores focus to triggerBtn
    handle.close();
    expect(mainContent.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(triggerBtn);
  });
});
