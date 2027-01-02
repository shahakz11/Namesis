/**
 * Shared accessible native `<dialog>` shell used by all modal dialogs and overlays.
 *
 * Opened via `showModal()` for top-layer rendering, built-in background inertness,
 * focus containment, `aria-labelledby` / `aria-describedby`, `cancel` event
 * interception, backdrop bounds dismissal, >=44px close buttons, scroll-fade
 * affordance, and focus restoration on close.
 */

import { ShieldCheck, X } from "lucide";
import { t } from "@/i18n";
import { mountAnnouncerScope } from "../announcer";
import {
  getTopOpenDialog,
  isTopOpenDialog,
  registerOpenDialog,
  unregisterOpenDialog,
} from "../dialogStack";
import { type DomChild, el, icon, isElementFocusable } from "../dom";
import { getFocusableElements, trapFocusOnTab } from "../focusTrap";

export interface ModalHandle {
  element: HTMLDialogElement;
  close: () => void;
}

type DialogRole = "dialog" | "alertdialog";

const inertRefCounts = new WeakMap<HTMLElement, { count: number; hadInert: boolean }>();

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
  const stackTop = getTopOpenDialog();
  const nextDialog = stackTop && stackTop !== dialog ? stackTop : null;

  const hostedToast = dialog.querySelector<HTMLElement>("#toast-banner");
  if (hostedToast) {
    const isVisibleToast = hostedToast.classList.contains("opacity-100");
    if (nextDialog) {
      nextDialog.appendChild(hostedToast);
      if (isVisibleToast && typeof hostedToast.showPopover === "function") {
        try {
          hostedToast.showPopover();
        } catch {
          // benign-catch: ignore if popover is already open or unsupported
        }
      }
    } else {
      const toastRegion =
        container.parentElement?.querySelector<HTMLElement>("#toast-region") ?? null;
      if (toastRegion) {
        toastRegion.appendChild(hostedToast);
        if (isVisibleToast) {
          toastRegion.hidden = false;
        }
      } else if (container.parentElement) {
        container.parentElement.insertBefore(hostedToast, container);
      }
    }
  }
  const hostedErrorBanner = dialog.querySelector<HTMLElement>("#namesis-runtime-error-banner");
  const errorBannerHost = nextDialog ?? document.body;
  if (hostedErrorBanner && errorBannerHost) {
    errorBannerHost.appendChild(hostedErrorBanner);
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

interface DialogConfig {
  id: string;
  role?: DialogRole;
  titleId: string;
  titleText?: string;
  titleContent?: readonly DomChild[];
  titleIcon: HTMLElement;
  descriptionId?: string;
  headerSubbar?: HTMLElement;
  pinnedControls?: readonly HTMLElement[];
  body: HTMLElement;
  footer?: HTMLElement;
  closeLabel?: string;
  dismissible?: boolean;
  centered?: boolean;
  maxWidthClass?: string;
  initialFocus?: HTMLElement | (() => HTMLElement | null);
  onClose?: () => void;
}

export function createAccessibleDialog(container: HTMLElement, config: DialogConfig): ModalHandle {
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismissible = config.dismissible !== false;
  const role: DialogRole = config.role ?? "dialog";

  let closed = false;
  let unmountDialogAnnouncer: (() => void) | null = null;
  let scrollWrapper: HTMLElement | null = null;
  let scrollBody: HTMLElement | null = null;
  let fadeRafId: number | null = null;
  let lastHasOverflow = false;
  let lastShowFade = false;
  const releaseBackgroundInert = applyBackgroundInert(container);

  const updateScrollFade = (): void => {
    if (closed || !scrollBody || !scrollWrapper) return;
    const { scrollHeight, clientHeight, scrollTop } = scrollBody;
    const hasOverflow = scrollHeight > clientHeight;
    const showFade = hasOverflow && scrollHeight - scrollTop - clientHeight > 2;

    if (hasOverflow !== lastHasOverflow) {
      lastHasOverflow = hasOverflow;
      if (hasOverflow) {
        scrollBody.setAttribute("tabindex", "0");
      } else {
        const hadFocus = document.activeElement === scrollBody;
        scrollBody.removeAttribute("tabindex");
        if (hadFocus) {
          const fallbackTarget = getFocusableElements(dialog)[0] ?? closeBtn ?? dialog;
          fallbackTarget.focus();
        }
      }
    }

    if (showFade !== lastShowFade) {
      lastShowFade = showFade;
      scrollWrapper.dataset.scrollFade = showFade ? "true" : "false";
    }
  };

  const scheduleScrollFadeUpdate = (): void => {
    if (closed || fadeRafId !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      fadeRafId = window.requestAnimationFrame(() => {
        fadeRafId = null;
        updateScrollFade();
      });
    } else {
      updateScrollFade();
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    dialog.removeEventListener("cancel", onCancel);
    dialog.removeEventListener("close", onNativeClose);
    dialog.removeEventListener("click", onDialogClick);
    document.removeEventListener("keydown", onDocumentKeyDown);
    if (scrollBody) {
      scrollBody.removeEventListener("scroll", scheduleScrollFadeUpdate);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", scheduleScrollFadeUpdate);
        if (fadeRafId !== null) {
          if (typeof window.cancelAnimationFrame === "function") {
            window.cancelAnimationFrame(fadeRafId);
          }
          fadeRafId = null;
        }
      }
    }
    if (dialog.open && typeof dialog.close === "function") {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
    unregisterOpenDialog(dialog);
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
    if (dismissible) {
      close();
    }
  };

  const onNativeClose = (): void => {
    if (!closed) {
      close();
    }
  };

  const onDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (closed || ev.defaultPrevented || !isTopOpenDialog(dialog)) return;
    trapFocusOnTab(ev, dialog);
  };

  const onDialogClick = (ev: MouseEvent): void => {
    if (!dismissible || ev.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const clickedOutside =
      ev.clientX < rect.left ||
      ev.clientX > rect.right ||
      ev.clientY < rect.top ||
      ev.clientY > rect.bottom;
    if (clickedOutside) {
      close();
    }
  };

  let closeBtn: HTMLButtonElement | null = null;
  let dialogContent: HTMLElement[];

  const createTitleHeading = (className: string): HTMLHeadingElement =>
    config.titleContent
      ? el("h2", { id: config.titleId, className }, ...config.titleContent)
      : el("h2", {
          id: config.titleId,
          className,
          text: config.titleText ?? "",
        });

  if (config.centered) {
    dialogContent = [
      el(
        "div",
        { className: "text-center space-y-4 overflow-y-auto min-h-0" },
        config.titleIcon,
        createTitleHeading("text-xl font-black text-white leading-tight break-words"),
        config.body,
        config.footer ?? null,
      ),
    ];
  } else {
    if (dismissible) {
      closeBtn = el(
        "button",
        {
          className:
            "namesis-dialog-close-btn shrink-0 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-slate-800/80 transition",
          attrs: {
            type: "button",
            "aria-label": config.closeLabel ?? t("modals.close"),
          },
          on: { click: close },
        },
        icon(X, "w-5 h-5"),
      );
    }

    const header = config.headerSubbar
      ? el(
          "div",
          {
            className:
              "namesis-dialog-header namesis-dialog-header--with-subbar shrink-0 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 pb-2.5 sm:pb-3 border-b border-slate-700/60",
          },
          el(
            "div",
            {
              className:
                "namesis-dialog-header-title flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1",
            },
            config.titleIcon,
            createTitleHeading(
              "text-base sm:text-2xl font-black text-white leading-tight break-words",
            ),
          ),
          closeBtn,
          el("div", { className: "namesis-dialog-header-subbar w-full" }, config.headerSubbar),
        )
      : el(
          "div",
          {
            className:
              "namesis-dialog-header shrink-0 flex items-center justify-between gap-3 pb-4 border-b border-slate-700/60",
          },
          el(
            "div",
            { className: "flex items-center gap-2.5 min-w-0" },
            config.titleIcon,
            createTitleHeading(
              "text-xl sm:text-2xl font-black text-white leading-tight break-words",
            ),
          ),
          closeBtn,
        );

    scrollBody = el(
      "div",
      {
        className:
          "namesis-dialog-scroll-body flex-1 min-h-0 overflow-y-auto py-3 sm:py-4 rounded-xl focus-visible:outline-2 focus-visible:outline-amber-400 focus-visible:-outline-offset-2",
        attrs: {
          role: "region",
          "aria-labelledby": config.titleId,
        },
      },
      config.body,
    );

    const scrollFade = el("div", {
      className: "namesis-dialog-scroll-fade",
      attrs: { "aria-hidden": "true" },
    });

    scrollWrapper = el(
      "div",
      {
        className: "namesis-dialog-scroll-wrapper relative flex-1 min-h-0 flex flex-col",
        attrs: { "data-scroll-fade": "false" },
      },
      scrollBody,
      scrollFade,
    );

    dialogContent = [
      header,
      ...(config.pinnedControls ?? []),
      scrollWrapper,
      ...(config.footer
        ? [
            el(
              "div",
              {
                className:
                  "namesis-dialog-footer shrink-0 pt-2.5 sm:pt-3 border-t border-slate-700/60",
              },
              config.footer,
            ),
          ]
        : []),
    ];
  }

  const dialog = el(
    "dialog",
    {
      id: config.id,
      className: `namesis-dialog namesis-dialog-max-h namesis-dialog-surface w-[calc(100%-0.5rem)] sm:w-[calc(100%-2rem)] ${config.maxWidthClass ?? "max-w-lg"} rounded-3xl ${config.centered ? "p-6" : "px-2.5 py-3.5 sm:p-6"} shadow-2xl flex flex-col overflow-hidden text-slate-50`,
      attrs: {
        role,
        tabindex: "-1",
        "aria-modal": "true",
        "aria-labelledby": config.titleId,
        "aria-describedby": config.descriptionId,
      },
    },
    ...dialogContent,
  );

  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("close", onNativeClose);
  dialog.addEventListener("click", onDialogClick);
  document.addEventListener("keydown", onDocumentKeyDown);

  container.appendChild(dialog);
  unmountDialogAnnouncer = mountAnnouncerScope(dialogContent[0] ?? dialog, "dialog");
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  registerOpenDialog(dialog);

  if (scrollBody) {
    scrollBody.addEventListener("scroll", scheduleScrollFadeUpdate, { passive: true });
    if (typeof window !== "undefined") {
      window.addEventListener("resize", scheduleScrollFadeUpdate, { passive: true });
    }
    updateScrollFade();
    scheduleScrollFadeUpdate();
  }

  // Move focus cleanly to the intended initial control
  const explicitTarget =
    typeof config.initialFocus === "function" ? config.initialFocus() : config.initialFocus;
  const focusTarget =
    explicitTarget && isElementFocusable(explicitTarget) && dialog.contains(explicitTarget)
      ? explicitTarget
      : (getFocusableElements(dialog)[0] ??
        (closeBtn && isElementFocusable(closeBtn) ? closeBtn : null) ??
        dialog);
  focusTarget.focus();

  return { element: dialog, close };
}

export function createFooterWithPrivacyButton(
  primaryNode: HTMLElement,
  buttonId: string,
  onOpenPrivacyNotice?: () => void,
  variant: "default" | "compact" = "default",
): HTMLElement {
  if (!onOpenPrivacyNotice) return primaryNode;
  const isCompact = variant === "compact";
  return el(
    "div",
    { className: isCompact ? "flex flex-col items-center gap-1" : "flex flex-col gap-1.5" },
    primaryNode,
    el(
      "button",
      {
        id: buttonId,
        className: `min-h-[44px] min-w-[44px] px-3 py-1.5 rounded-xl text-slate-300 hover:text-white ${isCompact ? "hover:bg-white/10 text-xs" : "hover:bg-slate-800/70 text-xs sm:text-sm"} font-medium inline-flex items-center justify-center gap-1.5 transition self-center`,
        attrs: { type: "button" },
        on: { click: onOpenPrivacyNotice },
      },
      icon(ShieldCheck, "w-4 h-4 text-emerald-300 shrink-0"),
      el("span", { text: t("nav.privacy") }),
    ),
  );
}
