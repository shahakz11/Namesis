/**
 * Leaf UI toast controller and toast option types.
 *
 * Extracted from `src/ui/app.ts` so `sessionController.ts` and screens
 * (such as `screens/lobby.ts`) can depend on toast contracts without
 * creating a circular edge back to the root app shell.
 */

import { X } from "lucide";
import { t } from "@/i18n";
import { announcePolite } from "../announcer";
import { getTopOpenDialog } from "../dialogStack";
import { el, focusFirstAvailable, icon } from "../dom";

interface ToastAction {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  onClick: () => void;
}

export interface ToastOptions {
  action?: ToastAction;
  durationMs?: number;
  persistAcrossNav?: boolean;
  onDismiss?: () => void;
  dismissAriaLabel?: string;
  tone?: "default" | "update";
  tag?: string;
}

export interface ToastController {
  element: HTMLDivElement;
  showToast: (message: string, options?: ToastOptions) => void;
  dismissToast: () => void;
  dismissToastByTag: (tag: string) => void;
  getActiveTag: () => string | null;
  handleScreenUnmount: () => void;
  syncBottomOffset: (mountedInModal: boolean) => void;
  dispose: () => void;
}

interface ToastControllerOptions {
  onIdle?: (closedTag: string | null) => void;
}

const TOAST_STICKY_FOOTER_GAP_PX = 12;
const TOAST_BOTTOM_OFFSET_VAR = "--namesis-toast-bottom-offset";
const TOAST_SCROLL_OFFSET_VAR = "--namesis-toast-offset";
const TOAST_SCROLL_OFFSET_FALLBACK = "calc(5.5rem + env(safe-area-inset-bottom, 0px))";

