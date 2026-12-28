/**
 * Accessible modals & overlays:
 * - "איך משחקים?" (How to Play) modal
 * - Exit room confirmation modal
 * - Host reconnecting overlay
 *
 * All dialogs use native `<dialog>` opened via `showModal()` for top-layer rendering,
 * built-in background inertness, focus containment, `aria-labelledby` / `aria-describedby`,
 * `cancel` event interception, backdrop bounds dismissal, >=44px close buttons,
 * and focus restoration on close.
 */

import {
  Calendar,
  CircleHelp,
  Clock,
  Flame,
  LoaderCircle,
  LogOut,
  QrCode,
  RefreshCw,
  Share2,
  Sparkles,
  TriangleAlert,
  Trophy,
  X,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getLoadedNamesDb } from "@/data/namesMeta";
import {
  type CountryCalibrationInput,
  formatDailyCountdown,
  formatDailyShareSummary,
  getCountryCalibration,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
} from "@/engine";
import type { DailyChallengeDeepLink, DailyChallengeResult } from "@/network";
import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import { announceAssertive, announcePolite, mountAnnouncerScope } from "./announcer";
import { createDailyChallengeComparisonCard } from "./components/dailyChallengeComparison";
import { createDailyRarityGrid } from "./components/dailyRarityGrid";
import { createInvitePanel } from "./components/invitePanel";
import { copyToClipboard, type DomChild, el, formatNumber, icon, isShareAbortError } from "./dom";

export interface ModalHandle {
  element: HTMLDialogElement;
  close: () => void;
}

export type DialogRole = "dialog" | "alertdialog";

