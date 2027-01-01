import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { privacyNoticeModalLoader } from "./loaders/componentLoaders";
import { sessionControllerLoader } from "./loaders/sessionLoaders";
import { openHostShortcutsModal, openHowToPlayModal } from "./modals";
import type { SessionController } from "./sessionController";
import type { ActiveRoundTimerState } from "./sessionTypes";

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

async function flushMicrotasks(count = 15): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

async function advanceFakeTime(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flushMicrotasks();
}

function makeTimerState(overrides: Partial<ActiveRoundTimerState> = {}): ActiveRoundTimerState {
  return {
    phase: "input",
    isPaused: false,
    isFinalizing: false,
    remainingMs: 25_000,
    totalDurationMs: 30_000,
    isSoloSession: false,
    isDailyChallenge: true,
    role: "host",
    ...overrides,
  };
}

describe("Modal round timer subbar (unit)", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    vi.useFakeTimers();
    root = document.createElement("div");
    document.body.appendChild(root);
    resetI18nForTests();
    await setLocale("en");
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    resetI18nForTests();
  });

  it("omits the timer subbar outside the active input phase", () => {
    for (const phase of ["lobby", "countdown", "results", "podium", "finalizing"] as const) {
      const handle = openHowToPlayModal(root, undefined, "IL", {
        roundTimer: {
          getState: () => makeTimerState({ phase }),
        },
      });
      expect(handle.element.querySelector("#modal-round-timer-strip")).toBeNull();
      handle.close();
    }

    const finalizingFlagHandle = openHostShortcutsModal(root, {
      roundTimer: {
        getState: () => makeTimerState({ phase: "input", isFinalizing: true }),
      },
    });
    expect(finalizingFlagHandle.element.querySelector("#modal-round-timer-strip")).toBeNull();
    finalizingFlagHandle.close();
  });

  it("updates live countdown, switches to urgent at <=5s, and stops on round end or close", async () => {
    let current = makeTimerState({ remainingMs: 7_000 });
    const getState = vi.fn(() => current);

    const handle = openHowToPlayModal(root, undefined, "IL", {
      roundTimer: { getState },
    });

    const strip = handle.element.querySelector<HTMLElement>("#modal-round-timer-strip");
    const seconds = handle.element.querySelector<HTMLElement>("#modal-round-timer-seconds");
    const label = handle.element.querySelector<HTMLElement>("#modal-round-timer-label");
    expect(strip).not.toBeNull();
    expect(strip?.dataset.timerState).toBe("running");
    expect(seconds?.textContent).toBe("7");
    expect(label?.textContent).toBe("Timer still running");

    // Tick down into urgent window (<=5s)
    current = makeTimerState({ remainingMs: 4_200 });
    await vi.advanceTimersByTimeAsync(250);
    expect(strip?.dataset.timerState).toBe("urgent");
    expect(strip?.className).toContain("timer-urgent");
    expect(seconds?.textContent).toBe("5");

    // Exit input phase -> switches to neutral ended state and stops polling
    current = makeTimerState({ phase: "results", remainingMs: 0 });
    await vi.advanceTimersByTimeAsync(250);
    expect(strip?.dataset.timerState).toBe("ended");
    expect(label?.textContent).toBe("Round ended");
    const callsAfterEnd = getState.mock.calls.length;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(getState.mock.calls.length).toBe(callsAfterEnd);

    handle.close();
  });

  it("clears the live countdown interval unconditionally on dialog close", async () => {
    const getState = vi.fn(() => makeTimerState({ remainingMs: 18_000 }));
    const handle = openHostShortcutsModal(root, {
      isHost: true,
      isDailyChallenge: true,
      roundTimer: { getState },
    });

    await vi.advanceTimersByTimeAsync(450);
    const callsBeforeClose = getState.mock.calls.length;
    expect(callsBeforeClose).toBeGreaterThan(1);

    handle.close();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getState.mock.calls.length).toBe(callsBeforeClose);
  });
});

