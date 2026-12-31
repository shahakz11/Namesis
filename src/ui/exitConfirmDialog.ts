/**
 * Eager core minimal accessible `<dialog>` shell and exit-room confirmation modal.
 *
 * Bundled in the initial entry graph so players can always open the exit
 * confirmation dialog and leave active Solo, Daily Challenge, or Party rooms
 * even when offline or after a stale deploy causes lazy chunks to fail.
 */

import { LogOut, TriangleAlert, X } from "lucide";
import { t } from "@/i18n";
import { mountAnnouncerScope } from "./announcer";
import { el, icon } from "./dom";

export interface ModalHandle {
  element: HTMLDialogElement;
  close: () => void;
}

export type DialogRole = "dialog" | "alertdialog";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const inertRefCounts = new WeakMap<HTMLElement, { count: number; hadInert: boolean }>();

export function getFocusableElements(root: HTMLElement): HTMLElement[] {
  const candidates = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const node of candidates) {
    if (node.hidden) continue;
    if (node.getAttribute("aria-hidden") === "true") continue;
    if (node.closest("[hidden], [inert]") !== null) continue;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") continue;
    }
    result.push(node);
  }
  return result;
}

export function trapFocusOnTab(ev: KeyboardEvent, dialogRoot: HTMLElement): void {
  if (ev.key !== "Tab") return;

  const focusables = getFocusableElements(dialogRoot);
  if (focusables.length === 0) {
    ev.preventDefault();
    dialogRoot.focus();
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!first || !last) {
    ev.preventDefault();
    dialogRoot.focus();
    return;
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  if (focusables.length === 1) {
    ev.preventDefault();
    first.focus();
    return;
  }

  if (ev.shiftKey) {
    if (!active || active === first || !dialogRoot.contains(active) || active === dialogRoot) {
      ev.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !dialogRoot.contains(active) || active === dialogRoot) {
    ev.preventDefault();
    first.focus();
  }
}

export function applyBackgroundInert(container: HTMLElement): () => void {
  const parent = container.parentElement;
  const targets: HTMLElement[] = [];

  if (parent && parent !== document.body) {
    for (const child of Array.from(parent.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child === container) continue;
      if (child.id === "toast-banner" || child.id === "toast-region") continue;
      if (child.getAttribute("aria-hidden") === "true") continue;
      targets.push(child);
    }
  }

  for (const target of targets) {
    const existing = inertRefCounts.get(target);
    if (existing) {
      existing.count += 1;
    } else {
      const hadInert = target.hasAttribute("inert") || Boolean(target.inert);
      inertRefCounts.set(target, { count: 1, hadInert });
      if (!hadInert) {
        target.setAttribute("inert", "");
        if ("inert" in target) {
          target.inert = true;
        }
      }
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const target of targets) {
      const existing = inertRefCounts.get(target);
      if (!existing) continue;
      existing.count -= 1;
      if (existing.count <= 0) {
        inertRefCounts.delete(target);
        if (!existing.hadInert) {
          target.removeAttribute("inert");
          if ("inert" in target) {
            target.inert = false;
          }
        }
      }
    }
  };
}

export function restoreDialogOverlays(dialog: HTMLDialogElement, container: HTMLElement): void {
  const hostedToast = dialog.querySelector<HTMLElement>("#toast-banner");
  if (hostedToast) {
    const toastRegion =
      container.parentElement?.querySelector<HTMLElement>("#toast-region") ?? null;
    if (toastRegion) {
      toastRegion.appendChild(hostedToast);
      if (hostedToast.classList.contains("opacity-100")) {
        toastRegion.hidden = false;
      }
    } else if (container.parentElement) {
      container.parentElement.insertBefore(hostedToast, container);
    }
  }
  const hostedErrorBanner = dialog.querySelector<HTMLElement>("#namesis-runtime-error-banner");
  if (hostedErrorBanner && document.body) {
    document.body.appendChild(hostedErrorBanner);
    if (typeof hostedErrorBanner.showPopover === "function") {
      try {
        hostedErrorBanner.showPopover();
        hostedErrorBanner.dataset.popoverOpen = "true";
      } catch {
        // benign-catch: ignore if popover is already open or unsupported
      }
    }
  }
}

interface MinimalAlertDialogConfig {
  id: string;
  titleId: string;
  titleText: string;
  titleIcon: HTMLElement;
  descriptionId: string;
  body: HTMLElement;
  footer: HTMLElement;
  closeLabel: string;
  onClose?: () => void;
}

function createMinimalAlertDialog(
  container: HTMLElement,
  config: MinimalAlertDialogConfig,
): ModalHandle {
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let closed = false;
  let unmountDialogAnnouncer: (() => void) | null = null;
  const releaseBackgroundInert = applyBackgroundInert(container);

  const close = (): void => {
    if (closed) return;
    closed = true;
    dialog.removeEventListener("cancel", onCancel);
    dialog.removeEventListener("close", onNativeClose);
    dialog.removeEventListener("click", onDialogClick);
    document.removeEventListener("keydown", onDocumentKeyDown);
    if (dialog.open && typeof dialog.close === "function") {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
    restoreDialogOverlays(dialog, container);
    unmountDialogAnnouncer?.();
    unmountDialogAnnouncer = null;
    dialog.remove();
    releaseBackgroundInert();
    if (
      previouslyFocused &&
      document.contains(previouslyFocused) &&
      !previouslyFocused.hidden &&
      previouslyFocused.closest("[hidden], [inert]") === null
    ) {
      previouslyFocused.focus();
    }
    config.onClose?.();
  };

  const onCancel = (ev: Event): void => {
    ev.preventDefault();
    close();
  };

  const onNativeClose = (): void => {
    if (!closed) close();
  };

  const onDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (!closed && !ev.defaultPrevented) {
      trapFocusOnTab(ev, dialog);
    }
  };

  const onDialogClick = (ev: MouseEvent): void => {
    if (ev.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      ev.clientX < rect.left ||
      ev.clientX > rect.right ||
      ev.clientY < rect.top ||
      ev.clientY > rect.bottom
    ) {
      close();
    }
  };

  const closeBtn = el(
    "button",
    {
      className:
        "shrink-0 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-slate-800/80 transition",
      attrs: {
        type: "button",
        "aria-label": config.closeLabel,
      },
      on: { click: close },
    },
    icon(X, "w-5 h-5"),
  );

  const header = el(
    "div",
    {
      className:
        "namesis-dialog-header shrink-0 flex items-center justify-between gap-3 pb-4 border-b border-slate-700/60",
    },
    el(
      "div",
      { className: "flex items-center gap-2.5 min-w-0" },
      config.titleIcon,
      el("h2", {
        id: config.titleId,
        className: "text-xl sm:text-2xl font-black text-white leading-tight break-words",
        text: config.titleText,
      }),
    ),
    closeBtn,
  );

  const scrollWrapper = el(
    "div",
    {
      className: "namesis-dialog-scroll-wrapper relative flex-1 min-h-0 flex flex-col",
      attrs: { "data-scroll-fade": "false" },
    },
    el(
      "div",
      {
        className:
          "namesis-dialog-scroll-body flex-1 min-h-0 overflow-y-auto py-4 rounded-xl focus-visible:outline-2 focus-visible:outline-amber-400 focus-visible:-outline-offset-2",
        attrs: {
          role: "region",
          "aria-labelledby": config.titleId,
        },
      },
      config.body,
    ),
    el("div", {
      className: "namesis-dialog-scroll-fade",
      attrs: { "aria-hidden": "true" },
    }),
  );

  const dialog = el(
    "dialog",
    {
      id: config.id,
      className:
        "namesis-dialog namesis-dialog-max-h glass-card-highlight w-[calc(100%-0.5rem)] sm:w-[calc(100%-2rem)] max-w-md rounded-3xl px-2.5 py-5 sm:p-6 shadow-2xl flex flex-col overflow-hidden text-slate-50",
      attrs: {
        role: "alertdialog",
        "aria-modal": "true",
        "aria-labelledby": config.titleId,
        "aria-describedby": config.descriptionId,
      },
    },
    header,
    scrollWrapper,
    el(
      "div",
      { className: "namesis-dialog-footer shrink-0 pt-3 border-t border-slate-700/60" },
      config.footer,
    ),
  );

  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("close", onNativeClose);
  dialog.addEventListener("click", onDialogClick);
  document.addEventListener("keydown", onDocumentKeyDown);

  container.appendChild(dialog);
  unmountDialogAnnouncer = mountAnnouncerScope(header, "dialog");
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  closeBtn.focus();

  return { element: dialog, close };
}

/**
 * Opens an accessible exit-room confirmation dialog.
 */
export function openExitConfirmModal(
  container: HTMLElement,
  options: {
    isHost: boolean;
    soloMode?: boolean;
    willTransferHost?: boolean;
    onConfirm: () => void;
    onCancel?: () => void;
  },
): ModalHandle {
  const isSolo = Boolean(options.soloMode);
  const willTransfer = options.isHost && !isSolo && Boolean(options.willTransferHost);
  const message = isSolo
    ? t("modals.exit.soloDesc")
    : willTransfer
      ? t("modals.exit.hostTransferDesc")
      : options.isHost
        ? t("modals.exit.hostDesc")
        : t("modals.exit.guestDesc");

  const confirmText = isSolo
    ? t("modals.exit.confirmSolo")
    : willTransfer
      ? t("modals.exit.confirmHostTransfer")
      : options.isHost
        ? t("modals.exit.confirmHost")
        : t("modals.exit.confirmGuest");
  const titleText = isSolo
    ? t("modals.exit.titleSolo")
    : willTransfer
      ? t("modals.exit.titleHostTransfer")
      : options.isHost
        ? t("modals.exit.titleHost")
        : t("modals.exit.titleGuest");

  const body = el(
    "p",
    { id: "modal-exit-confirm-desc", className: "text-slate-200 text-base leading-relaxed" },
    message,
  );

  let handle!: ModalHandle;

  const cancelBtn = el("button", {
    className:
      "flex-1 min-h-[48px] rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold px-4 transition",
    text: t("modals.exit.stay"),
    attrs: { type: "button" },
    on: { click: () => handle.close() },
  });

  const confirmBtn = el(
    "button",
    {
      className:
        "flex-1 min-h-[48px] rounded-2xl btn-action-danger text-white font-bold px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button", id: "btn-confirm-exit" },
      on: {
        click: () => {
          handle.close();
          options.onConfirm();
        },
      },
    },
    icon(LogOut, "w-4 h-4 rtl:scale-x-[-1]"),
    el("span", { text: confirmText }),
  );

  handle = createMinimalAlertDialog(container, {
    id: "modal-exit-confirm",
    titleId: "modal-exit-confirm-title",
    titleText,
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-rose-500/20 text-rose-300 flex items-center justify-center shrink-0",
      },
      icon(TriangleAlert, "w-5 h-5"),
    ),
    descriptionId: "modal-exit-confirm-desc",
    body,
    footer: el("div", { className: "flex flex-col sm:flex-row gap-2.5" }, cancelBtn, confirmBtn),
    closeLabel: t("modals.exit.closeAria"),
    onClose: options.onCancel,
  });

  return handle;
}
