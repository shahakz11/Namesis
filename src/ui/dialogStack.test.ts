// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showRuntimeRecoveryBanner } from "@/main";
import { getTopOpenDialog, isTopOpenDialog } from "./dialogStack";
import { el } from "./dom";
import { openExitConfirmModal } from "./exitConfirmDialog";
import { createHostReconnectingOverlay } from "./modals";
import { createAccessibleDialog, type ModalHandle } from "./modals/dialog";

function openTestDialog(
  container: HTMLElement,
  id: string,
  buttonIds: string[],
  initialFocusId?: string,
): ModalHandle {
  const buttons = buttonIds.map((btnId) =>
    el("button", { id: btnId, text: btnId, attrs: { type: "button" } }),
  );
  return createAccessibleDialog(container, {
    id,
    titleId: `${id}-title`,
    titleText: id,
    titleIcon: el("span"),
    body: el("div", {}, ...buttons),
    initialFocus: initialFocusId
      ? () => buttons.find((button) => button.id === initialFocusId) ?? null
      : undefined,
  });
}

function dispatchTab(target: EventTarget, shiftKey = false): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Tab",
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(ev);
  return ev;
}

describe("LIFO Dialog Stack Manager & Stacked Modal Focus Management", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    for (const dialog of Array.from(document.querySelectorAll<HTMLDialogElement>("dialog"))) {
      dialog.remove();
    }
    document.getElementById("namesis-runtime-error-banner")?.remove();
    root.remove();
    vi.restoreAllMocks();
  });

  it("allows Tab and Shift+Tab across all controls in a stacked dialog without deadlocking on the first button and restores lower dialog trapping on close", () => {
    const baseModal = openTestDialog(root, "daily-hub-modal", [
      "btn-hub-archive-date",
      "btn-hub-secondary",
    ]);
    const triggerBtn = baseModal.element.querySelector<HTMLButtonElement>("#btn-hub-archive-date")!;
    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    const topModal = openTestDialog(
      root,
      "modal-daily-overwrite-confirm",
      ["btn-daily-overwrite-resume", "btn-daily-overwrite-replace", "btn-daily-overwrite-cancel"],
      "btn-daily-overwrite-resume",
    );

    try {
      expect(getTopOpenDialog()).toBe(topModal.element);
      expect(isTopOpenDialog(topModal.element)).toBe(true);
      expect(isTopOpenDialog(baseModal.element)).toBe(false);

      const topCloseBtn = topModal.element.querySelector<HTMLButtonElement>(
        ".namesis-dialog-close-btn",
      )!;
      const resumeBtn = topModal.element.querySelector<HTMLButtonElement>(
        "#btn-daily-overwrite-resume",
      )!;
      const replaceBtn = topModal.element.querySelector<HTMLButtonElement>(
        "#btn-daily-overwrite-replace",
      )!;
      const cancelBtn = topModal.element.querySelector<HTMLButtonElement>(
        "#btn-daily-overwrite-cancel",
      )!;

      // Initial focus is on resumeBtn (non-edge control). Pressing Tab must NOT be prevented
      // by the underlying #daily-hub-modal listener.
      expect(document.activeElement).toBe(resumeBtn);
      const tabFromResume = dispatchTab(document);
      expect(tabFromResume.defaultPrevented).toBe(false);

      // Middle control also defers to native Tab order
      replaceBtn.focus();
      const tabFromReplace = dispatchTab(document);
      expect(tabFromReplace.defaultPrevented).toBe(false);

      // Tab from last control wraps strictly to first control (closeBtn) inside top modal
      cancelBtn.focus();
      const tabFromLast = dispatchTab(document);
      expect(tabFromLast.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(topCloseBtn);

      // Shift+Tab from first control wraps strictly to last control inside top modal
      const shiftTabFromFirst = dispatchTab(document, true);
      expect(shiftTabFromFirst.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(cancelBtn);

      // Closing top modal restores focus to triggerBtn in baseModal and restores Tab trapping
      topModal.close();
      expect(getTopOpenDialog()).toBe(baseModal.element);
      expect(isTopOpenDialog(baseModal.element)).toBe(true);
      expect(document.activeElement).toBe(triggerBtn);

      const baseCloseBtn = baseModal.element.querySelector<HTMLButtonElement>(
        ".namesis-dialog-close-btn",
      )!;
      const baseSecondaryBtn =
        baseModal.element.querySelector<HTMLButtonElement>("#btn-hub-secondary")!;
      baseSecondaryBtn.focus();
      const wrapBaseTab = dispatchTab(document);
      expect(wrapBaseTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(baseCloseBtn);
    } finally {
      topModal.close();
      baseModal.close();
    }
  });

  it("traps Tab strictly inside openExitConfirmModal stacked over an active dialog and restores lower dialog trapping on close", () => {
    const baseModal = openTestDialog(root, "modal-base", ["btn-base-a", "btn-base-b"]);
    const baseBtnA = baseModal.element.querySelector<HTMLButtonElement>("#btn-base-a")!;
    baseBtnA.focus();

    const exitModal = openExitConfirmModal(root, {
      isHost: true,
      onConfirm: vi.fn(),
    });

    try {
      expect(getTopOpenDialog()).toBe(exitModal.element);
      expect(isTopOpenDialog(exitModal.element)).toBe(true);
      expect(isTopOpenDialog(baseModal.element)).toBe(false);

      const exitButtons = Array.from(
        exitModal.element.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(exitButtons.length).toBe(3);
      const [closeBtn, stayBtn, confirmBtn] = exitButtons;

      expect(document.activeElement).toBe(closeBtn);
      // Tab from closeBtn (first button) defers to native Tab instead of stalling
      const tabFromClose = dispatchTab(document);
      expect(tabFromClose.defaultPrevented).toBe(false);

      // Tab from middle button defers to native Tab
      stayBtn!.focus();
      const tabFromStay = dispatchTab(document);
      expect(tabFromStay.defaultPrevented).toBe(false);

      // Tab from last button wraps to closeBtn inside exitModal
      confirmBtn!.focus();
      const tabFromConfirm = dispatchTab(document);
      expect(tabFromConfirm.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      // Shift+Tab from closeBtn wraps to confirmBtn inside exitModal
      const shiftTabFromClose = dispatchTab(document, true);
      expect(shiftTabFromClose.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(confirmBtn);

      // Closing exitModal restores focus and trapping to baseModal
      exitModal.close();
      expect(getTopOpenDialog()).toBe(baseModal.element);
      expect(document.activeElement).toBe(baseBtnA);

      const baseCloseBtn = baseModal.element.querySelector<HTMLButtonElement>(
        ".namesis-dialog-close-btn",
      )!;
      const baseBtnB = baseModal.element.querySelector<HTMLButtonElement>("#btn-base-b")!;
      baseBtnB.focus();
      const wrapBase = dispatchTab(document);
      expect(wrapBase.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(baseCloseBtn);
    } finally {
      exitModal.close();
      baseModal.close();
    }
  });

  it("traps Tab inside #overlay-host-reconnecting stacked over an existing dialog and restores lower dialog trapping on close", () => {
    const baseModal = openTestDialog(root, "modal-base-reconnect", ["btn-base-1", "btn-base-2"]);
    const baseBtn1 = baseModal.element.querySelector<HTMLButtonElement>("#btn-base-1")!;
    baseBtn1.focus();

    const reconnectOverlay = createHostReconnectingOverlay(root, vi.fn<() => void>());

    try {
      expect(getTopOpenDialog()).toBe(reconnectOverlay.element);
      expect(isTopOpenDialog(reconnectOverlay.element)).toBe(true);
      expect(isTopOpenDialog(baseModal.element)).toBe(false);

      const overlayBtn = reconnectOverlay.element.querySelector<HTMLButtonElement>("button")!;
      expect(document.activeElement).toBe(overlayBtn);

      // Tab stays trapped on the single button in reconnectOverlay
      const tabEv = dispatchTab(document);
      expect(tabEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(overlayBtn);

      reconnectOverlay.close();
      expect(getTopOpenDialog()).toBe(baseModal.element);
      expect(document.activeElement).toBe(baseBtn1);
    } finally {
      reconnectOverlay.close();
      baseModal.close();
    }
  });

  it("recovers focus into the topmost dialog when document.activeElement resets to document.body", () => {
    const baseModal = openTestDialog(root, "modal-lower", ["btn-lower-1"]);
    const topModal = openTestDialog(root, "modal-upper", ["btn-upper-1", "btn-upper-2"]);

    try {
      const upperCloseBtn = topModal.element.querySelector<HTMLButtonElement>(
        ".namesis-dialog-close-btn",
      )!;
      const upperBtn2 = topModal.element.querySelector<HTMLButtonElement>("#btn-upper-2")!;

      (document.activeElement as HTMLElement | null)?.blur();
      document.body.focus();
      expect(document.activeElement).toBe(document.body);

      const forwardTab = dispatchTab(document);
      expect(forwardTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(upperCloseBtn);

      (document.activeElement as HTMLElement | null)?.blur();
      document.body.focus();
      const backwardTab = dispatchTab(document, true);
      expect(backwardTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(upperBtn2);
    } finally {
      topModal.close();
      baseModal.close();
    }
  });

  it("defensively prunes unexpectedly removed or closed top dialogs so lower dialogs regain ownership", () => {
    const baseModal = openTestDialog(root, "modal-survivor", ["btn-survivor-1", "btn-survivor-2"]);
    const rogueModal = openTestDialog(root, "modal-rogue", ["btn-rogue-1"]);

    try {
      expect(getTopOpenDialog()).toBe(rogueModal.element);
      expect(isTopOpenDialog(baseModal.element)).toBe(false);

      // Simulate unexpected DOM removal without calling close()
      rogueModal.element.remove();

      expect(getTopOpenDialog()).toBe(baseModal.element);
      expect(isTopOpenDialog(baseModal.element)).toBe(true);
      expect(isTopOpenDialog(rogueModal.element)).toBe(false);

      // Tab trapping immediately resumes on baseModal
      const survivorCloseBtn = baseModal.element.querySelector<HTMLButtonElement>(
        ".namesis-dialog-close-btn",
      )!;
      const survivorBtn2 = baseModal.element.querySelector<HTMLButtonElement>("#btn-survivor-2")!;
      survivorBtn2.focus();
      const tabEv = dispatchTab(document);
      expect(tabEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(survivorCloseBtn);
    } finally {
      rogueModal.close();
      baseModal.close();
    }
  });

  it("mounts runtime recovery banner in the topmost stacked dialog and hands it off as dialogs close", () => {
    const baseModal = openTestDialog(root, "modal-banner-base", ["btn-banner-base"]);
    const topModal = openTestDialog(root, "modal-banner-top", ["btn-banner-top"]);

    try {
      const banner = showRuntimeRecoveryBanner(vi.fn());
      expect(banner.parentElement).toBe(topModal.element);

      // Closing topModal transfers the runtime banner to baseModal
      topModal.close();
      expect(banner.parentElement).toBe(baseModal.element);

      // Closing baseModal transfers the runtime banner back to document.body
      baseModal.close();
      expect(banner.parentElement).toBe(document.body);
    } finally {
      topModal.close();
      baseModal.close();
    }
  });
});
