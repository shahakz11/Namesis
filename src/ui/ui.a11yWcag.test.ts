import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { formatDocumentTitle, mountNamesisApp } from "./app";
import { createHostReconnectingOverlay, openExitConfirmModal, openRoomInviteModal } from "./modals";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createResultsScreen } from "./screens/results";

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

describe("WCAG 2.2 AA & Hebrew ARIA Remediation", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sets copy-code accessible name starting with visible Hebrew label 'העתק' in Lobby and Room Invite modal (WCAG 2.5.3)", () => {
    const room = createRoomState("WCG25", { hostPlays: true });
    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);

    const lobbyCopyBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "העתק",
    );
    expect(lobbyCopyBtn).toBeDefined();
    expect(lobbyCopyBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(lobbyCopyBtn?.getAttribute("aria-label")?.startsWith("העתק")).toBe(true);
    lobby.dispose();

    const modal = openRoomInviteModal(root, {
      roomCode: "WCG25",
      baseUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });
    const modalCopyBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-code");
    expect(modalCopyBtn).not.toBeNull();
    expect(modalCopyBtn?.textContent?.trim()).toBe("העתק");
    expect(modalCopyBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    modal.close();
  });

  it("traps Tab and Shift+Tab focus, marks background nav/screenMount inert (not #toast-banner), and restores focus across all modals", () => {
    const dispose = mountNamesisApp(root);

    const topNav = root.querySelector<HTMLElement>("nav")!;
    const screenMount = root.querySelector<HTMLElement>("#main-content")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

    // 1. How to Play modal
    helpBtn.focus();
    helpBtn.click();
    const howToDialog = root.querySelector<HTMLElement>("#modal-how-to-play")!;
    expect(howToDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const howToButtons = Array.from(howToDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(howToButtons.length).toBeGreaterThanOrEqual(2);
    expect(document.activeElement).toBe(howToButtons[0]);

    // Shift+Tab from first wraps to last
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(howToButtons[howToButtons.length - 1]);

    // Tab from last wraps to first
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(howToButtons[0]);

    // Escape closes, clears inert, and restores focus to trigger
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(root.querySelector("#modal-how-to-play")).toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(helpBtn);

    // Enter an active multiplayer round to test Room Invite and Exit Confirm modals
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // 2. Room Invite modal
    const inviteTrigger = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
    inviteTrigger.focus();
    inviteTrigger.click();
    const inviteDialog = root.querySelector<HTMLElement>("#modal-room-invite")!;
    expect(inviteDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const inviteButtons = Array.from(inviteDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(document.activeElement).toBe(inviteButtons[0]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(inviteButtons[inviteButtons.length - 1]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(inviteButtons[0]);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(inviteTrigger);

    // 3. Exit Confirm modal
    const exitTrigger = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    exitTrigger.focus();
    exitTrigger.click();
    const exitDialog = root.querySelector<HTMLElement>("#modal-exit-confirm")!;
    expect(exitDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const exitButtons = Array.from(exitDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(document.activeElement).toBe(exitButtons[0]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(exitButtons[exitButtons.length - 1]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(exitButtons[0]);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(exitTrigger);

    dispose();
  });

  it("contains focus, applies background inert, and restores focus on Host Reconnecting alertdialog", () => {
    const dispose = mountNamesisApp(root);

    const topNav = root.querySelector<HTMLElement>("nav")!;
    const screenMount = root.querySelector<HTMLElement>("#main-content")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    const modalRoot = root.querySelector<HTMLElement>("#modal-root")!;
    const triggerBtn = root.querySelector<HTMLButtonElement>("#btn-create-room")!;

    triggerBtn.focus();
    const onReturnHome = vi.fn();
    const overlay = createHostReconnectingOverlay(modalRoot, onReturnHome);

    const alertDialog = root.querySelector<HTMLElement>("#overlay-host-reconnecting")!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.getAttribute("role")).toBe("alertdialog");
    expect(alertDialog.getAttribute("aria-modal")).toBe("true");

    const returnHomeBtn = alertDialog.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(returnHomeBtn);
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    // Tab and Shift+Tab stay trapped on the return-home button
    const tabEv = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(returnHomeBtn);

    const shiftTabEv = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEv);
    expect(shiftTabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(returnHomeBtn);

    // Closing overlay restores inert and focus
    overlay.close();
    expect(root.querySelector("#overlay-host-reconnecting")).toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(triggerBtn);

    dispose();
  });

  it("exposes ARIA progressbar values on round timer and only updates on whole-second changes (WCAG 4.1.2)", () => {
    const room = createRoomState("TMR41", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const progressBar = root.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(progressBar).not.toBeNull();
    expect(progressBar.getAttribute("aria-label")).toBe("זמן שנותר לסיבוב");
    expect(progressBar.getAttribute("aria-live")).toBeNull();
    expect(progressBar.getAttribute("aria-valuemin")).toBe("0");
    expect(progressBar.getAttribute("aria-valuemax")).toBe("30");
    expect(progressBar.getAttribute("aria-valuenow")).toBe("30");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("30 שניות");

    const setAttrSpy = vi.spyOn(progressBar, "setAttribute");

    // Sub-second tick within the same integer second (30 -> 30) must not write ARIA attributes
    inputView.updateTimer(29_500, 30_000);
    expect(setAttrSpy).not.toHaveBeenCalled();

    // Whole-second change (30 -> 29) updates aria-valuenow and aria-valuetext
    inputView.updateTimer(28_900, 30_000);
    expect(progressBar.getAttribute("aria-valuenow")).toBe("29");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("29 שניות");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuenow", "29");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuetext", "29 שניות");
    expect(setAttrSpy).not.toHaveBeenCalledWith("aria-valuemax", expect.anything());

    setAttrSpy.mockClear();
    inputView.updateTimer(28_100, 30_000);
    expect(setAttrSpy).not.toHaveBeenCalled();

    // Total duration change updates aria-valuemax without disturbing aria-valuemin
    inputView.updateTimer(28_100, 45_000);
    expect(progressBar.getAttribute("aria-valuemax")).toBe("45");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuemax", "45");

    // Zero seconds at end of round
    inputView.updateTimer(0, 45_000);
    expect(progressBar.getAttribute("aria-valuenow")).toBe("0");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("0 שניות");
  });

  it("renders native <fieldset>/<legend> radio pill groups for all 9 lobby settings and syncs checked state in-place", () => {
    const onUpdateSettings = vi.fn();
    const room = createRoomState("LBY41", {
      hostPlays: true,
      roundsCount: 5,
      roundDurationSec: 30,
      botDifficulty: "medium",
    });

    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings,
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);

    const fieldsets = Array.from(root.querySelectorAll<HTMLFieldSetElement>("fieldset")).filter(
      (fs) => fs.querySelector('input[type="radio"]') !== null,
    );
    expect(fieldsets.length).toBe(4);

    const expectedLegends = ["מספר סיבובים", "זמן לסיבוב", "מעבר אוטומטי בתוצאות", "רמת בוטים"];
    const expectedNames = [
      "lobby-rounds",
      "lobby-timer",
      "lobby-results-auto-advance",
      "lobby-bot-difficulty",
    ];
    const expectedCounts = [3, 3, 4, 3];
    fieldsets.forEach((fieldset, idx) => {
      const legend = fieldset.querySelector("legend");
      expect(legend?.textContent).toBe(expectedLegends[idx]);
      const radios = Array.from(fieldset.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
      expect(radios.length).toBe(expectedCounts[idx]);
      for (const radio of radios) {
        expect(radio.name).toBe(expectedNames[idx]);
        expect(radio.className).toContain("sr-only");
        expect(radio.className).toContain("peer");
        const wrappingLabel = radio.closest("label");
        expect(wrappingLabel).not.toBeNull();
        expect(wrappingLabel?.textContent?.trim().length).toBeGreaterThan(0);
      }
    });

    const allRadios = fieldsets.flatMap((fs) =>
      Array.from(fs.querySelectorAll<HTMLInputElement>('input[type="radio"]')),
    );
    expect(allRadios.length).toBe(13);
    expect(allRadios.filter((r) => r.checked).length).toBe(4);
    expect(allRadios.filter((r) => !r.checked).length).toBe(9);

    const [roundsFieldset, timerFieldset, autoAdvanceFieldset, diffFieldset] = fieldsets;
    const roundsRadios = Array.from(
      roundsFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const timerRadios = Array.from(
      timerFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const autoAdvanceRadios = Array.from(
      autoAdvanceFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const diffRadios = Array.from(
      diffFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );

    expect(roundsRadios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(timerRadios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(autoAdvanceRadios.map((r) => r.checked)).toEqual([true, false, false, false]);
    expect(diffRadios.map((r) => r.checked)).toEqual([false, true, false]);

    // Selecting a radio option triggers callbacks.onUpdateSettings
    roundsRadios[2]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ roundsCount: 7 });
    timerRadios[0]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ roundDurationSec: 20 });
    diffRadios[2]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ botDifficulty: "hard" });

    // Focus a radio input and verify patch() updates checked state in-place without replacing nodes or losing focus
    roundsRadios[2]!.focus();
    expect(document.activeElement).toBe(roundsRadios[2]);

    room.settings.roundsCount = 7;
    room.settings.roundDurationSec = 45;
    room.settings.botDifficulty = "hard";
    lobby.patch(room, "ready");

    expect(
      Array.from(roundsFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]')),
    ).toEqual(roundsRadios);
    expect(document.activeElement).toBe(roundsRadios[2]);
    expect(roundsRadios.map((r) => r.checked)).toEqual([false, false, true]);
    expect(timerRadios.map((r) => r.checked)).toEqual([false, false, true]);
    expect(diffRadios.map((r) => r.checked)).toEqual([false, false, true]);

    lobby.dispose();
  });

  it("declares Hebrew lang/enterkeyhint on nickname inputs and Alt+M shortcut metadata on #btn-mute", () => {
    const dispose = mountNamesisApp(root);

    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    expect(nickInput?.getAttribute("lang")).toBe("he");
    expect(nickInput?.getAttribute("enterkeyhint")).toBe("go");

    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    expect(muteBtn.getAttribute("aria-keyshortcuts")).toBe("Alt+M");
    expect(muteBtn.getAttribute("title")).toBe("בקרת שמע (Alt+M להשתקה)");
    muteBtn.click();
    expect(muteAllBtn.getAttribute("title")).toBe("השתק צלילים (Alt+M)");
    muteAllBtn.click();
    expect(muteAllBtn.getAttribute("title")).toBe("הפעל צלילים (Alt+M)");

    // Navigate to host lobby to verify #inp-host-nick attributes
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(hostNickInput?.getAttribute("lang")).toBe("he");
    expect(hostNickInput?.getAttribute("enterkeyhint")).toBe("done");

    dispose();
  });

  it("promotes #toast-banner via popover='manual' above open modals without stealing focus and falls back cleanly without Popover API", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    // 1. Popover API path
    const dispose = mountNamesisApp(root);
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.getAttribute("popover")).toBe("manual");
    expect(toastBanner.getAttribute("role")).toBeNull();
    expect(toastBanner.getAttribute("aria-live")).toBeNull();
    expect(toastBanner.getAttribute("aria-atomic")).toBeNull();
    expect(toastBanner.classList.contains("namesis-toast-popover")).toBe(true);

    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    expect(rootAnnouncer).not.toBeNull();
    const getPoliteText = (scope: ParentNode): string =>
      Array.from(scope.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((node) => node.textContent ?? "")
        .join("");

    const callOrder: string[] = [];
    const showPopoverSpy = vi.fn(() => {
      callOrder.push("show");
    });
    const hidePopoverSpy = vi.fn(() => {
      callOrder.push("hide");
    });
    Object.defineProperty(toastBanner, "showPopover", {
      configurable: true,
      value: showPopoverSpy,
    });
    Object.defineProperty(toastBanner, "hidePopover", {
      configurable: true,
      value: hidePopoverSpy,
    });

    // Trigger toast via #btn-audio-mute-all inside audio popover
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    muteBtn.click();
    muteAllBtn.focus();
    muteAllBtn.click();
    expect(showPopoverSpy).toHaveBeenCalledTimes(1);
    expect(hidePopoverSpy).not.toHaveBeenCalled();
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.textContent).toContain("הצלילים הושתקו");
    expect(getPoliteText(rootAnnouncer)).toContain("הצלילים הושתקו");
    expect(rootAnnouncer.closest("[inert], [hidden]")).toBeNull();
    expect(document.activeElement).toBe(muteAllBtn);

    // Create room, enter an active round, and open #modal-room-invite while toast is still open
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const inviteTrigger = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
    inviteTrigger.click();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-room-invite")!;
    expect(dialog).not.toBeNull();
    const dialogAnnouncer = dialog.querySelector<HTMLElement>(
      '[data-namesis-announcer-scope="dialog"]',
    )!;
    expect(dialogAnnouncer).not.toBeNull();

    const modalCopyCodeBtn = dialog.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!;
    modalCopyCodeBtn.focus();
    modalCopyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    // Must re-invoke hidePopover() then showPopover() so toast enters Top Layer above the dialog
    expect(callOrder).toEqual(["show", "hide", "show"]);
    expect(toastBanner.textContent).toContain("קוד החדר הועתק!");
    expect(getPoliteText(dialogAnnouncer)).toContain("קוד החדר הועתק!");
    expect(dialogAnnouncer.closest("[inert], [hidden]")).toBeNull();
    expect(document.activeElement).toBe(modalCopyCodeBtn);

    // Escape still closes the modal dialog cleanly while toast is open
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-room-invite")).toBeNull();

    // Auto-dismiss fades out at 3200ms and closes popover after 200ms transition
    vi.advanceTimersByTime(3200);
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(2);

    dispose();

    // 2. Fallback path when showPopover/hidePopover are unavailable (default jsdom)
    const disposeFallback = mountNamesisApp(root);
    const fallbackToast = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(typeof fallbackToast.showPopover).not.toBe("function");

    root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!.click();
    expect(fallbackToast.classList.contains("opacity-100")).toBe(true);
    expect(fallbackToast.classList.contains("opacity-0")).toBe(false);

    vi.advanceTimersByTime(3200);
    expect(fallbackToast.classList.contains("opacity-0")).toBe(true);
    expect(fallbackToast.classList.contains("opacity-100")).toBe(false);

    disposeFallback();
    vi.useRealTimers();
  });

  it("anchors #toast-banner at the bottom with upward motion, 12px #lobby-start-bar clearance, and modal offset reset", async () => {
    vi.useFakeTimers();

    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const popoverRuleMatch = mainCss.match(/\.namesis-toast-popover\s*\{[\s\S]*?\}/);
    expect(popoverRuleMatch).not.toBeNull();
    const popoverRule = popoverRuleMatch![0];
    expect(popoverRule).toContain("top: auto;");
    expect(popoverRule).toContain(
      "bottom: var(--namesis-toast-bottom-offset, calc(env(safe-area-inset-bottom, 0px) + 1rem));",
    );
    expect(popoverRule).toContain("pointer-events: none;");
    expect(popoverRule).not.toContain("env(safe-area-inset-top");

    const reducedMotionMatch = mainCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.namesis-toast-popover\s*\{[\s\S]*?\}/,
    );
    expect(reducedMotionMatch).not.toBeNull();
    expect(reducedMotionMatch![0]).toContain("transform: none !important;");
    expect(reducedMotionMatch![0]).toContain("transition: none !important;");

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const dispose = mountNamesisApp(root);
    const toastRegion = root.querySelector<HTMLElement>("#toast-region")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;

    // Initial hidden state uses positive translate-y-2 so it slides up from below
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(true);
    expect(toastBanner.classList.contains("-translate-y-2")).toBe(false);

    // On Home screen (no #lobby-start-bar), bottom offset custom property is unset
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    muteAllBtn.click();
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(false);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    // Dismiss restores translate-y-2 (slides back down)
    vi.advanceTimersByTime(3200);
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(true);
    expect(toastBanner.classList.contains("-translate-y-2")).toBe(false);

    // Create a host party room -> #lobby-start-bar is visible
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    const startBar = root.querySelector<HTMLElement>("#lobby-start-bar")!;
    expect(startBar).not.toBeNull();
    vi.spyOn(startBar, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 755.6,
      width: 390,
      height: 88.4,
      top: 755.6,
      right: 390,
      bottom: 844,
      left: 0,
      toJSON: () => ({}),
    });

    // Triggering toast on host lobby clears #lobby-start-bar by at least 12px (ceil(88.4) + 12 = 101px)
    muteAllBtn.click();
    expect(toastBanner.parentElement).toBe(toastRegion);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("101px");

    // Opening how-to-play modal on host lobby and triggering toast mounts inside <dialog> and resets sticky-bar offset
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")!.click();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play")!;
    expect(dialog).not.toBeNull();

    muteAllBtn.click();
    expect(toastBanner.parentElement).toBe(dialog);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    // Closing modal while on host lobby restores clearance above #lobby-start-bar
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-how-to-play")).toBeNull();
    expect(toastBanner.parentElement).toBe(toastRegion);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("101px");

    // Exiting back to Home removes #lobby-start-bar and clears offset on next toast
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#lobby-start-bar")).toBeNull();
    muteAllBtn.click();
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    dispose();
    vi.useRealTimers();
  });

  it("shows temporary 2s inline checkmark + 'הועתק!' confirmation on invite copy and share fallback buttons", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    });

    const onNotify = vi.fn();
    const modal = openRoomInviteModal(root, {
      roomCode: "TOP99",
      baseUrl: "https://namesis.app/",
      onNotify,
    });

    const copyCodeBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!;
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")!;
    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-modal-share-invite")!;

    // 1. Copy room code button
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    copyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyCodeBtn.textContent?.trim()).toBe("הועתק!");
    expect(copyCodeBtn.dataset.copied).toBe("true");
    expect(copyCodeBtn.querySelector("svg")).not.toBeNull();
    expect(onNotify).toHaveBeenCalledWith("קוד החדר הועתק!");

    // 2. Copy invite link button
    expect(copyLinkBtn.textContent?.trim()).toBe("העתק קישור להזמנה");
    copyLinkBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyLinkBtn.textContent?.trim()).toBe("הועתק!");
    expect(copyLinkBtn.dataset.copied).toBe("true");

    // 3. Share button clipboard fallback (honest Copy Invite label on non-Web-Share browsers)
    expect(shareBtn.textContent?.trim()).toBe("העתק הזמנה");
    shareBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(shareBtn.textContent?.trim()).toBe("הועתק!");
    expect(shareBtn.dataset.copied).toBe("true");
    expect(writeTextMock).toHaveBeenLastCalledWith(expect.stringContaining("TOP99"));

    // After 2 seconds, all buttons restore their original labels and aria-label
    vi.advanceTimersByTime(2000);
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    expect(copyCodeBtn.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(copyCodeBtn.dataset.copied).toBeUndefined();
    expect(copyLinkBtn.textContent?.trim()).toBe("העתק קישור להזמנה");
    expect(copyLinkBtn.dataset.copied).toBeUndefined();
    expect(shareBtn.textContent?.trim()).toBe("העתק הזמנה");
    expect(shareBtn.dataset.copied).toBeUndefined();

    // Failed clipboard copy should not flash 'הועתק!'
    writeTextMock.mockRejectedValueOnce(new Error("denied"));
    const execCommandSpy = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommandSpy,
    });
    copyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    expect(copyCodeBtn.dataset.copied).toBeUndefined();

    modal.close();
    vi.useRealTimers();
  });
});