describe("Auto-pause Solo rounds and live modal timer strip (integration)", () => {
  let root: HTMLDivElement;
  let unmount: (() => void) | null = null;

  beforeEach(async () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    root = document.createElement("div");
    document.body.appendChild(root);
    resetI18nForTests();
    await setLocale("en");
  });

  afterEach(() => {
    unmount?.();
    unmount = null;
    vi.useRealTimers();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    root.remove();
    resetI18nForTests();
  });

  async function enterSoloInputPhase(): Promise<void> {
    unmount = mountNamesisApp(root);
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();
    await advanceFakeTime(3_500);

    expect(root.querySelector("#inp-guess")).not.toBeNull();
    expect(root.querySelector("#timer-seconds")).not.toBeNull();
  }

  async function enterUntimedSoloInputPhase(): Promise<void> {
    unmount = mountNamesisApp(root);
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    const untimedRadio = root.querySelector<HTMLInputElement>(
      'input[name="lobby-timer"][value="0"]',
    );
    expect(untimedRadio).not.toBeNull();
    untimedRadio?.click();
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();
    await advanceFakeTime(3_500);

    expect(root.querySelector("#inp-guess")).not.toBeNull();
    expect(root.querySelector('#timer-pill[data-untimed="true"]')).not.toBeNull();
  }

  async function enterDailyInputPhase(): Promise<void> {
    unmount = mountNamesisApp(root);
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    await flushMicrotasks();
    await advanceFakeTime(3_500);

    expect(root.querySelector("#inp-guess")).not.toBeNull();
    expect(root.querySelector("#timer-seconds")).not.toBeNull();
  }

  it("auto-pauses a running Solo round on How to Play open, freezes timer, announces politely, and resumes with focus on close", async () => {
    await enterSoloInputPhase();
    await advanceFakeTime(2_000);

    const timerBefore = Number(root.querySelector("#timer-seconds")?.textContent);
    expect(timerBefore).toBeLessThan(30);

    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();

    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    expect(dialog).not.toBeNull();
    const strip = dialog?.querySelector<HTMLElement>("#modal-round-timer-strip");
    expect(strip?.dataset.timerState).toBe("paused");
    expect(dialog?.querySelector("#modal-round-timer-label")?.textContent).toBe("Round paused");
    expect(dialog?.querySelector("#modal-round-timer-seconds")?.textContent).toBe(
      String(timerBefore),
    );
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);

    // Polite screen-reader announcement inside active dialog announcer
    const activeAnnouncer = getActiveAnnouncerElement();
    expect(activeAnnouncer?.textContent).toContain("Round paused");

    // Advance 4s while modal stays open -> timer must remain completely frozen
    await advanceFakeTime(4_000);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBe(timerBefore);
    expect(dialog?.querySelector("#modal-round-timer-seconds")?.textContent).toBe(
      String(timerBefore),
    );

    // Close modal -> resumes timer and restores focus to #inp-guess
    dialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();

    expect(root.querySelector("#modal-how-to-play")).toBeNull();
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);
    expect(document.activeElement).toBe(root.querySelector("#inp-guess"));

    await advanceFakeTime(2_100);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBeLessThan(timerBefore);
  });

  it("auto-pauses and resumes Solo round when opening and closing Keyboard Shortcuts modal", async () => {
    await enterSoloInputPhase();
    await advanceFakeTime(1_000);

    const timerBefore = Number(root.querySelector("#timer-seconds")?.textContent);
    root.querySelector<HTMLButtonElement>("#btn-host-shortcuts")?.click();
    await flushMicrotasks();

    const dialog = root.querySelector<HTMLDialogElement>("#host-shortcuts-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector<HTMLElement>("#modal-round-timer-strip")?.dataset.timerState).toBe(
      "paused",
    );

    await advanceFakeTime(3_000);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBe(timerBefore);

    dialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();

    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);
    await advanceFakeTime(2_100);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBeLessThan(timerBefore);
  });

  it("preserves manual Solo pause after opening and closing How to Play", async () => {
    await enterSoloInputPhase();
    await advanceFakeTime(1_500);

    // Manually pause the Solo round first
    root.querySelector<HTMLButtonElement>("#btn-toggle-pause")?.click();
    await flushMicrotasks();
    const pausedSec = Number(root.querySelector("#timer-seconds")?.textContent);
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);

    // Open and close How to Play
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    expect(dialog?.querySelector<HTMLElement>("#modal-round-timer-strip")?.dataset.timerState).toBe(
      "paused",
    );

    dialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();

    // Must remain paused because the user initiated the pause manually
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);
    await advanceFakeTime(3_000);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBe(pausedSec);
  });

  it("preserves Solo modal pause ownership across UI locale switches until the modal is closed", async () => {
    await enterSoloInputPhase();
    await advanceFakeTime(1_500);
    const frozenSec = Number(root.querySelector("#timer-seconds")?.textContent);

    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);

    // Switch locale from English to Hebrew while modal is open
    await setLocale("he");
    await flushMicrotasks();

    const reopenedDialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    expect(reopenedDialog).not.toBeNull();
    expect(
      reopenedDialog?.querySelector<HTMLElement>("#modal-round-timer-strip")?.dataset.timerState,
    ).toBe("paused");
    expect(reopenedDialog?.querySelector("#modal-round-timer-label")?.textContent).toBe(
      "הסיבוב מושהה",
    );

    // Timer must stay frozen after locale switch
    await advanceFakeTime(3_000);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBe(frozenSec);
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);

    // Closing the reopened modal finally resumes the Solo timer
    reopenedDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);

    await advanceFakeTime(2_100);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBeLessThan(frozenSec);
  });

  it("never pauses Daily Challenge and shows a live countdown warning strip that turns urgent at <=5s", async () => {
    await enterDailyInputPhase();
    await advanceFakeTime(1_000);

    const timerAtOpen = Number(root.querySelector("#timer-seconds")?.textContent);
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();

    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    const strip = dialog?.querySelector<HTMLElement>("#modal-round-timer-strip");
    expect(strip?.dataset.timerState).toBe("running");
    expect(dialog?.querySelector("#modal-round-timer-label")?.textContent).toBe(
      "Timer still running",
    );
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);

    // Advance 3s -> clock keeps draining behind modal AND modal countdown updates live
    await advanceFakeTime(3_000);
    const timerAfter3s = Number(root.querySelector("#timer-seconds")?.textContent);
    expect(timerAfter3s).toBeLessThan(timerAtOpen);
    expect(Number(dialog?.querySelector("#modal-round-timer-seconds")?.textContent)).toBe(
      timerAfter3s,
    );

    // Advance into the final 5 seconds -> urgent state
    await advanceFakeTime(22_000);
    expect(strip?.dataset.timerState).toBe("urgent");

    dialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();
  });

  it("never auto-pauses a Multiplayer round and shows a live countdown warning strip", async () => {
    unmount = mountNamesisApp(root);
    await flushMicrotasks();

    // Create a non-Solo host room, add 2 bots so the round can start, and start the round
    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks();
    await advanceFakeTime(3_500);

    expect(root.querySelector("#timer-seconds")).not.toBeNull();
    const timerAtOpen = Number(root.querySelector("#timer-seconds")?.textContent);

    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();

    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    const strip = dialog?.querySelector<HTMLElement>("#modal-round-timer-strip");
    expect(strip?.dataset.timerState).toBe("running");
    expect(dialog?.querySelector("#modal-round-timer-label")?.textContent).toBe(
      "Timer still running",
    );
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(true);

    // Timer continues running behind modal and updates the modal badge live
    await advanceFakeTime(3_000);
    const timerAfter3s = Number(root.querySelector("#timer-seconds")?.textContent);
    expect(timerAfter3s).toBeLessThan(timerAtOpen);
    expect(Number(dialog?.querySelector("#modal-round-timer-seconds")?.textContent)).toBe(
      timerAfter3s,
    );

    dialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();
    expect(root.querySelector("#modal-how-to-play")).toBeNull();
  });

  it("does not render any timer strip on Home or Lobby", async () => {
    unmount = mountNamesisApp(root);
    await flushMicrotasks();

    // Home screen
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();
    const homeDialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    expect(homeDialog).not.toBeNull();
    expect(homeDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
    homeDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    await flushMicrotasks();

    // Solo Lobby screen
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();
    const lobbyDialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
    expect(lobbyDialog).not.toBeNull();
    expect(lobbyDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
  });

  it("cleans up cleanly if the app is disposed while a Solo modal is open", async () => {
    await enterSoloInputPhase();
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks();
    expect(root.querySelector("#modal-how-to-play")).not.toBeNull();

    // Disposing while modal is open must not throw or leave dangling timers
    expect(() => {
      unmount?.();
      unmount = null;
    }).not.toThrow();
    await advanceFakeTime(2_000);
  });

  it("omits the timer subbar and starts zero polling intervals across How to Play, Privacy Notice, and Keyboard Shortcuts during Untimed Solo rounds", async () => {
    await privacyNoticeModalLoader.load();
    await enterUntimedSoloInputPhase();

    const setIntervalSpy = vi.spyOn(window, "setInterval");
    try {
      // 1. How to Play modal
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      await flushMicrotasks();

      const htpDialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play");
      expect(htpDialog).not.toBeNull();
      expect(htpDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden ?? true).toBe(true);
      expect(getActiveAnnouncerElement()?.textContent ?? "").not.toContain("Round paused");
      expect(root.querySelector('#timer-pill[data-untimed="true"]')).not.toBeNull();

      // 2. Switch from How to Play -> Privacy Notice modal
      htpDialog?.querySelector<HTMLButtonElement>("#btn-htp-privacy")?.click();
      await flushMicrotasks();

      const privacyDialog = root.querySelector<HTMLDialogElement>("#modal-privacy-notice");
      expect(privacyDialog).not.toBeNull();
      expect(privacyDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden ?? true).toBe(true);

      // 3. Switch locale while modal is open -> preserves clean untimed state
      await setLocale("he");
      await flushMicrotasks();

      const reopenedPrivacyDialog = root.querySelector<HTMLDialogElement>("#modal-privacy-notice");
      expect(reopenedPrivacyDialog).not.toBeNull();
      expect(reopenedPrivacyDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden ?? true).toBe(true);

      reopenedPrivacyDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      await flushMicrotasks();
      expect(root.querySelector("#modal-privacy-notice")).toBeNull();
      expect(root.querySelector('#timer-pill[data-untimed="true"]')).not.toBeNull();

      // 4. Keyboard Shortcuts modal
      await setLocale("en");
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-host-shortcuts")?.click();
      await flushMicrotasks();

      const shortcutsDialog = root.querySelector<HTMLDialogElement>("#host-shortcuts-dialog");
      expect(shortcutsDialog).not.toBeNull();
      expect(shortcutsDialog?.querySelector("#modal-round-timer-strip")).toBeNull();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden ?? true).toBe(true);

      shortcutsDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      await flushMicrotasks();
      expect(root.querySelector("#host-shortcuts-dialog")).toBeNull();
      expect(root.querySelector('#timer-pill[data-untimed="true"]')).not.toBeNull();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("returns null from getActiveRoundTimerState for Untimed Solo and returns timer state for timed Solo, Daily Challenge, and Multiplayer rounds", async () => {
    const loadedModule = sessionControllerLoader.get();
    expect(loadedModule).not.toBeNull();
    if (!loadedModule) return;

    const captured: { controller: SessionController | null } = { controller: null };
    const originalCreate = loadedModule.createSessionController;
    const loaderSpy = vi.spyOn(sessionControllerLoader, "get").mockImplementation(() => ({
      ...loadedModule,
      createSessionController: (shell) => {
        const controller = originalCreate(shell);
        captured.controller = controller;
        return controller;
      },
    }));

    const resetMountedApp = (): void => {
      unmount?.();
      unmount = null;
      captured.controller = null;
      window.localStorage.clear();
      window.history.replaceState({}, "", "/");
    };

    try {
      // Untimed Solo -> null timer state and no-op pause
      await enterUntimedSoloInputPhase();
      expect(captured.controller).not.toBeNull();
      expect(captured.controller?.getActiveRoundTimerState()).toBeNull();
      expect(captured.controller?.pauseSoloRoundForModal()).toBe(false);
      resetMountedApp();

      // Timed Solo -> active Solo timer state
      await enterSoloInputPhase();
      const timedSoloState = captured.controller?.getActiveRoundTimerState();
      expect(timedSoloState).toMatchObject({
        phase: "input",
        isPaused: false,
        isFinalizing: false,
        isSoloSession: true,
        isDailyChallenge: false,
        role: "host",
      });
      expect(timedSoloState?.totalDurationMs).toBeGreaterThan(0);
      resetMountedApp();

      // Daily Challenge -> active Daily timer state
      await enterDailyInputPhase();
      const dailyState = captured.controller?.getActiveRoundTimerState();
      expect(dailyState).toMatchObject({
        phase: "input",
        isPaused: false,
        isFinalizing: false,
        isDailyChallenge: true,
        role: "host",
      });
      expect(dailyState?.totalDurationMs).toBeGreaterThan(0);
      resetMountedApp();

      // Multiplayer -> active Multiplayer timer state
      unmount = mountNamesisApp(root);
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-add-bot")?.click();
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-add-bot")?.click();
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
      await flushMicrotasks();
      await advanceFakeTime(3_500);

      const mpState = captured.controller?.getActiveRoundTimerState();
      expect(mpState).toMatchObject({
        phase: "input",
        isPaused: false,
        isFinalizing: false,
        isSoloSession: false,
        isDailyChallenge: false,
        role: "host",
      });
      expect(mpState?.totalDurationMs).toBeGreaterThan(0);
    } finally {
      loaderSpy.mockRestore();
    }
  });
});