interface DialogConfig {
  id: string;
  role?: DialogRole;
  titleId: string;
  titleText?: string;
  titleContent?: readonly DomChild[];
  titleIcon: HTMLElement;
  descriptionId?: string;
  body: HTMLElement;
  footer?: HTMLElement;
  closeLabel?: string;
  dismissible?: boolean;
  centered?: boolean;
  maxWidthClass?: string;
  initialFocus?: HTMLElement | (() => HTMLElement | null);
  onClose?: () => void;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const inertRefCounts = new WeakMap<HTMLElement, { count: number; hadInert: boolean }>();

function getFocusableElements(root: HTMLElement): HTMLElement[] {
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

function trapFocusOnTab(ev: KeyboardEvent, dialogRoot: HTMLElement): void {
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

function applyBackgroundInert(container: HTMLElement): () => void {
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

function createAccessibleDialog(container: HTMLElement, config: DialogConfig): ModalHandle {
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dismissible = config.dismissible !== false;
  const role: DialogRole = config.role ?? "dialog";

  let closed = false;
  let unmountDialogAnnouncer: (() => void) | null = null;
  let scrollWrapper: HTMLElement | null = null;
  let scrollBody: HTMLElement | null = null;
  let fadeRafId: number | null = null;
  const releaseBackgroundInert = applyBackgroundInert(container);

  const updateScrollFade = (): void => {
    if (closed || !scrollBody || !scrollWrapper) return;
    const hasOverflow = scrollBody.scrollHeight > scrollBody.clientHeight;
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
    const remainingScroll =
      scrollBody.scrollHeight - scrollBody.scrollTop - scrollBody.clientHeight;
    const showFade = hasOverflow && remainingScroll > 2;
    scrollWrapper.dataset.scrollFade = showFade ? "true" : "false";
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    dialog.removeEventListener("cancel", onCancel);
    dialog.removeEventListener("close", onNativeClose);
    dialog.removeEventListener("click", onDialogClick);
    document.removeEventListener("keydown", onDocumentKeyDown);
    if (scrollBody) {
      scrollBody.removeEventListener("scroll", updateScrollFade);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", updateScrollFade);
        if (fadeRafId !== null && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(fadeRafId);
          fadeRafId = null;
        }
      }
    }
    if (dialog.open && typeof dialog.close === "function") {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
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
          // Ignore if already open or unsupported
        }
      }
    }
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
    if (closed || ev.defaultPrevented) return;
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
            "shrink-0 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-slate-800/80 transition",
          attrs: {
            type: "button",
            "aria-label": config.closeLabel ?? "סגירה",
          },
          on: { click: close },
        },
        icon(X, "w-5 h-5"),
      );
    }

    const header = el(
      "div",
      {
        className:
          "shrink-0 flex items-center justify-between gap-3 pb-4 border-b border-slate-700/60",
      },
      el(
        "div",
        { className: "flex items-center gap-2.5 min-w-0" },
        config.titleIcon,
        createTitleHeading("text-xl sm:text-2xl font-black text-white leading-tight break-words"),
      ),
      closeBtn,
    );

    scrollBody = el(
      "div",
      {
        className:
          "flex-1 min-h-0 overflow-y-auto py-4 rounded-xl focus-visible:outline-2 focus-visible:outline-amber-400 focus-visible:-outline-offset-2",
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
        className: "relative flex-1 min-h-0 flex flex-col",
        attrs: { "data-scroll-fade": "false" },
      },
      scrollBody,
      scrollFade,
    );

    dialogContent = [
      header,
      scrollWrapper,
      ...(config.footer
        ? [el("div", { className: "shrink-0 pt-3 border-t border-slate-700/60" }, config.footer)]
        : []),
    ];
  }

  const dialog = el(
    "dialog",
    {
      id: config.id,
      className: `namesis-dialog namesis-dialog-max-h glass-card-highlight w-[calc(100%-2rem)] ${config.maxWidthClass ?? "max-w-lg"} rounded-3xl ${config.centered ? "p-6" : "p-5 sm:p-6"} shadow-2xl flex flex-col overflow-hidden text-slate-50`,
      attrs: {
        role,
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

  if (scrollBody) {
    scrollBody.addEventListener("scroll", updateScrollFade, { passive: true });
    if (typeof window !== "undefined") {
      window.addEventListener("resize", updateScrollFade, { passive: true });
    }
    updateScrollFade();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      fadeRafId = window.requestAnimationFrame(() => {
        fadeRafId = null;
        updateScrollFade();
      });
    }
  }

  // Move focus cleanly to the intended initial control
  const explicitTarget =
    typeof config.initialFocus === "function" ? config.initialFocus() : config.initialFocus;
  const focusTarget = explicitTarget ?? closeBtn ?? dialog;
  focusTarget.focus();

  return { element: dialog, close };
}

/**
 * Opens the "איך משחקים ב-Namesis?" rules modal per docs/GAME_SPEC.md §7.2.
 */
export function openHowToPlayModal(
  container: HTMLElement,
  onClose?: () => void,
  calibration?: CountryCalibrationInput,
): ModalHandle {
  const cal = getCountryCalibration(calibration);
  const countryMeta = getCountryMeta(cal.country);
  const steps: ReadonlyArray<{ num: string; title: string; desc: string }> = [
    {
      num: "1",
      title: "פותחים חדר ומצטרפים",
      desc: "המארח פותח חדר ומציג קוד QR לטלפונים — או שמשחקים לבד מול בוטים חכמים בלחיצה אחת.",
    },
    {
      num: "2",
      title: "חושבים על שם נדיר",
      desc: countryMeta.howToPlay.step2Desc,
    },
    {
      num: "3",
      title: "נזהרים מכפילויות 💥",
      desc: "בחרתם אותו שם כמו שחקן אחר? טלפתיה! שניכם נפסלים ומקבלים 0 נקודות בסיבוב הזה.",
    },
    {
      num: "4",
      title: "אוספים נקודות ויהלומים 💎",
      desc: `מקום 1 מקבל 100 נק׳, מקום 2 מקבל 70, מקום 3 מקבל 50 וכל שם תקף 25. שם עם פחות מ-${cal.ultraRareThreshold} אנשים ${countryMeta.inCountryPhrase} מזכה בבונוס ייחודיות +${cal.ultraRareBonusPoints} 💎!`,
    },
  ];

  const stepsList = el(
    "ol",
    { className: "space-y-2" },
    ...steps.map((step) =>
      el(
        "li",
        {
          className:
            "flex items-start gap-3 rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3 py-2.5",
        },
        el("span", {
          className:
            "shrink-0 w-7 h-7 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 font-black text-sm flex items-center justify-center mt-0.5",
          text: step.num,
        }),
        el(
          "div",
          { className: "space-y-0.5 min-w-0" },
          el("div", { className: "font-bold text-white text-base", text: step.title }),
          el("p", { className: "text-sm text-slate-300 leading-snug", text: step.desc }),
        ),
      ),
    ),
  );

  const loadedNamesDb = countryMeta.code === "IL" ? getLoadedNamesDb() : null;
  const examples = countryMeta.howToPlay.examples.map((ex) => ({
    name: ex.name,
    detail: `${formatNumber(loadedNamesDb?.[ex.name] ?? ex.fallbackCount)} אנשים`,
    badge: ex.badge,
    tone: ex.tone,
    dir: ex.dir,
  }));

  const exampleStrip = el(
    "div",
    { className: "mt-2.5 rounded-2xl bg-slate-950/60 border border-slate-700/60 p-3 space-y-2" },
    el(
      "div",
      { className: "flex items-center gap-1.5 text-xs font-bold text-amber-300" },
      icon(Sparkles, "w-4 h-4"),
      el("span", { text: countryMeta.howToPlay.exampleHeading }),
    ),
    el(
      "div",
      { className: "grid grid-cols-1 sm:grid-cols-3 gap-2" },
      ...examples.map((ex) =>
        el(
          "div",
          { className: `rounded-xl border p-2 text-center space-y-0.5 ${ex.tone}` },
          el("div", {
            className: "font-black text-base text-white",
            text: ex.name,
            attrs: { dir: ex.dir },
          }),
          el("div", { className: "text-xs opacity-90", text: ex.detail }),
          el("div", { className: "text-xs font-bold", text: ex.badge }),
        ),
      ),
    ),
  );

  const body = el("div", {}, stepsList, exampleStrip);

  let handle!: ModalHandle;
  const okBtn = el("button", {
    className:
      "w-full min-h-[48px] rounded-2xl btn-primary-glow text-white font-bold text-base px-5",
    text: "הבנתי, בואו נשחק!",
    attrs: { type: "button" },
    on: { click: () => handle.close() },
  });

  handle = createAccessibleDialog(container, {
    id: "modal-how-to-play",
    titleId: "modal-how-to-play-title",
    titleContent: ["איך משחקים ב-", el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" }), "?"],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(CircleHelp, "w-5 h-5"),
    ),
    body,
    footer: okBtn,
    closeLabel: "סגירת חלון ההסבר",
    maxWidthClass: "max-w-xl",
    onClose,
  });

  return handle;
}

/**
 * Opens an accessible exit-room confirmation dialog.
 */
export function openExitConfirmModal(
  container: HTMLElement,
  options: {
    isHost: boolean;
    soloMode?: boolean;
    onConfirm: () => void;
    onCancel?: () => void;
  },
): ModalHandle {
  const isSolo = Boolean(options.soloMode);
  const message = isSolo
    ? "יציאה עכשיו תסיים את המשחק הנוכחי ותחזיר אותך למסך הבית. ההתקדמות במשחק תאבד."
    : options.isHost
      ? "יציאה תסגור את החדר ותנתק את כל השחקנים המחוברים. בטוחים שתרצו לצאת?"
      : "בטוחים שתרצו לעזוב את החדר ולחזור למסך הבית?";

  const confirmText = isSolo ? "יציאה למסך הבית" : options.isHost ? "סגירת החדר" : "עזיבת החדר";
  const titleText = isSolo ? "יציאה מהמשחק?" : options.isHost ? "סגירת החדר?" : "עזיבת המשחק?";

  const body = el(
    "p",
    { id: "modal-exit-confirm-desc", className: "text-slate-200 text-base leading-relaxed" },
    message,
  );

  let handle!: ModalHandle;

  const cancelBtn = el("button", {
    className:
      "flex-1 min-h-[48px] rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold px-4 transition",
    text: "הישאר במשחק",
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

  handle = createAccessibleDialog(container, {
    id: "modal-exit-confirm",
    role: "alertdialog",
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
    closeLabel: "ביטול וסגירת חלון",
    maxWidthClass: "max-w-md",
    onClose: options.onCancel,
  });

  return handle;
}

export interface RoomInviteModalHandle extends ModalHandle {
  updateLockState: (isLocked: boolean) => void;
  updateSpectatorsAllowed: (allowSpectators: boolean) => void;
}

/**
 * Opens an accessible mid-game room invite dialog with room code, QR code,
 * localhost warning, copy link, share actions, and host-only room lock & spectator toggles.
 */
export function openRoomInviteModal(
  container: HTMLElement,
  options: {
    roomCode: string;
    baseUrl: string;
    onNotify: (message: string) => void;
    canToggleLock?: boolean;
    isLocked?: boolean;
    onToggleLock?: () => void;
    canToggleSpectators?: boolean;
    allowSpectators?: boolean;
    onToggleSpectators?: () => void;
    onClose?: () => void;
  },
): RoomInviteModalHandle {
  const invitePanel = createInvitePanel({
    roomCode: options.roomCode,
    baseUrl: options.baseUrl,
    onNotify: options.onNotify,
    canToggleLock: options.canToggleLock,
    isLocked: options.isLocked,
    onToggleLock: options.onToggleLock,
    canToggleSpectators: options.canToggleSpectators,
    allowSpectators: options.allowSpectators,
    onToggleSpectators: options.onToggleSpectators,
    ids: {
      roomCode: "modal-invite-room-code",
      copyCodeBtn: "btn-modal-copy-code",
      qrImg: "modal-invite-qr-img",
      qrPlaceholder: "modal-invite-qr-placeholder",
      localWarning: "modal-invite-local-warning",
      copyLinkBtn: "btn-modal-copy-invite",
      shareLinkBtn: "btn-modal-share-invite",
      lockToggleBtn: "btn-modal-room-lock",
      spectatorsToggleBtn: "btn-modal-allow-spectators",
    },
  });

  const subtitle = el("p", {
    className: "text-xs sm:text-sm text-slate-300 text-center leading-relaxed",
    text: options.isLocked
      ? "החדר נעול להצטרפויות חדשות — שחקנים קיימים עדיין יכולים להתחבר מחדש."
      : "שחקנים חדשים יכולים לסרוק או לפתוח את הקישור ולהצטרף גם באמצע המשחק.",
  });

  const body = el(
    "div",
    { className: "flex flex-col items-center gap-4" },
    subtitle,
    invitePanel.element,
  );

  const dialog = createAccessibleDialog(container, {
    id: "modal-room-invite",
    titleId: "modal-room-invite-title",
    titleText: "הזמנת שחקנים לחדר",
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(QrCode, "w-5 h-5"),
    ),
    body,
    closeLabel: "סגירת חלון ההזמנה",
    maxWidthClass: "max-w-md",
    onClose: () => {
      invitePanel.dispose();
      options.onClose?.();
    },
  });

  return {
    ...dialog,
    updateLockState: (isLocked: boolean) => {
      invitePanel.update(options.roomCode, options.baseUrl, isLocked);
      subtitle.textContent = isLocked
        ? "החדר נעול להצטרפויות חדשות — שחקנים קיימים עדיין יכולים להתחבר מחדש."
        : "שחקנים חדשים יכולים לסרוק או לפתוח את הקישור ולהצטרף גם באמצע המשחק.";
    },
    updateSpectatorsAllowed: (allowSpectators: boolean) => {
      invitePanel.update(options.roomCode, options.baseUrl, undefined, allowSpectators);
    },
  };
}

export interface HostReconnectOverlayState {
  status: "reconnecting" | "offline";
  attempt?: number;
  maxAttempts?: number;
  reason?: "connection_lost" | "room_closed" | null;
}

export interface HostReconnectOverlayOptions {
  onReturnHome: () => void;
  onRetry?: () => void;
  initialState?: HostReconnectOverlayState;
}

export interface HostReconnectOverlayHandle extends ModalHandle {
  update: (state: HostReconnectOverlayState) => void;
}

/**
 * Renders a state-driven Host Reconnecting / Offline recovery alert dialog for remote players
 * with focus containment, background inertness, and focus restoration on close.
 * Supports two distinct visual states:
 * - `reconnecting`: spinning loader with live attempt progress
 * - `offline`: static rose warning icon, clear Hebrew status copy, primary Retry button, and Return Home button
 */
export function createHostReconnectingOverlay(
  container: HTMLElement,
  optionsOrReturnHome: (() => void) | HostReconnectOverlayOptions,
): HostReconnectOverlayHandle {
  const options: HostReconnectOverlayOptions =
    typeof optionsOrReturnHome === "function"
      ? { onReturnHome: optionsOrReturnHome }
      : optionsOrReturnHome;

  const initialState: HostReconnectOverlayState = options.initialState ?? {
    status: "reconnecting",
  };

  const titleIcon = el("div", {
    id: "overlay-reconnecting-icon",
    className:
      "w-14 h-14 mx-auto rounded-2xl bg-amber-400/20 border border-amber-400/40 text-amber-300 flex items-center justify-center",
  });

  const progressBadge = el("div", {
    id: "overlay-reconnecting-progress",
    className:
      "inline-flex items-center justify-center rounded-full bg-amber-400/15 border border-amber-400/35 px-3 py-1 text-xs font-bold text-amber-200 tabular-nums",
    attrs: { hidden: true },
  });

  const description = el("p", {
    id: "overlay-reconnecting-desc",
    className: "text-sm text-slate-300/90 leading-relaxed px-1",
  });

  const body = el("div", { className: "space-y-3" }, progressBadge, description);

  const retryBtn = el(
    "button",
    {
      id: "btn-reconnect-retry",
      className:
        "w-full min-h-[48px] rounded-xl btn-primary-glow text-white font-bold text-base px-4 py-3 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: () => {
          options.onRetry?.();
        },
      },
    },
    icon(RefreshCw, "w-4 h-4 shrink-0"),
    el("span", { text: "נסו להתחבר מחדש" }),
  );

  const returnHomeBtn = el("button", {
    id: "btn-reconnect-return-home",
    className:
      "w-full min-h-[48px] rounded-xl bg-slate-800/80 hover:bg-slate-800 border border-white/10 text-white font-bold text-sm px-4 py-3 inline-flex items-center justify-center transition",
    text: "חזרה למסך הבית",
    attrs: { type: "button" },
    on: { click: options.onReturnHome },
  });

  const footer = el("div", { className: "w-full flex flex-col gap-3 pt-2" });

  const handle = createAccessibleDialog(container, {
    id: "overlay-host-reconnecting",
    role: "alertdialog",
    titleId: "overlay-reconnecting-title",
    titleText: "מנסה להתחבר מחדש...",
    titleIcon,
    descriptionId: "overlay-reconnecting-desc",
    body,
    footer,
    dismissible: false,
    centered: true,
    maxWidthClass: "max-w-[342px]",
    initialFocus: () =>
      initialState.status === "offline" && options.onRetry ? retryBtn : returnHomeBtn,
  });

  const titleEl = handle.element.querySelector<HTMLElement>("#overlay-reconnecting-title");
  let lastAnnouncementKey = "";

  const getAnnouncementKey = (state: HostReconnectOverlayState): string =>
    `${state.status}|${state.reason ?? ""}|${state.attempt ?? ""}|${state.maxAttempts ?? ""}`;

  const applyState = (
    state: HostReconnectOverlayState,
    moveFocus: boolean,
    shouldAnnounce: boolean,
  ): void => {
    const isOffline = state.status === "offline";
    const isRoomClosed = state.reason === "room_closed";
    const nextAnnouncementKey = getAnnouncementKey(state);
    const announcementChanged = nextAnnouncementKey !== lastAnnouncementKey;
    lastAnnouncementKey = nextAnnouncementKey;

    handle.element.classList.toggle("border-rose-400/30", isOffline);
    handle.element.setAttribute("data-reconnect-state", state.status);

    if (isOffline) {
      titleIcon.className =
        "w-14 h-14 mx-auto rounded-2xl bg-gradient-to-br from-rose-500/20 to-amber-500/15 border border-rose-400/30 text-rose-400 flex items-center justify-center shadow-inner";
      titleIcon.replaceChildren(icon(TriangleAlert, "w-7 h-7"));

      const offlineTitle = isRoomClosed ? "החדר נסגר" : "החיבור למארח אבד";
      const offlineDesc = isRoomClosed
        ? "המארח סגר את החדר או שהחדר כבר לא פעיל. אפשר לנסות שוב או לחזור למסך הבית."
        : "הניסיונות האוטומטיים הסתיימו. בדקו את החיבור ונסו שוב, או חזרו למסך הבית.";

      if (titleEl) {
        titleEl.textContent = offlineTitle;
      }

      progressBadge.hidden = true;
      progressBadge.textContent = "";

      description.textContent = offlineDesc;

      if (options.onRetry) {
        footer.replaceChildren(retryBtn, returnHomeBtn);
      } else {
        footer.replaceChildren(returnHomeBtn);
      }

      if (shouldAnnounce && announcementChanged) {
        announceAssertive(`${offlineTitle}. ${offlineDesc}`);
      }

      if (moveFocus) {
        (options.onRetry ? retryBtn : returnHomeBtn).focus();
      }
      return;
    }

    // Active retrying state
    titleIcon.className =
      "w-14 h-14 mx-auto rounded-2xl bg-amber-400/20 border border-amber-400/40 text-amber-300 flex items-center justify-center";
    titleIcon.replaceChildren(icon(LoaderCircle, "w-7 h-7 animate-spin"));

    if (titleEl) {
      titleEl.textContent = "מנסה להתחבר מחדש...";
    }

    const hasAttemptProgress =
      typeof state.attempt === "number" &&
      typeof state.maxAttempts === "number" &&
      state.attempt > 0 &&
      state.maxAttempts > 0;

    if (hasAttemptProgress) {
      progressBadge.textContent = `ניסיון ${state.attempt} מתוך ${state.maxAttempts}`;
      progressBadge.hidden = false;
    } else {
      progressBadge.textContent = "";
      progressBadge.hidden = true;
    }

    description.textContent =
      "מנסה להתחבר מחדש למארח אוטומטית... אם החדר נסגר, אפשר לחזור למסך הבית.";
    footer.replaceChildren(returnHomeBtn);

    if (shouldAnnounce && announcementChanged) {
      announcePolite(
        hasAttemptProgress
          ? `מנסה להתחבר מחדש. ניסיון ${state.attempt} מתוך ${state.maxAttempts}`
          : "מנסה להתחבר מחדש למארח...",
      );
    }

    if (moveFocus) {
      returnHomeBtn.focus();
    }
  };

  applyState(initialState, true, false);

  return {
    ...handle,
    update(nextState: HostReconnectOverlayState): void {
      const wasOffline = handle.element.getAttribute("data-reconnect-state") === "offline";
      const isNowOffline = nextState.status === "offline";
      const focusInside = handle.element.contains(document.activeElement);
      applyState(nextState, focusInside && wasOffline !== isNowOffline, true);
    },
  };
}