describe("WCAG 2.2 SC 2.4.2 Document Title Sync", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.title = "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת";
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("formats descriptive Hebrew titles for home and all RoundPhase values", () => {
    const homeTitle = "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת";

    expect(formatDocumentTitle({ screen: "home" })).toBe(homeTitle);
    expect(formatDocumentTitle({ screen: "home", phase: "lobby", round: 1, roundsCount: 5 })).toBe(
      homeTitle,
    );
    expect(formatDocumentTitle({ screen: "room", phase: null })).toBe(homeTitle);

    expect(formatDocumentTitle({ screen: "room", phase: "lobby", isSoloSession: false })).toBe(
      "לובי המשחק — Namesis",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "lobby", isSoloSession: true })).toBe(
      "משחק יחיד — Namesis",
    );

    expect(
      formatDocumentTitle({ screen: "room", phase: "countdown", round: 2, roundsCount: 5 }),
    ).toBe("ספירה לאחור • סיבוב 2 מתוך 5 — Namesis");
    expect(
      formatDocumentTitle({ screen: "room", phase: "countdown", round: 0, roundsCount: 5 }),
    ).toBe("ספירה לאחור — Namesis");

    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 2, roundsCount: 5 })).toBe(
      "סיבוב 2 מתוך 5 — Namesis",
    );
    expect(
      formatDocumentTitle({ screen: "room", phase: "finalizing", round: 2, roundsCount: 5 }),
    ).toBe("סיבוב 2 מתוך 5 — Namesis");
    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 0, roundsCount: 5 })).toBe(
      "בחירת שם — Namesis",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 3 })).toBe(
      "סיבוב 3 — Namesis",
    );

    expect(
      formatDocumentTitle({ screen: "room", phase: "results", round: 2, roundsCount: 5 }),
    ).toBe("תוצאות סיבוב 2 מתוך 5 — Namesis");
    expect(
      formatDocumentTitle({ screen: "room", phase: "results", round: -1, roundsCount: 5 }),
    ).toBe("תוצאות הסיבוב — Namesis");

    expect(formatDocumentTitle({ screen: "room", phase: "podium", round: 5, roundsCount: 5 })).toBe(
      "פודיום המנצחים — Namesis",
    );
  });

  it("updates document.title across mountNamesisApp transitions from home through podium and back to home", async () => {
    vi.useFakeTimers();
    document.title = "stale-title";

    const dispose = mountNamesisApp(root);
    expect(document.title).toBe("Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת");

    // Solo Quick Play -> solo lobby
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(document.title).toBe("משחק יחיד — Namesis");

    // Switch to party lobby
    root.querySelector<HTMLButtonElement>("#btn-switch-to-party")?.click();
    expect(document.title).toBe("לובי המשחק — Namesis");

    // Configure 3 rounds and 20s timer for a quick full-match walkthrough
    const threeRoundsInput = root.querySelector<HTMLInputElement>(
      'input[name="lobby-rounds"][value="3"]',
    );
    expect(threeRoundsInput).not.toBeNull();
    threeRoundsInput?.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')?.click();

    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")?.click();

    // Play all 3 rounds: countdown -> input -> results -> next round
    for (let r = 1; r <= 3; r++) {
      if (r === 1) {
        root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
      } else {
        root.querySelector<HTMLButtonElement>("#btn-next-round")?.click();
      }

      expect(document.title).toBe(`ספירה לאחור • סיבוב ${r} מתוך 3 — Namesis`);

      // Countdown -> Input
      await vi.advanceTimersByTimeAsync(3_500);
      expect(document.title).toBe(`סיבוב ${r} מתוך 3 — Namesis`);

      // Input -> Results
      await vi.advanceTimersByTimeAsync(21_000);
      expect(document.title).toBe(`תוצאות סיבוב ${r} מתוך 3 — Namesis`);

      // Skip reveal so #btn-next-round is enabled
      const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
      if (skipBtn && !skipBtn.hidden) {
        skipBtn.click();
      }
    }

    // Results (round 3) -> Podium
    root.querySelector<HTMLButtonElement>("#btn-next-round")?.click();
    expect(document.title).toBe("פודיום המנצחים — Namesis");

    // Podium -> Home (Party host confirms exit modal)
    const podiumHomeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(podiumHomeBtn).not.toBeNull();
    podiumHomeBtn?.click();
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(document.title).toBe("Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת");

    dispose();
  });
});