export function createToastController(
  root: HTMLElement,
  modalRoot: HTMLElement,
  options?: ToastControllerOptions,
): ToastController {
  const onIdle = options?.onIdle;
  const doc = typeof document !== "undefined" ? document : null;
  interface ToastSlotState {
    el: HTMLElement;
    timeout: number | null;
    hideTimeout: number | null;
    visible: boolean;
    persistAcrossNav: boolean;
    persistent: boolean;
    tag: string | null;
  }

  let actionOnDismiss: (() => void) | null = null;
  let actionPreviouslyFocusedEl: HTMLElement | null = null;
  let isToastPopoverOpen = false;
  let disposed = false;
  let toastResizeObserver: ResizeObserver | null = null;
  let toastScrollOffsetRafId: number | null = null;
  let lastToastScrollOffsetValue: string | null = null;
  let lastMountedInModal = false;

  const TRANSITION_CLS = "transition-[opacity,transform] duration-200";
  const PILL_COMMON_CLS = `namesis-toast-pill font-bold text-white max-w-[min(28rem,calc(100vw-2rem))] ${TRANSITION_CLS}`;
  const FOCUS_RING_CLS =
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400";
  // Visual toast overlay (`popover="manual"` in Top Layer anchored at bottom; screen-reader announcements go through the shared persistent announcer)
  const toastEl = el("div", {
    id: "toast-banner",
    className: `namesis-toast-popover ${TRANSITION_CLS} opacity-0 translate-y-2`,
    attrs: {
      popover: "manual",
    },
  });
  const INFO_PILL_BASE = `${PILL_COMMON_CLS} rounded-full px-5 py-2 text-sm text-center`;
  const ACTION_PILL_BASE = `${PILL_COMMON_CLS} w-full rounded-2xl sm:rounded-full py-1.5 ps-3.5 pe-1.5 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2`;
  const HIDDEN_PILL_CLS = "pointer-events-none opacity-0 translate-y-2";
  const SHOWN_PILL_CLS = "pointer-events-auto opacity-100 translate-y-0";

  const infoToastInner = el("div", {
    className: `${HIDDEN_PILL_CLS} ${INFO_PILL_BASE}`,
    attrs: { hidden: true },
    dataset: { toastSlot: "info" },
  });
  const actionToastInner = el("div", {
    className: `${HIDDEN_PILL_CLS} ${ACTION_PILL_BASE}`,
    attrs: { hidden: true },
    dataset: { toastSlot: "action" },
  });
  toastEl.append(infoToastInner, actionToastInner);

  const makeSlot = (slotEl: HTMLElement): ToastSlotState => ({
    el: slotEl,
    timeout: null,
    hideTimeout: null,
    visible: false,
    persistAcrossNav: false,
    persistent: false,
    tag: null,
  });
  const infoSlot = makeSlot(infoToastInner);
  const actionSlot = makeSlot(actionToastInner);

  const toastRegion = el(
    "div",
    {
      id: "toast-region",
      attrs: {
        role: "region",
        "aria-label": t("nav.toastsAria"),
        hidden: true,
      },
    },
    toastEl,
  );

  const isToastOpenInTopLayer = (): boolean => {
    if (isToastPopoverOpen) return true;
    try {
      return toastEl.matches(":popover-open");
    } catch {
      // benign-catch: :popover-open selector unsupported in older browsers/jsdom
      return false;
    }
  };

  const safeHideToastPopover = (): void => {
    if (typeof toastEl.hidePopover !== "function") {
      isToastPopoverOpen = false;
      return;
    }
    if (isToastOpenInTopLayer()) {
      try {
        toastEl.hidePopover();
      } catch {
        // benign-catch: ignore when popover is already closed or unsupported
      }
    }
    isToastPopoverOpen = false;
  };

  const isAnyToastVisible = (): boolean => infoSlot.visible || actionSlot.visible;

  const clearToastScrollOffset = (): void => {
    if (toastScrollOffsetRafId !== null) {
      globalThis.cancelAnimationFrame?.(toastScrollOffsetRafId);
      toastScrollOffsetRafId = null;
    }
    toastResizeObserver?.disconnect();
    toastResizeObserver = null;
    if (lastToastScrollOffsetValue !== null) {
      doc?.documentElement.style.removeProperty(TOAST_SCROLL_OFFSET_VAR);
      lastToastScrollOffsetValue = null;
    }
  };

  const syncToastScrollOffset = (mountedInModal = lastMountedInModal): void => {
    lastMountedInModal = mountedInModal;
    if (disposed || !isAnyToastVisible()) {
      clearToastScrollOffset();
      return;
    }
    if (!doc) return;
    const toastHeight = toastEl.getBoundingClientRect().height || toastEl.offsetHeight;
    // 16px modal inset or 12px sticky-bar gap + 16px scroll-padding buffer
    const nextValue =
      toastHeight > 0
        ? `${Math.ceil(toastHeight) + (mountedInModal ? 32 : 28)}px`
        : TOAST_SCROLL_OFFSET_FALLBACK;
    if (nextValue === lastToastScrollOffsetValue) return;
    lastToastScrollOffsetValue = nextValue;
    doc.documentElement.style.setProperty(TOAST_SCROLL_OFFSET_VAR, nextValue);
  };

  const syncBottomOffset = (mountedInModal: boolean): void => {
    let barHeight = 0;
    if (!mountedInModal) {
      const stickyBar = root.querySelector<HTMLElement>("#lobby-start-bar, #results-action-bar");
      if (stickyBar && !stickyBar.hidden) {
        const computed = window.getComputedStyle(stickyBar);
        if (computed.display !== "none" && computed.visibility !== "hidden") {
          barHeight = stickyBar.getBoundingClientRect().height || stickyBar.offsetHeight;
        }
      }
    }
    if (barHeight > 0) {
      toastEl.style.setProperty(
        TOAST_BOTTOM_OFFSET_VAR,
        `${Math.ceil(barHeight) + TOAST_STICKY_FOOTER_GAP_PX}px`,
      );
    } else {
      toastEl.style.removeProperty(TOAST_BOTTOM_OFFSET_VAR);
    }
    syncToastScrollOffset(mountedInModal);
  };

  const syncToastMountTarget = (): { mountedInModal: boolean; reparented: boolean } => {
    const openDialog = getTopOpenDialog(modalRoot);
    const mountedInModal = openDialog !== null;
    const targetParent: HTMLElement = openDialog ?? toastRegion;
    let reparented = false;
    if (toastEl.parentElement !== targetParent) {
      safeHideToastPopover();
      targetParent.appendChild(toastEl);
      reparented = true;
    }
    syncBottomOffset(mountedInModal);
    return { mountedInModal, reparented };
  };

  const clearSlotTimeouts = (slot: ToastSlotState): void => {
    if (slot.timeout !== null) {
      window.clearTimeout(slot.timeout);
      slot.timeout = null;
    }
    if (slot.hideTimeout !== null) {
      window.clearTimeout(slot.hideTimeout);
      slot.hideTimeout = null;
    }
  };

  const isFocusInsideActionToast = (): boolean =>
    doc !== null &&
    doc.activeElement instanceof Node &&
    actionToastInner.contains(doc.activeElement);

  const restoreFocusAfterDismiss = (candidate: HTMLElement | null): void => {
    if (!doc) return;
    if (
      candidate?.isConnected &&
      !toastEl.contains(candidate) &&
      !candidate.hasAttribute("disabled") &&
      candidate.getAttribute("aria-disabled") !== "true" &&
      !candidate.hidden &&
      candidate.closest("[hidden], [inert]") === null
    ) {
      candidate.focus();
      return;
    }
    const fallbackCandidates = root.querySelectorAll<HTMLElement>(
      'main button:not([disabled]), main a[href], main input:not([disabled]), main select:not([disabled]), main textarea:not([disabled]), main [tabindex]:not([tabindex="-1"]), button:not([disabled])',
    );
    for (const elCandidate of fallbackCandidates) {
      if (toastRegion.contains(elCandidate) || toastEl.contains(elCandidate)) continue;
      if (elCandidate.closest("[hidden], [inert]")) continue;
      elCandidate.focus();
      return;
    }
  };

  const syncToastTagAttr = (): void => {
    const activeTag = actionSlot.tag ?? infoSlot.tag;
    if (activeTag) {
      toastEl.dataset.toastTag = activeTag;
    } else {
      delete toastEl.dataset.toastTag;
    }
  };

  const syncContainerHide = (): void => {
    if (isAnyToastVisible()) return;
    toastEl.classList.remove("opacity-100", "translate-y-0");
    toastEl.classList.add("opacity-0", "translate-y-2");
    clearToastScrollOffset();
  };

  const dismissSlot = (slot: ToastSlotState, immediate: boolean, afterHide?: () => void): void => {
    const wasVisible = slot.visible;
    const closedTag = slot.tag;
    clearSlotTimeouts(slot);
    slot.visible = false;
    slot.persistAcrossNav = false;
    slot.persistent = false;
    slot.tag = null;
    slot.el.classList.remove("pointer-events-auto", "opacity-100", "translate-y-0");
    slot.el.classList.add("pointer-events-none", "opacity-0", "translate-y-2");
    syncToastTagAttr();
    const finishHide = (): void => {
      slot.el.hidden = true;
      slot.el.replaceChildren();
      slot.hideTimeout = null;
      if (isAnyToastVisible()) {
        syncToastScrollOffset();
      } else {
        safeHideToastPopover();
        toastRegion.hidden = true;
      }
      afterHide?.();
      if (wasVisible && !disposed && !slot.visible) {
        onIdle?.(closedTag);
      }
    };
    syncContainerHide();
    if (immediate) {
      finishHide();
      return;
    }
    slot.hideTimeout = window.setTimeout(finishHide, 200);
  };

  const dismissActionSlot = (userInitiated: boolean, immediate: boolean): void => {
    const shouldRestoreFocus = isFocusInsideActionToast();
    const focusTarget = actionPreviouslyFocusedEl;
    const onDismiss = userInitiated ? actionOnDismiss : null;
    actionOnDismiss = null;
    actionPreviouslyFocusedEl = null;
    dismissSlot(actionSlot, immediate, () => {
      if (shouldRestoreFocus) {
        restoreFocusAfterDismiss(focusTarget);
      }
      if (immediate) {
        onDismiss?.();
      }
    });
  };

  const dismissToast = (): void => {
    dismissSlot(infoSlot, true);
    dismissActionSlot(false, true);
  };

  const dismissToastByTag = (tag: string): void => {
    if (actionSlot.tag === tag) {
      dismissActionSlot(false, true);
    }
    if (infoSlot.tag === tag) {
      dismissSlot(infoSlot, true);
    }
  };

  const getActiveTag = (): string | null => actionSlot.tag ?? infoSlot.tag;

  const handleScreenUnmount = (): void => {
    if (infoSlot.visible && !infoSlot.persistent) {
      if (infoSlot.persistAcrossNav) {
        infoSlot.persistAcrossNav = false;
      } else {
        dismissSlot(infoSlot, true);
      }
    }
    if (actionSlot.visible && !actionSlot.persistent && !actionSlot.persistAcrossNav) {
      dismissActionSlot(false, true);
    }
  };

  const promoteToastContainer = (preserveActionFocus: boolean): void => {
    const { mountedInModal, reparented } = syncToastMountTarget();
    toastRegion.hidden = mountedInModal;
    if (typeof toastEl.showPopover === "function" && typeof toastEl.hidePopover === "function") {
      if (!(preserveActionFocus && isToastOpenInTopLayer() && !reparented)) {
        safeHideToastPopover();
        try {
          toastEl.showPopover();
          isToastPopoverOpen = true;
        } catch {
          // benign-catch: showPopover may fail when unsupported or toast is detached
          isToastPopoverOpen = false;
        }
      }
    }
    toastEl.classList.remove("opacity-0", "translate-y-2");
    toastEl.classList.add("opacity-100", "translate-y-0");
    if (!toastResizeObserver && typeof ResizeObserver === "function") {
      toastResizeObserver = new ResizeObserver(() => syncToastScrollOffset());
      toastResizeObserver.observe(toastEl);
    }
    syncToastScrollOffset(mountedInModal);
    if (typeof requestAnimationFrame === "function") {
      if (toastScrollOffsetRafId !== null) {
        globalThis.cancelAnimationFrame?.(toastScrollOffsetRafId);
      }
      toastScrollOffsetRafId = requestAnimationFrame(() => {
        toastScrollOffsetRafId = null;
        syncToastScrollOffset();
      });
    }
  };

  const activateSlot = (
    slot: ToastSlotState,
    opts: ToastOptions | undefined,
    durationMs: number,
    baseCls: string,
  ): void => {
    clearSlotTimeouts(slot);
    slot.visible = true;
    slot.persistAcrossNav = Boolean(opts?.persistAcrossNav);
    slot.persistent = Boolean(opts?.persistAcrossNav && durationMs === 0);
    slot.tag = opts?.tag ?? null;
    syncToastTagAttr();
    slot.el.hidden = false;
    slot.el.className = `${SHOWN_PILL_CLS} ${baseCls}`;
  };

  const showToast = (message: string, options?: ToastOptions): void => {
    if (disposed || !message) return;

    const action = options?.action;
    const durationMs = options?.durationMs ?? (action ? 0 : 3200);

    if (action) {
      if (doc?.activeElement instanceof HTMLElement && !toastEl.contains(doc.activeElement)) {
        actionPreviouslyFocusedEl = doc.activeElement;
      }

      actionOnDismiss = options?.onDismiss ?? null;
      activateSlot(actionSlot, options, durationMs, ACTION_PILL_BASE);
      const actionBtn = el(
        "button",
        {
          className: `min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs shrink-0 active:scale-95 disabled:opacity-60 disabled:cursor-wait disabled:hover:bg-amber-400/20 disabled:active:scale-100 transition inline-flex items-center justify-center whitespace-nowrap ${FOCUS_RING_CLS}`,
          attrs: {
            type: "button",
            ...(action.ariaLabel ? { "aria-label": action.ariaLabel } : {}),
            ...(action.disabled ? { disabled: true } : {}),
          },
          dataset: { toastAction: "true" },
          on: {
            click: () => {
              if (!action.disabled) action.onClick();
            },
          },
        },
        action.label,
      );
      const closeBtn = el(
        "button",
        {
          className: `min-h-[44px] min-w-[44px] shrink-0 rounded-full text-slate-300 hover:text-white hover:bg-white/10 active:scale-95 transition inline-flex items-center justify-center ${FOCUS_RING_CLS}`,
          attrs: {
            type: "button",
            "aria-label": options?.dismissAriaLabel ?? t("nav.dismissToastAria"),
          },
          dataset: { toastDismiss: "true" },
          on: {
            click: () => dismissActionSlot(true, true),
          },
        },
        icon(X, "w-4 h-4"),
      );
      const indicatorToneClass = options?.tone === "update" ? "bg-emerald-400" : "bg-rose-400";
      const activeEl =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const focusTarget =
        activeEl && actionToastInner.contains(activeEl)
          ? activeEl.closest("button[data-toast-action]")
            ? actionBtn
            : closeBtn
          : null;
      actionToastInner.replaceChildren(
        el(
          "span",
          { className: "flex items-center gap-2 min-w-[10rem] flex-1 text-start leading-snug" },
          el("span", {
            className: `w-2 h-2 rounded-full ${indicatorToneClass} shrink-0`,
            attrs: { "aria-hidden": "true" },
          }),
          el("span", { className: "min-w-0 break-words", text: message }),
        ),
        el(
          "span",
          { className: "inline-flex items-center gap-1.5 shrink-0 ms-auto" },
          actionBtn,
          closeBtn,
        ),
      );
      if (focusTarget) {
        focusFirstAvailable(focusTarget, closeBtn, actionPreviouslyFocusedEl);
      }
      announcePolite(message);
      promoteToastContainer(isFocusInsideActionToast());

      if (durationMs > 0) {
        actionSlot.timeout = window.setTimeout(() => {
          actionSlot.timeout = null;
          dismissActionSlot(false, false);
        }, durationMs);
      }
      return;
    }

    activateSlot(infoSlot, options, durationMs, INFO_PILL_BASE);
    infoToastInner.textContent = message;
    announcePolite(message);
    promoteToastContainer(isFocusInsideActionToast());

    if (durationMs > 0) {
      infoSlot.timeout = window.setTimeout(() => {
        infoSlot.timeout = null;
        dismissSlot(infoSlot, false);
      }, durationMs);
    }
  };

  const handleDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || ev.defaultPrevented || !actionSlot.visible) return;
    if (doc?.querySelector("dialog[open]")) return;
    if (!isFocusInsideActionToast() && doc?.querySelector("[data-kick-confirm-group]")) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    dismissActionSlot(true, true);
  };

  doc?.addEventListener("keydown", handleDocumentKeyDown);

  const dispose = (): void => {
    disposed = true;
    doc?.removeEventListener("keydown", handleDocumentKeyDown);
    dismissToast();
  };

  return {
    element: toastRegion,
    showToast,
    dismissToast,
    dismissToastByTag,
    getActiveTag,
    handleScreenUnmount,
    syncBottomOffset,
    dispose,
  };
}