export interface DailySummaryModalOptions {
  result: DailyChallengeResult;
  currentStreak: number;
  bestStreak: number;
  shareUrl: string;
  country?: CountryCode;
  challenger?: DailyChallengeDeepLink | null;
  onNotify: (message: string) => void;
  onClose?: () => void;
}

/**
 * Opens an accessible modal displaying today's completed Daily Challenge result,
 * spoiler-free 5-tile rarity emoji grid, streak, countdown to next midnight,
 * and a one-tap share/copy button.
 */
export function openDailySummaryModal(
  container: HTMLElement,
  options: DailySummaryModalOptions,
): ModalHandle {
  const {
    result,
    currentStreak,
    bestStreak,
    shareUrl,
    country = DEFAULT_COUNTRY_CODE,
    challenger = null,
    onNotify,
  } = options;
  const streakLabel = currentStreak === 1 ? "רצף יום 1" : `רצף ${formatNumber(currentStreak)} ימים`;
  const timezoneLabel = getDailyTimezoneLabel(country);

  const countdownTextEl = el("bdi", {
    id: "daily-modal-countdown",
    className: "font-black text-amber-200 tabular-nums",
    attrs: { dir: "ltr" },
    text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
  });

  const countdownTimer =
    typeof window !== "undefined"
      ? window.setInterval(() => {
          countdownTextEl.textContent = formatDailyCountdown(
            getMsUntilNextDailyReset(undefined, country),
          );
        }, 1_000)
      : null;

  const stopTimer = (): void => {
    if (countdownTimer !== null && typeof window !== "undefined") {
      window.clearInterval(countdownTimer);
    }
  };

  const shareBtn = el(
    "button",
    {
      id: "btn-daily-modal-share",
      className:
        "w-full min-h-[48px] rounded-2xl bg-emerald-700 hover:bg-emerald-800 border border-emerald-300/40 text-white font-black text-base px-5 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const summary = formatDailyShareSummary(
            {
              puzzleNumber: result.puzzleNumber,
              score: result.score,
              streak: currentStreak,
              rounds: result.rounds,
              shareUrl,
            },
            country,
          );
          if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
            try {
              await navigator.share({
                title: `Namesis #${result.puzzleNumber}`,
                text: summary,
              });
              return;
            } catch (err) {
              if (isShareAbortError(err)) return;
            }
          }
          const ok = await copyToClipboard(summary);
          onNotify(
            ok ? "תוצאת האתגר היומי הועתקה! אפשר להדביק בוואטסאפ" : "לא ניתן להעתיק אוטומטית",
          );
        },
      },
    },
    icon(Share2, "w-5 h-5"),
    el("span", { text: "שתף תוצאה ללא ספוילרים" }),
  );

  const body = el(
    "div",
    { className: "space-y-4 text-center" },
    el(
      "div",
      { className: "flex items-center justify-center gap-2 flex-wrap" },
      el(
        "span",
        {
          className:
            "inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-xs font-bold",
        },
        el("span", { text: "האתגר של היום הושלם ✓" }),
      ),
      currentStreak > 0
        ? el(
            "span",
            {
              className:
                "inline-flex items-center gap-1 px-3 py-1 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold",
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400"),
            el("span", { text: streakLabel }),
          )
        : null,
    ),
    el(
      "div",
      {
        className: "rounded-2xl bg-slate-900/75 border border-amber-400/30 p-4 space-y-2.5",
      },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: "טבלת הנדירות שלך (ללא ספוילרים)",
      }),
      createDailyRarityGrid({
        tag: "div",
        id: "daily-modal-rarity-grid",
        className: "text-3xl tracking-[0.2em] select-all leading-none py-1",
        rounds: result.rounds,
      }),
      el(
        "div",
        { className: "flex items-center justify-center flex-wrap gap-x-3 gap-y-1 pt-1 text-sm" },
        el(
          "div",
          {
            className:
              "inline-flex items-center gap-1.5 font-black text-amber-300 whitespace-nowrap",
          },
          icon(Trophy, "w-4 h-4 shrink-0"),
          el("span", { text: `${formatNumber(result.score)} נק׳` }),
        ),
        el("span", { className: "text-slate-600", text: "•" }),
        el("span", {
          className: "text-xs font-bold text-slate-300 whitespace-nowrap",
          text: `מקום ${result.rank} מול הבוטים`,
        }),
        bestStreak > 1 ? el("span", { className: "text-slate-600", text: "•" }) : null,
        bestStreak > 1
          ? el("span", {
              className: "text-xs font-semibold text-slate-300 whitespace-nowrap",
              text: `שיא רצף: ${formatNumber(bestStreak)}`,
            })
          : null,
      ),
    ),
    challenger
      ? createDailyChallengeComparisonCard({
          id: "daily-modal-challenge-comparison",
          playerScore: result.score,
          targetScore: challenger.targetScore,
          challengerName: challenger.challengerName,
        })
      : null,
    el(
      "div",
      {
        className:
          "inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/70 border border-slate-700/70 text-xs text-slate-300",
      },
      icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
      el("span", { text: "האתגר הבא בעוד " }),
      countdownTextEl,
      el("span", { className: "text-slate-400", text: `(${timezoneLabel})` }),
    ),
  );

  const footer = el("div", { className: "flex flex-col gap-2" }, shareBtn);

  const handle = createAccessibleDialog(container, {
    id: "daily-summary-modal",
    titleId: "daily-summary-modal-title",
    titleContent: [
      "אתגר יומי ",
      el("bdi", { attrs: { dir: "ltr" }, text: `#${result.puzzleNumber}` }),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(Calendar, "w-5 h-5"),
    ),
    body,
    footer,
    closeLabel: "סגירת סיכום האתגר היומי",
    maxWidthClass: "max-w-md",
    initialFocus: shareBtn,
    onClose: () => {
      stopTimer();
      options.onClose?.();
    },
  });

  return {
    element: handle.element,
    close: () => {
      stopTimer();
      handle.close();
    },
  };
}