describe("Semantic High-Contrast Button & Placeholder Tokens (WCAG 2.2 SC 1.4.3)", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("applies semantic button classes and omits placeholder:text-slate-500 across updated screens and modals", () => {
    // 1. Home screen: #btn-join-room & #inp-room
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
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
    root.replaceChildren(home.element);

    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
    expect(joinBtn).not.toBeNull();
    expect(joinBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(joinBtn?.className).not.toContain("hover:bg-indigo-400");

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInput).not.toBeNull();
    expect(roomInput?.className).not.toContain("placeholder:text-slate-500");

    // 2. Invite panel (via room invite modal): copyLinkBtn
    const inviteModal = openRoomInviteModal(root, {
      roomCode: "K7P2M",
      baseUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite");
    expect(copyLinkBtn).not.toBeNull();
    expect(copyLinkBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(copyLinkBtn?.className).not.toContain("hover:bg-indigo-400");
    inviteModal.close();

    // 3. Exit confirmation modal: #btn-confirm-exit
    const exitModal = openExitConfirmModal(root, {
      isHost: true,
      onConfirm: vi.fn(),
    });
    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit");
    expect(confirmExitBtn).not.toBeNull();
    expect(confirmExitBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmExitBtn?.className).not.toContain("hover:bg-rose-500");
    exitModal.close();

    // 4. Input screen (host): #inp-guess, #btn-extend-timer, #btn-confirm-finish-round-early, #btn-confirm-skip-round, paused #btn-toggle-pause
    const inputRoom = createRoomState("CTRL1", { hostPlays: true });
    inputRoom.phase = "input";
    inputRoom.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
    });
    inputRoom.players["p_guest"] = makePlayer({
      id: "p_guest",
      nickname: "נועה",
    });

    const inputView = createInputScreen(inputRoom, "host", "p_host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onTogglePause: vi.fn(),
      onExtendTimer: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();
    expect(guessInput?.className).not.toContain("placeholder:text-slate-500");

    const extendTimerBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer");
    expect(extendTimerBtn).not.toBeNull();
    expect(extendTimerBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(extendTimerBtn?.className).not.toContain("hover:bg-indigo-400");
    expect(extendTimerBtn?.className).not.toContain("hover:bg-indigo-500");

    const confirmFinishBtn = root.querySelector<HTMLButtonElement>(
      "#btn-confirm-finish-round-early",
    );
    expect(confirmFinishBtn).not.toBeNull();
    expect(confirmFinishBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmFinishBtn?.className).not.toContain("hover:bg-rose-500");

    const confirmSkipRoundBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round");
    expect(confirmSkipRoundBtn).not.toBeNull();
    expect(confirmSkipRoundBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmSkipRoundBtn?.className).not.toContain("hover:bg-rose-500");

    inputRoom.isPaused = true;
    inputView.patchRoom(inputRoom);

    const pauseToggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    expect(pauseToggleBtn).not.toBeNull();
    expect(pauseToggleBtn?.classList.contains("btn-action-emerald")).toBe(true);
    expect(pauseToggleBtn?.className).not.toContain("bg-emerald-600/90");
    expect(pauseToggleBtn?.className).not.toContain("hover:bg-emerald-500");

    // 5. Solo lobby: #inp-host-nick
    const soloRoom = createRoomState("SOLO9", { hostPlays: true });
    soloRoom.players["p_solo"] = makePlayer({
      id: "p_solo",
      nickname: "שחקן",
      isHost: true,
    });
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "p_solo",
      "ready",
      "https://namesis.app/",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloLobby.element);

    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(soloNickInput).not.toBeNull();
    expect(soloNickInput?.className).not.toContain("placeholder:text-slate-500");
    soloLobby.dispose();
  });

  it("defines centralized placeholder and semantic button tokens in main.css and boot gradient stops in index.html", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const baseLayerMatch = mainCss.match(/@layer base\s*\{([\s\S]*?)\n\}/);
    const componentsLayerMatch = mainCss.match(/@layer components\s*\{([\s\S]*?)\n\}/);
    expect(baseLayerMatch).not.toBeNull();
    expect(componentsLayerMatch).not.toBeNull();

    const baseLayer = baseLayerMatch?.[1] ?? "";
    const componentsLayer = componentsLayerMatch?.[1] ?? "";

    expect(baseLayer).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color:\s*var\(--color-slate-400\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-indigo\s*\{[^}]*background-color:\s*var\(--color-indigo-600\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-indigo:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-indigo-700\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-emerald\s*\{[^}]*background-color:\s*var\(--color-emerald-700\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-emerald:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-emerald-800\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-danger\s*\{[^}]*background-color:\s*var\(--color-rose-700\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-danger:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-rose-800\);/,
    );

    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStyleMatch = html.match(/<style id="namesis-boot-styles">([\s\S]*?)<\/style>/);
    expect(bootStyleMatch).not.toBeNull();
    const bootCss = bootStyleMatch?.[1] ?? "";

    expect(bootCss).toContain("--namesis-primary-stop-start: #9a3412;");
    expect(bootCss).toContain("--namesis-primary-stop-mid: #be185d;");
    expect(bootCss).toContain("--namesis-primary-stop-end: #6d28d9;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-start: #b45309;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-mid: #be185d;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-end: #7c3aed;");
    expect(bootCss).toMatch(/\.namesis-boot-btn\s*\{[^}]*var\(--namesis-primary-stop-start\)/);
    expect(bootCss).toMatch(
      /\.namesis-boot-btn:hover:not\(:disabled\)\s*\{[^}]*var\(--namesis-primary-hover-stop-start\)/,
    );
    expect(bootCss).toMatch(
      /\.namesis-error-banner-reload\s*\{[^}]*var\(--namesis-primary-stop-start\)/,
    );
    expect(bootCss).toMatch(
      /\.namesis-error-banner-reload:hover:not\(:disabled\)\s*\{[^}]*var\(--namesis-primary-hover-stop-start\)/,
    );
    expect(bootCss).not.toContain("#f59e0b");
    expect(bootCss).not.toContain("#ec4899");
  });

  it("forbids low-contrast placeholder, resting, hover, and switch-track regressions across all src/ui source files", () => {
    const collectUiSourceFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectUiSourceFiles(fullPath));
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts")
        ) {
          files.push(relative(process.cwd(), fullPath).replace(/\\/g, "/"));
        }
      }
      return files.sort();
    };

    const uiFiles = collectUiSourceFiles(resolve(process.cwd(), "src/ui"));
    expect(uiFiles).toContain("src/ui/components/hostStatusBanner.ts");
    expect(uiFiles).toContain("src/ui/components/invitePanel.ts");
    expect(uiFiles).toContain("src/ui/screens/lobby.ts");

    const forbiddenTokenPatterns = [
      {
        token: "placeholder:text-slate-500",
        regex: /(?:^|[\s"'`])placeholder:text-slate-500(?:$|[\s"'`])/,
      },
      { token: "hover:bg-indigo-400", regex: /(?:^|[\s"'`])hover:bg-indigo-400(?:$|[\s"'`])/ },
      { token: "bg-rose-500", regex: /(?:^|[\s"'`])bg-rose-500(?:$|[\s"'`])/ },
      { token: "hover:bg-rose-500", regex: /(?:^|[\s"'`])hover:bg-rose-500(?:$|[\s"'`])/ },
      { token: "hover:bg-emerald-500", regex: /(?:^|[\s"'`])hover:bg-emerald-500(?:$|[\s"'`])/ },
      { token: "from-indigo-500", regex: /(?:^|[\s"'`])from-indigo-500(?:$|[\s"'`])/ },
      { token: "to-cyan-500", regex: /(?:^|[\s"'`])to-cyan-500(?:$|[\s"'`])/ },
      { token: "hover:brightness-110", regex: /(?:^|[\s"'`])hover:brightness-110(?:$|[\s"'`])/ },
    ];

    for (const relPath of uiFiles) {
      const source = readFileSync(resolve(process.cwd(), relPath), "utf8");
      for (const { token, regex } of forbiddenTokenPatterns) {
        expect(source, `${relPath} should not contain ${token}`).not.toMatch(regex);
      }

      const switchRoleCount = (source.match(/role:\s*"switch"/g) ?? []).length;
      const switchTrackCount = (source.match(/switchTrack:\s*"true"/g) ?? []).length;
      if (switchRoleCount > 0 || switchTrackCount > 0) {
        expect(source, `${relPath} switches must use .namesis-switch-track`).toContain(
          "namesis-switch-track",
        );
        const compliantSwitchTracks =
          source.match(
            /namesis-switch-track[\s\S]{0,220}?switchTrack:\s*"true"[\s\S]{0,80}?checked:/g,
          )?.length ?? 0;
        expect(
          compliantSwitchTracks,
          `${relPath} must pair every switchTrack with .namesis-switch-track and data-checked`,
        ).toBe(switchTrackCount);
      }
    }
  });
});

describe("WCAG 2.2 SC 2.4.11 Dynamic scroll-padding-bottom for #lobby-start-bar", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.style.removeProperty("--namesis-sticky-bar-offset");
    document.documentElement.style.removeProperty("--namesis-toast-offset");
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    } else {
      globalThis.ResizeObserver = originalResizeObserver;
    }
    document.documentElement.style.removeProperty("--namesis-sticky-bar-offset");
    document.documentElement.style.removeProperty("--namesis-toast-offset");
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  const makeLobbyCallbacks = () => ({
    onUpdateSettings: vi.fn(),
    onToggleHostPlays: vi.fn(),
    onHostNicknameChange: vi.fn(),
    onAddBot: vi.fn(),
    onKickPlayer: vi.fn(),
    onStartGame: vi.fn(),
    onNotify: vi.fn(),
  });

  it("defines scroll-padding-bottom backed by composed --namesis-scroll-padding-bottom on html", () => {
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
  });

  it("syncs --namesis-sticky-bar-offset on host lobby mount, startHelper height changes, ResizeObserver updates, and clears on dispose", () => {
    const observedElements: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();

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

    const room = createRoomState("SCR43", { hostPlays: true });
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });

    const view = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    document.body.appendChild(view.element);

    try {
      const startBar = view.element.querySelector<HTMLElement>("#lobby-start-bar")!;
      expect(startBar).not.toBeNull();
      expect(observedElements).toContain(startBar);

      // Wrapper uses dynamic padding tied to --namesis-scroll-padding-bottom instead of static pb-28
      expect(view.element.className).toContain(
        "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]",
      );
      expect(view.element.className).not.toContain("pb-28");

      // In JSDOM / pre-paint (height 0), falls back to static safe-area calc
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "calc(7.5rem + env(safe-area-inset-bottom, 0px))",
      );

      // Simulate measured bar height with startHelper visible (104.2px -> ceil + 16 = 121px)
      let currentHeight = 104.2;
      vi.spyOn(startBar, "getBoundingClientRect").mockImplementation(() => ({
        x: 0,
        y: 560,
        width: 375,
        height: currentHeight,
        top: 560,
        right: 375,
        bottom: 560 + currentHeight,
        left: 0,
        toJSON: () => ({}),
      }));

      // Trigger ResizeObserver update
      expect(resizeCallback).not.toBeNull();
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "121px",
      );

      // Adding a second player hides startHelper and shrinks #lobby-start-bar; ResizeObserver syncs the new height
      currentHeight = 82.6;
      const twoPlayerRoom: RoomState = {
        ...room,
        players: {
          ...room.players,
          "bot-1": makePlayer({ id: "bot-1", nickname: "בוט", isBot: true }),
        },
      };
      view.patch(twoPlayerRoom, "ready");
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "99px",
      );

      // Falls back to offsetHeight when getBoundingClientRect().height is 0
      currentHeight = 0;
      Object.defineProperty(startBar, "offsetHeight", {
        configurable: true,
        value: 92,
      });
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "108px",
      );

      // Dispose disconnects observer and removes the root custom property
      view.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "",
      );
    } finally {
      view.element.remove();
    }
  });

  it("sets dynamic wrapper padding on solo host lobby and leaves --namesis-sticky-bar-offset unset on guest lobbies", () => {
    const room = createRoomState("GST43", { hostPlays: true });
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });
    room.players["guest-1"] = makePlayer({ id: "guest-1", nickname: "אורח", isHost: false });

    // Guest lobby has no #lobby-start-bar and does not touch --namesis-sticky-bar-offset
    const guestView = createLobbyScreen(
      room,
      "player",
      "guest-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    expect(guestView.element.querySelector("#lobby-start-bar")).toBeNull();
    expect(guestView.element.className).toContain("pb-10");
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe("");
    guestView.dispose();
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe("");

    // Solo host lobby renders #lobby-start-bar, replaces pb-28, and cleans up on dispose
    const soloView = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
      { soloMode: true },
    );
    expect(soloView.element.querySelector("#lobby-start-bar")).not.toBeNull();
    expect(soloView.element.className).toContain(
      "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]",
    );
    expect(soloView.element.className).not.toContain("pb-28");
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
      "calc(7.5rem + env(safe-area-inset-bottom, 0px))",
    );
    soloView.dispose();
    expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe("");
  });

  it("clears --namesis-sticky-bar-offset when leaving host lobby in mountNamesisApp", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      // Home screen leaves root scroll padding unset
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "",
      );

      // Entering solo host lobby sets root scroll padding
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      expect(root.querySelector("#lobby-start-bar")).not.toBeNull();
      expect(
        document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset"),
      ).not.toBe("");

      // Exiting back to Home disposes lobby and resets root scroll padding
      root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
      expect(root.querySelector("#lobby-start-bar")).toBeNull();
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "",
      );
    } finally {
      dispose();
      root.remove();
    }
  });

  it("syncs --namesis-sticky-bar-offset on Results #results-action-bar, applies dynamic wrapper padding, and cleans up on dispose", () => {
    const observedElements: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();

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

    const room = createRoomState("RES43", { hostPlays: true });
    room.phase = "results";
    room.round = 1;
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });
    room.players["bot-1"] = makePlayer({ id: "bot-1", nickname: "בוט", isBot: true });
    room.roundResults[1] = [
      {
        playerId: "host-1",
        nickname: "מארח",
        submittedName: "אביגיל",
        canonicalName: "אביגיל",
        count: 42,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "very_rare",
        rarityPct: 90,
        source: "local_db",
      },
    ];

    const view = createResultsScreen(
      room,
      "host",
      "host-1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { skipReveal: true },
    );
    document.body.appendChild(view.element);

    try {
      const actionBar = view.element.querySelector<HTMLElement>("#results-action-bar")!;
      expect(actionBar).not.toBeNull();
      expect(actionBar.hidden).toBe(false);
      expect(actionBar.className).toContain("pb-[max(1rem,env(safe-area-inset-bottom))]");
      expect(observedElements).toContain(actionBar);
      expect(view.element.className).toContain(
        "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]",
      );

      let currentHeight = 84.4;
      vi.spyOn(actionBar, "getBoundingClientRect").mockImplementation(() => ({
        x: 0,
        y: 759.6,
        width: 390,
        height: currentHeight,
        top: 759.6,
        right: 390,
        bottom: 844,
        left: 0,
        toJSON: () => ({}),
      }));

      expect(resizeCallback).not.toBeNull();
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "101px",
      );

      currentHeight = 132.1;
      resizeCallback!([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "149px",
      );

      view.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "",
      );
    } finally {
      view.element.remove();
    }
  });
});
