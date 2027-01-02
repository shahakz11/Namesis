import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNameDatabase } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import {
  clearPlayerSession,
  loadPlayerSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { createCountryPicker } from "./components/countryPicker";
import { setFieldError, transferFocusIfContained } from "./dom";
import { replaceChildrenPreservingFocus } from "./domFocus";
import { createHostReconnectingOverlay, openExitConfirmModal, openHowToPlayModal } from "./modals";
import { createAccessibleDialog } from "./modals/dialog";
import { openNameExplorerModal } from "./modals/nameExplorerModal";
import { openStatsBackupModal } from "./modals/statsBackupModal";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("Focus Stability, Dialog Focus Traps & Keyboard Shortcuts", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("preserves #inp-guess element identity, value, and focus across timer ticks and peer sync updates (zero focus loss)", () => {
    const room = createRoomState("K7P2M", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל (בוט)", isBot: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputEl).not.toBeNull();
    inputEl!.focus();
    inputEl!.value = "עתל";
    inputEl!.dispatchEvent(new Event("input", { bubbles: true }));

    // Simulate timer ticking and another player submitting via SYNC_ROOM
    inputView.updateTimer(24500, 30000);
    room.submittedPlayerIds = ["p2"];
    inputView.patchRoom(room);
    inputView.updateTimer(4200, 30000);

    const inputAfter = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputAfter).toBe(inputEl);
    expect(document.activeElement).toBe(inputEl);
    expect(inputAfter?.value).toBe("עתל");
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("5");
    expect(root.querySelector("#submitted-counter")?.textContent).toContain("1 מתוך 2");
  });

  it("opens accessible How-to-Play and Exit modals with ARIA roles, Escape close, and focus restore", () => {
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "פתח";
    root.appendChild(triggerBtn);
    triggerBtn.focus();

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("modal-how-to-play-title");

    // Escape closes modal and restores focus to trigger
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    modal.close();

    // Exit confirm modal
    const onConfirm = vi.fn();
    openExitConfirmModal(root, { isHost: true, onConfirm });
    const exitDialog = root.querySelector('[role="alertdialog"]');
    expect(exitDialog?.tagName).toBe("DIALOG");
    expect(exitDialog?.getAttribute("aria-modal")).toBe("true");
    expect(exitDialog?.getAttribute("aria-labelledby")).toBe("modal-exit-confirm-title");
    expect(exitDialog?.getAttribute("aria-describedby")).toBe("modal-exit-confirm-desc");
    const exitDesc = exitDialog?.querySelector<HTMLParagraphElement>("#modal-exit-confirm-desc");
    expect(exitDesc).not.toBeNull();
    expect(exitDesc?.textContent).toContain("יציאה תסגור את החדר");
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit");
    confirmBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("dismisses native <dialog> on outside backdrop click but stays open on inside card click", () => {
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "פתח";
    root.appendChild(triggerBtn);
    triggerBtn.focus();

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play");
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("open")).toBe(true);

    vi.spyOn(dialog!, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 500,
      top: 100,
      bottom: 400,
      width: 400,
      height: 300,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    });

    // Click inside dialog bounds -> remains open
    dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 250, clientY: 200 }));
    expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();

    // Click outside dialog bounds (on ::backdrop) -> closes & restores focus
    dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 20, clientY: 20 }));
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    modal.close();
  });

  it("wraps Tab and Shift+Tab focus strictly inside open native <dialog>", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = (): void => {
      while (rafQueue.length > 0) {
        rafQueue.shift()?.(16);
      }
    };
    const modal = openHowToPlayModal(root);
    try {
      flushRaf();
      const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
      const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
      expect(buttons.length).toBe(2);
      const [closeBtn, okBtn] = buttons;

      const bodyWrapper = dialog.querySelector<HTMLElement>('[role="region"]');
      expect(bodyWrapper).not.toBeNull();
      expect(bodyWrapper?.hasAttribute("tabindex")).toBe(false);
      expect(bodyWrapper?.getAttribute("aria-labelledby")).toBe("modal-how-to-play-title");

      const focusableSelector =
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

      // Without vertical overflow, bodyWrapper is omitted from the Tab order
      expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
        closeBtn,
        okBtn,
      ]);

      // Initial focus is on closeBtn; Shift+Tab wraps to okBtn
      expect(document.activeElement).toBe(closeBtn);
      const shiftTab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(shiftTab);
      expect(shiftTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(okBtn);

      // Tab from okBtn wraps back to closeBtn
      const forwardTab = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(forwardTab);
      expect(forwardTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      // Tab from closeBtn defers to native Tab order
      const tabFromClose = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(tabFromClose);
      expect(tabFromClose.defaultPrevented).toBe(false);

      // When content overflows vertically, bodyWrapper becomes keyboard-scrollable (tabindex="0")
      let mockClientHeight = 320;
      Object.defineProperties(bodyWrapper!, {
        scrollHeight: { configurable: true, get: () => 600 },
        clientHeight: { configurable: true, get: () => mockClientHeight },
      });
      window.dispatchEvent(new Event("resize"));
      flushRaf();
      expect(bodyWrapper?.getAttribute("tabindex")).toBe("0");
      expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
        closeBtn,
        bodyWrapper,
        okBtn,
      ]);

      bodyWrapper!.focus();
      expect(document.activeElement).toBe(bodyWrapper);

      const tabFromBody = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(tabFromBody);
      expect(tabFromBody.defaultPrevented).toBe(false);

      const shiftTabFromBody = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(shiftTabFromBody);
      expect(shiftTabFromBody.defaultPrevented).toBe(false);

      // When overflow disappears while bodyWrapper holds focus, tabindex is removed and focus stays inside dialog
      mockClientHeight = 600;
      window.dispatchEvent(new Event("resize"));
      flushRaf();
      expect(bodyWrapper?.hasAttribute("tabindex")).toBe(false);
      expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
        closeBtn,
        okBtn,
      ]);
      expect(document.activeElement).toBe(closeBtn);
    } finally {
      rafSpy.mockRestore();
      modal.close();
    }
  });

  it("opens Host Reconnecting alertdialog with aria-describedby, blocks Escape, and restores focus on close", () => {
    const gameBtn = document.createElement("button");
    gameBtn.textContent = "שליחה";
    root.appendChild(gameBtn);
    gameBtn.focus();

    const onReturnHome = vi.fn();
    const overlay = createHostReconnectingOverlay(root, onReturnHome);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting");

    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("role")).toBe("alertdialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("overlay-reconnecting-title");
    expect(dialog?.getAttribute("aria-describedby")).toBe("overlay-reconnecting-desc");
    expect(root.querySelector("#overlay-reconnecting-desc")).not.toBeNull();

    // Initial focus moves immediately to the return-home button
    const returnHomeBtn = dialog?.querySelector<HTMLButtonElement>("button");
    expect(returnHomeBtn).not.toBeNull();
    expect(document.activeElement).toBe(returnHomeBtn);

    // Escape is prevented and does not dismiss the alertdialog
    const cancelEv = new Event("cancel", { cancelable: true });
    dialog!.dispatchEvent(cancelEv);
    expect(cancelEv.defaultPrevented).toBe(true);
    expect(root.querySelector("dialog#overlay-host-reconnecting")).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("dialog#overlay-host-reconnecting")).not.toBeNull();

    // Return-home button remains keyboard/click operable
    returnHomeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);

    // Closing on reconnect removes dialog and restores focus to prior element
    overlay.close();
    expect(root.querySelector("dialog#overlay-host-reconnecting")).toBeNull();
    expect(document.activeElement).toBe(gameBtn);
  });

  it("suppresses global Alt+M mute shortcut while a modal dialog is open", () => {
    const dispose = mountNamesisApp(root);
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");

    // Open How-to-Play modal and press Alt+M -> mute state must NOT change
    helpBtn.click();
    expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();

    const modalKeyEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(modalKeyEv);
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
    expect(modalKeyEv.defaultPrevented).toBe(false);

    // Close modal via Escape -> Alt+M shortcut works again
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();

    const postCloseEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(postCloseEv);
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
    expect(muteBtn.dataset.muted).toBe("true");
    expect(postCloseEv.defaultPrevented).toBe(true);

    dispose();
  });

  it("requires Alt+M for the global mute shortcut, exposes shortcut metadata, and ignores bare keys or editable fields", () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;

    // Metadata communicates Alt+M shortcut
    expect(muteBtn.getAttribute("aria-keyshortcuts")).toBe("Alt+M");
    expect(muteBtn.getAttribute("title")).toBe("בקרת שמע (Alt+M להשתקה)");
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");

    // Bare single-character presses (m, M, Hebrew צ) on a focused non-editable control must NOT toggle mute
    soloBtn.focus();
    for (const init of [
      { key: "m", code: "KeyM" },
      { key: "M", code: "KeyM", shiftKey: true },
      { key: "צ", code: "KeyM" },
    ]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      soloBtn.dispatchEvent(ev);
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
      expect(ev.defaultPrevented).toBe(false);
    }

    // Extra modifiers alongside Alt (Ctrl, Meta, Shift) and held-key repeats must NOT toggle mute
    for (const init of [
      { key: "m", code: "KeyM", altKey: true, ctrlKey: true },
      { key: "m", code: "KeyM", altKey: true, metaKey: true },
      { key: "M", code: "KeyM", altKey: true, shiftKey: true },
      { key: "m", code: "KeyM", altKey: true, repeat: true },
    ]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      soloBtn.dispatchEvent(ev);
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
      expect(ev.defaultPrevented).toBe(false);
    }

    // Alt+M (including macOS Option+M producing 'µ' with code KeyM) toggles mute and calls preventDefault()
    const macOptionMEv = new KeyboardEvent("keydown", {
      key: "µ",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    soloBtn.dispatchEvent(macOptionMEv);
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
    expect(muteAllBtn.getAttribute("title")).toBe("הפעל צלילים (Alt+M)");
    expect(macOptionMEv.defaultPrevented).toBe(true);

    // Fallback key match (Hebrew צ without code) also toggles mute when Alt is held
    const hebrewAltEv = new KeyboardEvent("keydown", {
      key: "צ",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    soloBtn.dispatchEvent(hebrewAltEv);
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
    expect(muteAllBtn.getAttribute("title")).toBe("השתק צלילים (Alt+M)");
    expect(hebrewAltEv.defaultPrevented).toBe(true);

    // Start a Solo round and verify Alt+M does NOT toggle mute when dispatched inside #inp-guess
    soloBtn.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.focus();

    const insideInputEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    guessInput.dispatchEvent(insideInputEv);
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
    expect(insideInputEv.defaultPrevented).toBe(false);

    dispose();
  });

  it("shows resume active game banner on Home for saved session and clears it on dismiss or intentional exit", () => {
    savePlayerSession({
      roomCode: "REJN1",
      playerId: "p_saved_1",
      nickname: "נועה",
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);

    const banner = root.querySelector<HTMLElement>("#resume-session-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("חזרה למשחק הפעיל");
    expect(banner?.textContent).toContain("יצאת בטעות מחדר REJN1? חזור למשחק כ-נועה");
    expect(root.querySelector<HTMLButtonElement>("#btn-resume-session")?.textContent).toContain(
      "חזור למשחק",
    );

    // Also pre-fills room code & nickname inputs
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("REJN1");
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("נועה");

    // Dismiss button aria-label starts with its visible Hebrew label (WCAG 2.5.3 Label in Name)
    const dismissResumeBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume");
    expect(dismissResumeBtn).not.toBeNull();
    expect(dismissResumeBtn?.textContent?.trim()).toBe("התעלם");
    expect(dismissResumeBtn?.getAttribute("aria-label")).toBe("התעלם מחזרה למשחק");
    expect(
      dismissResumeBtn
        ?.getAttribute("aria-label")
        ?.startsWith(dismissResumeBtn.textContent?.trim() ?? ""),
    ).toBe(true);

    // Dismissing removes banner and clears saved session
    dismissResumeBtn!.click();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(loadPlayerSession()).toBeNull();
    dispose();

    // Intentional exit from a solo lobby does NOT wipe a saved guest player session,
    // while intentional exit as a joined guest player clears the saved session and ?room= URL param
    savePlayerSession({
      roomCode: "EXIT1",
      playerId: "p_saved_2",
      nickname: "דני",
      reconnectToken: "b".repeat(64),
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/");

    const disposeSoloCheck = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(loadPlayerSession()?.roomCode).toBe("EXIT1");
    disposeSoloCheck();

    vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => ({
      get status() {
        return "ready" as const;
      },
      get isLocalTab() {
        return false;
      },
      get reconnectState() {
        return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
      },
      connect: vi.fn((code: string, playerId: string, nickname: string) => {
        const joinedRoom = createRoomState(code);
        joinedRoom.players[playerId] = makePlayer({ id: playerId, nickname });
        callbacks.onJoinAck({
          type: "JOIN_ACK",
          accepted: true,
          playerId,
          assignedNickname: nickname,
          room: joinedRoom,
        });
      }),
      reconnect: vi.fn(() => true),
      submitGuess: vi.fn(async () => true),
      leave: vi.fn(),
      dispose: vi.fn(),
    }));
    window.history.replaceState({}, "", "/?room=EXIT1");

    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).toBeNull();

    clearPlayerSession();
    dispose2();
  });

  it("auto-rejoins on startup when ?room=CODE matches saved player session and guards beforeunload during active rounds", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    const savedToken = "a".repeat(64);
    savePlayerSession({
      roomCode: "AUTO7",
      playerId: "p_auto_7",
      nickname: "איתי",
      reconnectToken: savedToken,
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=AUTO7");

    const dispose = mountNamesisApp(root);

    expect(clientMock).toHaveBeenCalledTimes(1);
    const transportInstance = clientMock.mock.results[0]?.value as {
      connect: ReturnType<typeof vi.fn>;
    };
    expect(transportInstance.connect).toHaveBeenCalledWith(
      "AUTO7",
      "p_auto_7",
      "איתי",
      true,
      savedToken,
    );
    dispose();

    // Verify beforeunload is NOT prevented in lobby, IS prevented in input phase, and cleaned up on dispose
    vi.useFakeTimers();
    clearPlayerSession();
    window.history.replaceState({}, "", "/");
    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    const lobbyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(lobbyUnload);
    expect(lobbyUnload.defaultPrevented).toBe(false);

    // Start game -> countdown (active game!)
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const activeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(activeUnload);
    expect(activeUnload.defaultPrevented).toBe(true);

    // After dispose, listener is removed
    dispose2();
    const afterDisposeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterDisposeUnload);
    expect(afterDisposeUnload.defaultPrevented).toBe(false);
  });
});

describe("ARIA Field Error Association & Focus Management", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("setFieldError toggles aria-invalid and merges/removes aria-describedby tokens safely", () => {
    const input = document.createElement("input");
    input.setAttribute("aria-describedby", "hint-a hint-b");

    // Adding error preserves unrelated tokens and avoids duplicates
    setFieldError(input, "err-banner", true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b err-banner");

    setFieldError(input, "err-banner", true);
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b err-banner");

    // Clearing error removes aria-invalid and only removes err-banner
    setFieldError(input, "err-banner", false);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b");

    // Removing the last token removes aria-describedby completely
    const bareInput = document.createElement("input");
    setFieldError(bareInput, "err-only", true);
    expect(bareInput.getAttribute("aria-invalid")).toBe("true");
    expect(bareInput.getAttribute("aria-describedby")).toBe("err-only");

    setFieldError(bareInput, "err-only", false);
    expect(bareInput.getAttribute("aria-invalid")).toBeNull();
    expect(bareInput.getAttribute("aria-describedby")).toBeNull();

    // Null/undefined inputs safely no-op
    expect(() => setFieldError(null, "err-only", true)).not.toThrow();
    expect(() => setFieldError(undefined, "err-only", false)).not.toThrow();
  });

  it("links #home-error-banner to #inp-room and #inp-nick on validation errors, manages focus, and clears on edit or valid join", () => {
    const dispose = mountNamesisApp(root);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const form = joinBtn.closest("form")!;

    // 1. Invalid room code -> marks #inp-room, leaves #inp-nick clean, focuses #inp-room
    joinBtn.focus();
    roomInput.value = "A1";
    nickInput.value = "יעל";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(banner.hidden).toBe(false);
    expect(roomInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(roomInput);

    // Editing #inp-room clears error banner and ARIA attributes
    roomInput.value = "K7P2M";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(banner.textContent).toBe("");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();

    // 2. Invalid nickname -> marks #inp-nick, leaves #inp-room clean, focuses #inp-nick
    joinBtn.focus();
    nickInput.value = "א";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(banner.hidden).toBe(false);
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(nickInput);

    // Editing #inp-nick clears error banner and ARIA attributes
    nickInput.value = "יעל";
    nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    // 3. Valid submit starts joining and keeps both inputs clean
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    dispose();
  });

  it("keeps #inp-room and #inp-nick clean on generic form/network errors and never focuses hidden #inp-room in deep-link mode", () => {
    const homeView = createHomeScreen(
      {
        initialRoomCode: "K7P2M",
        initialNickname: "",
        isDeepLinked: true,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(homeView.element);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;

    // Deep-linked room wrapper is hidden; room error must NOT move focus to hidden #inp-room
    joinBtn.focus();
    homeView.updateJoinStatus(false, "קוד חדר לא תקין", "room");
    expect(banner.hidden).toBe(false);
    expect(document.activeElement).not.toBe(roomInput);

    // Nickname error marks and focuses visible #inp-nick and leaves #inp-room clean
    homeView.updateJoinStatus(false, "הכינוי חייב להיות באורך 2 עד 18 תווים", "nick");
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(nickInput);

    // Generic form error (timeout / host rejection) announces via banner with inline recovery actions without marking inputs invalid
    homeView.updateJoinStatus(false, "ההצטרפות לחדר נדחתה", "form");
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector<HTMLElement>("#home-error-text")?.textContent).toBe(
      "ההצטרפות לחדר נדחתה",
    );
    expect(banner.querySelector<HTMLElement>("#home-error-recovery-actions")).not.toBeNull();
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();
  });

  it("links #live-constraint-feedback and #submit-error-msg to #inp-guess, preserves unrelated tokens, returns focus, and clears error on edit or valid submit", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("ARIA1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const errorMsg = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = submitBtn.closest("form")!;

    // #inp-guess starts wired to #live-constraint-feedback
    expect(guessInput.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Attach an unrelated describedby token alongside live-constraint-feedback to verify preservation
    guessInput.setAttribute("aria-describedby", "live-constraint-feedback custom-helper");

    // Submit invalid empty guess while focus is on submit button
    submitBtn.focus();
    guessInput.value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(errorMsg.hidden).toBe(false);
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback custom-helper submit-error-msg",
    );
    expect(document.activeElement).toBe(guessInput);

    // Editing #inp-guess clears error and removes only submit-error-msg while preserving live-constraint-feedback and custom-helper
    guessInput.value = "עת";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(errorMsg.hidden).toBe(true);
    expect(errorMsg.textContent).toBe("");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback custom-helper",
    );
    expect(root.querySelector("#live-validation-pill")).toBeNull();

    // Reset to default live-constraint-feedback token and verify merge + cleanup on valid submit
    guessInput.setAttribute("aria-describedby", "live-constraint-feedback");
    guessInput.value = "David123";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback submit-error-msg",
    );

    // Valid submit without intermediate input event clears aria-invalid and submit-error-msg while keeping live-constraint-feedback
    guessInput.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("עתליה");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBe("live-constraint-feedback");
  });
});

describe("Accessibility: Dynamic Focus Restoration & No Early-Finish Timeout", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shared focus helpers transfer focus only when contained and preserve list button index across replaceChildren", () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.textContent = "Outside";
    const container = document.createElement("div");
    const insideBtn = document.createElement("button");
    insideBtn.textContent = "Inside";
    const disabledFallback = document.createElement("button");
    disabledFallback.disabled = true;
    const validFallback = document.createElement("button");
    validFallback.textContent = "Fallback";

    container.appendChild(insideBtn);
    root.append(outsideBtn, container, disabledFallback, validFallback);

    // Does NOT steal focus when focused outside container
    outsideBtn.focus();
    expect(transferFocusIfContained(container, disabledFallback, validFallback)).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);

    // Transfers focus to first focusable fallback when focused inside container
    insideBtn.focus();
    expect(transferFocusIfContained(container, disabledFallback, validFallback)).toBe(
      validFallback,
    );
    expect(document.activeElement).toBe(validFallback);

    // replaceChildrenPreservingFocus preserves index and skips focus move when outside
    const list = document.createElement("ul");
    const makeListNodes = (ids: string[]) =>
      ids.map((id) => {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.itemBtn = "true";
        btn.dataset.id = id;
        li.appendChild(btn);
        return li;
      });
    list.replaceChildren(...makeListNodes(["a", "b", "c"]));
    root.appendChild(list);

    // Focused outside -> remote rebuild must not steal focus
    outsideBtn.focus();
    replaceChildrenPreservingFocus(list, makeListNodes(["a", "c"]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [validFallback],
    });
    expect(document.activeElement).toBe(outsideBtn);

    // Focused on index 1 ("c") -> remove "c", focus moves to previous surviving item ("a")
    list.querySelectorAll<HTMLButtonElement>('button[data-item-btn="true"]')[1]!.focus();
    replaceChildrenPreservingFocus(list, makeListNodes(["a"]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [validFallback],
    });
    expect((document.activeElement as HTMLElement)?.dataset.id).toBe("a");

    // Remove last item -> focus moves to fallback
    replaceChildrenPreservingFocus(list, makeListNodes([]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [disabledFallback, validFallback],
    });
    expect(document.activeElement).toBe(validFallback);
  });

  it("early-finish confirmation moves focus on open/cancel/Escape, never auto-dismisses, and restores focus on remote completion only when focused inside", () => {
    vi.useFakeTimers();
    const room = createRoomState("FOCE1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 24000;
    room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });
    room.players["h2"] = makePlayer({ id: "h2", nickname: "דניאל" });
    room.submittedPlayerIds = ["host"];

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);
    inputView.updateTimer(24000, 30000);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-finish-round-early")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;

    // Activating #btn-finish-round-early moves focus into #early-finish-confirm-bar (#btn-cancel-finish-round-early)
    earlyBtn.focus();
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);

    // Waiting > 5 seconds does NOT auto-dismiss
    vi.advanceTimersByTime(15000);
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);

    // Activating Cancel returns focus to #btn-finish-round-early
    cancelBtn.click();
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(earlyBtn);

    // Re-open and press Escape -> returns focus to #btn-finish-round-early
    earlyBtn.click();
    expect(document.activeElement).toBe(cancelBtn);
    cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(earlyBtn);

    // Re-open, move focus OUTSIDE confirm bar, then remote players finish -> must NOT steal focus
    earlyBtn.click();
    pauseBtn.focus();
    room.submittedPlayerIds = ["host", "h1", "h2"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(pauseBtn);

    // Re-open with pending humans, keep focus inside bar, then phase=finalizing -> moves focus to progress heading (not body)
    room.submittedPlayerIds = ["host"];
    inputView.patchRoom(room);
    earlyBtn.focus();
    earlyBtn.click();
    expect(document.activeElement).toBe(cancelBtn);
    room.phase = "finalizing";
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect((document.activeElement as HTMLElement)?.tagName).toBe("H2");

    inputView.dispose();
  });

  it("renderLockedSubmissionCard moves focus to #btn-edit-guess when enabled, to h2[tabindex=-1] when disabled, and never steals focus on remote sync", () => {
    // 1. Enabled edit button case
    const room = createRoomState("FOCS1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

    const view1 = createInputScreen(room, "host", "p1", {
      onSubmitGuess: () => true,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(view1.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    guessInput.value = "עתליה";
    guessInput.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtn).not.toBeNull();
    expect(editBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(editBtn);
    view1.dispose();

    // 2. Disabled edit button case (e.g. async delivery resolves after timer reaches 0)
    root.replaceChildren();
    let resolveSubmit!: (ok: boolean) => void;
    const room2 = createRoomState("FOCS2", { hostPlays: true, roundDurationSec: 30 });
    room2.phase = "input";
    room2.roundRemainingMs = 20000;
    room2.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    room2.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

    const view2 = createInputScreen(room2, "host", "p1", {
      onSubmitGuess: () =>
        new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        }),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(view2.element);

    const guessInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput2.focus();
    guessInput2.value = "עתליה";
    guessInput2.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    // Simulate timer hitting 0 before async ack arrives
    view2.updateTimer(0, 30000);
    resolveSubmit(true);

    return Promise.resolve().then(() => {
      const editBtn2 = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
      const lockedHeading = root.querySelector<HTMLHeadingElement>("#guess-card-slot h2")!;
      expect(editBtn2.disabled).toBe(true);
      expect(lockedHeading.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(lockedHeading);
      view2.dispose();

      // 3. Remote SYNC_ROOM locking guessCardSlot when user is focused outside does NOT steal focus
      root.replaceChildren();
      const room3 = createRoomState("FOCS3", { hostPlays: true, roundDurationSec: 30 });
      room3.phase = "input";
      room3.roundRemainingMs = 20000;
      room3.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
      room3.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

      const view3 = createInputScreen(room3, "host", "p1", {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.appendChild(view3.element);

      const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
      pauseBtn.focus();
      room3.submittedPlayerIds = ["p1"];
      view3.patchRoom(room3);
      expect(root.querySelector("#btn-edit-guess")).not.toBeNull();
      expect(document.activeElement).toBe(pauseBtn);
      view3.dispose();
    });
  });

  it("dismissing home resume banners transfers focus to remaining banner or primary start button instead of document.body", () => {
    const homeView = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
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

    const dismissHostBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume-host")!;
    const resumeSessionBtn = root.querySelector<HTMLButtonElement>("#btn-resume-session")!;
    const dismissSessionBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume")!;
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;

    // Dismissing host banner while focused moves focus to the remaining player resume banner action
    dismissHostBtn.focus();
    dismissHostBtn.click();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    expect(document.activeElement).toBe(resumeSessionBtn);

    // Dismissing the remaining banner moves focus to the primary start button in the cards grid
    dismissSessionBtn.focus();
    dismissSessionBtn.click();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(document.activeElement).toBe(soloBtn);

    // Dismissing when focus is outside the banner must NOT steal focus
    root.replaceChildren();
    const homeView2 = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeSession: {
          roomCode: "PLAY2",
          nickname: "דני",
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(homeView2.element);
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    nickInput.focus();
    root.querySelector<HTMLButtonElement>("#btn-dismiss-resume")!.click();
    expect(document.activeElement).toBe(nickInput);
  });

  it("kicking bots/players in solo lobby, party lobby, and mid-round chips preserves focus by index or falls back without stealing focus on remote updates", () => {
    // 1. Solo lobby bot removal
    const soloRoom = createRoomState("SOLF1", { hostPlays: true, roundDurationSec: 30 });
    soloRoom.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    soloRoom.players["b1"] = makePlayer({ id: "b1", nickname: "בוט 1", isBot: true });
    soloRoom.players["b2"] = makePlayer({ id: "b2", nickname: "בוט 2", isBot: true });
    soloRoom.players["b3"] = makePlayer({ id: "b3", nickname: "בוט 3", isBot: true });

    const soloView = createLobbyScreen(
      soloRoom,
      "host",
      "host",
      "offline",
      "https://namesis.app/",
      "אתה",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: (id) => {
          delete soloRoom.players[id];
          soloView.patch(soloRoom, "offline");
        },
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(soloView.element);

    // Focus 2nd bot remove button (index 1) and remove -> focus moves to surviving index 1 (bot 3)
    const soloBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns1.length).toBe(3);
    soloBtns1[1]!.focus();
    soloBtns1[1]!.click();
    const soloBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns2.length).toBe(2);
    expect(document.activeElement).toBe(soloBtns2[1]);

    // Remove last bot (index 1) -> focus moves to previous surviving button (index 0)
    soloBtns2[1]!.click();
    const soloBtns3 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns3.length).toBe(1);
    expect(document.activeElement).toBe(soloBtns3[0]);

    // Remove final remaining bot -> focus moves to #btn-add-bot
    soloBtns3[0]!.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-add-bot"));
    soloView.dispose();

    // 2. Party lobby player kick + remote update non-stealing
    root.replaceChildren();
    const partyRoom = createRoomState("PRTF1", { hostPlays: true, roundDurationSec: 30 });
    partyRoom.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    partyRoom.players["p1"] = makePlayer({ id: "p1", nickname: "נועה" });
    partyRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דניאל" });

    const partyView = createLobbyScreen(
      partyRoom,
      "host",
      "host",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: (id) => {
          delete partyRoom.players[id];
          partyView.patch(partyRoom, "ready");
        },
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.appendChild(partyView.element);

    // Remote player joins while host is focused on #inp-host-nick -> must NOT steal focus
    const hostNick = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostNick.focus();
    partyRoom.players["p3"] = makePlayer({ id: "p3", nickname: "יעל" });
    partyView.patch(partyRoom, "ready");
    expect(document.activeElement).toBe(hostNick);

    // Kick all 3 guests in sequence via keyboard focus (two-tap confirm per connected human)
    const pBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(pBtns1.length).toBe(3);
    pBtns1[0]!.focus();
    pBtns1[0]!.click();
    const confirmP1 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p1"]',
    )!;
    expect(document.activeElement).toBe(confirmP1);
    confirmP1.click();
    const pBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(document.activeElement).toBe(pBtns2[0]);

    pBtns2[1]!.focus();
    pBtns2[1]!.click();
    const confirmP3 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p3"]',
    )!;
    expect(document.activeElement).toBe(confirmP3);
    confirmP3.click();
    const pBtns3 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(document.activeElement).toBe(pBtns3[0]);

    pBtns3[0]!.click();
    const confirmP2 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p2"]',
    )!;
    confirmP2.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-add-bot"));
    partyView.dispose();

    // 3. Mid-round disconnected player kick + remote update non-stealing
    root.replaceChildren();
    const midRoom = createRoomState("MIDF1", { hostPlays: true, roundDurationSec: 30 });
    midRoom.phase = "input";
    midRoom.roundRemainingMs = 25000;
    midRoom.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    midRoom.players["d1"] = makePlayer({ id: "d1", nickname: "מנותק 1", connected: false });
    midRoom.players["d2"] = makePlayer({ id: "d2", nickname: "מנותק 2", connected: false });

    const midView = createInputScreen(midRoom, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: (id) => {
        delete midRoom.players[id];
        midView.patchRoom(midRoom);
      },
    });
    root.appendChild(midView.element);

    // Remote submission update while focused on #inp-guess -> must NOT steal focus
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    midRoom.submittedPlayerIds = ["d1"];
    midView.patchRoom(midRoom);
    expect(document.activeElement).toBe(guessInput);

    // Kick first disconnected player -> focus moves to surviving kick button
    const chipKickBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#submission-status-chips button[data-kick-btn="true"]',
    );
    expect(chipKickBtns1.length).toBe(2);
    chipKickBtns1[0]!.focus();
    chipKickBtns1[0]!.click();
    const chipKickBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#submission-status-chips button[data-kick-btn="true"]',
    );
    expect(chipKickBtns2.length).toBe(1);
    expect(document.activeElement).toBe(chipKickBtns2[0]);

    // Kick last disconnected player -> focus moves to host control bar (#btn-toggle-pause)
    chipKickBtns2[0]!.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-toggle-pause"));
    midView.dispose();
  });

  it("hardens createAccessibleDialog initialFocus fallback and keeps Stats Backup focus inside modal", () => {
    const mkBtn = (props: Partial<HTMLButtonElement>) =>
      Object.assign(document.createElement("button"), { type: "button", ...props });
    const disabledTarget = mkBtn({ disabled: true });
    const enabledBtn = mkBtn({ textContent: "Enabled" });
    const body1 = document.createElement("div");
    body1.append(disabledTarget, enabledBtn);
    const dlg1 = createAccessibleDialog(root, {
      id: "dlg-fallback-1",
      titleId: "dlg-fallback-1-title",
      titleText: "Test",
      titleIcon: document.createElement("span"),
      body: body1,
      dismissible: false,
      initialFocus: disabledTarget,
    });
    expect(document.activeElement).toBe(enabledBtn);
    dlg1.close();

    const hiddenTarget = mkBtn({ hidden: true });
    const body2 = document.createElement("div");
    body2.append(hiddenTarget);
    const dlg2 = createAccessibleDialog(root, {
      id: "dlg-fallback-2",
      titleId: "dlg-fallback-2-title",
      titleText: "Test 2",
      titleIcon: document.createElement("span"),
      body: body2,
      dismissible: false,
      initialFocus: hiddenTarget,
    });
    expect(dlg2.element.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(dlg2.element);
    dlg2.close();

    const backup = openStatsBackupModal(root);
    expect(backup.element.querySelector<HTMLButtonElement>("#btn-backup-copy-code")!.disabled).toBe(
      true,
    );
    expect(backup.element.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect((document.activeElement as HTMLButtonElement).disabled).not.toBe(true);
    backup.close();
  });

  it("handles compact countryPicker Tab cleanly on mobile sheet and desktop popover", () => {
    const origWidth = window.innerWidth;
    const outsideBtn = Object.assign(document.createElement("button"), { type: "button" });
    root.appendChild(outsideBtn);
    const picker = createCountryPicker({
      id: "focus-country-picker",
      ariaLabel: "Country",
      countries: [
        { code: "IL", flag: "🇮🇱", shortLabel: "Israel" },
        { code: "US", flag: "🇺🇸", shortLabel: "USA" },
        { code: "GB", flag: "🇬🇧", shortLabel: "UK" },
      ],
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-focus-country",
      onChange: vi.fn(),
    });
    root.appendChild(picker.element);

    const trigger = picker.element.querySelector<HTMLButtonElement>("#btn-focus-country-trigger")!;
    const popup = picker.element.querySelector<HTMLElement>("[data-country-picker-popup]")!;
    const closeBtn = picker.element.querySelector<HTMLButtonElement>(
      "[data-country-picker-close]",
    )!;
    const options = Array.from(
      picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    );
    const tab = (shiftKey = false) =>
      new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
      picker.open();
      expect(document.activeElement).toBe(options[0]);
      popup.dispatchEvent(tab());
      expect(picker.isOpen()).toBe(true);
      expect(document.activeElement).toBe(closeBtn);
      popup.dispatchEvent(tab(true));
      expect(picker.isOpen()).toBe(true);
      expect(document.activeElement).toBe(options[0]);
      picker.close({ restoreFocus: true });

      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
      picker.open();
      popup.dispatchEvent(tab());
      expect(picker.isOpen()).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(document.activeElement).not.toBe(document.body);

      picker.open();
      picker.element.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true, relatedTarget: outsideBtn }),
      );
      expect(picker.isOpen()).toBe(false);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
      picker.dispose();
    }
  });

  it("preserves focus in Name Explorer modal on suggestion pill activation and dataset retry", async () => {
    const mockDb = createNameDatabase({ נועם: 1200, נעה: 900, דנה: 600 }, { country: "IL" });
    let attempts = 0;
    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async () => (++attempts === 1 ? Promise.reject(new Error("net")) : mockDb),
      insightsLoader: async () => null,
    });
    const flush = () => new Promise<void>((r) => setTimeout(r, 0));
    try {
      await flush();
      const searchInput = handle.element.querySelector<HTMLInputElement>(
        "#inp-name-explorer-search",
      )!;
      const retryBtn = handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-retry")!;
      retryBtn.focus();
      retryBtn.click();
      expect(document.activeElement).toBe(searchInput);

      await flush();
      const pill = handle.element.querySelector<HTMLButtonElement>("[data-explorer-suggestion]")!;
      pill.focus();
      pill.click();
      expect(document.activeElement).not.toBe(document.body);
      expect(handle.element.contains(document.activeElement)).toBe(true);
      expect((document.activeElement as HTMLElement).hasAttribute("data-explorer-suggestion")).toBe(
        true,
      );
    } finally {
      handle.close();
    }
  });

  it("restores focus to [data-rename-team-id] after saving or canceling team rename in lobby roster", () => {
    const room = createRoomState("TEAMF", { hostPlays: true, teamMode: true });
    room.teams = {
      "team-a": { id: "team-a", name: "כחולים", color: "cobalt" },
      "team-b": { id: "team-b", name: "אדומים", color: "crimson" },
    };
    room.players["host"] = makePlayer({
      id: "host",
      nickname: "מארח",
      isHost: true,
      teamId: "team-a",
    });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "דנה", teamId: "team-b" });
    const noop = vi.fn();
    const onRenameTeam = vi.fn((teamId: string, name: string) => {
      const target = room.teams?.[teamId];
      if (target) target.name = name;
    });
    const lobby = createLobbyScreen(room, "host", "host", "ready", "https://example.com", "", {
      onUpdateSettings: noop,
      onToggleHostPlays: noop,
      onHostNicknameChange: noop,
      onAddBot: noop,
      onKickPlayer: noop,
      onStartGame: noop,
      onNotify: noop,
      onRenameTeam,
    });
    root.appendChild(lobby.element);
    const getTeamRenameBtn = () =>
      root.querySelector<HTMLButtonElement>('[data-rename-team-id="team-a"]')!;
    try {
      getTeamRenameBtn().focus();
      getTeamRenameBtn().click();
      const input1 = root.querySelector<HTMLInputElement>("#inp-rename-team-team-a")!;
      input1.value = "נמרים";
      input1.dispatchEvent(new Event("input", { bubbles: true }));
      input1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(onRenameTeam).toHaveBeenCalledWith("team-a", "נמרים");
      expect(document.activeElement).toBe(getTeamRenameBtn());

      getTeamRenameBtn().click();
      root
        .querySelector<HTMLInputElement>("#inp-rename-team-team-a")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.activeElement).toBe(getTeamRenameBtn());
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      lobby.dispose();
    }
  });
});
