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
  ChartColumn,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clock,
  Eye,
  Flame,
  Keyboard,
  LoaderCircle,
  LogOut,
  Play,
  QrCode,
  RefreshCw,
  Share,
  Smartphone,
  Sparkles,
  SquarePlus,
  TriangleAlert,
  Trophy,
  X,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getLoadedNameCount } from "@/data/namesMeta";
import { type CountryCalibrationInput, getCountryCalibration } from "@/engine/calibration";
import {
  buildDailyArchiveMonthGrid,
  getDailyArchiveMonthBounds,
  getDailyArchiveMonthKeys,
  getMonthKeyFromDateKey,
  parseArchiveMonthKey,
} from "@/engine/dailyArchive";
import {
  DAILY_LAUNCH_DATE_KEY,
  formatDailyCountdown,
  getDailyPuzzleNumber,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
} from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { buildDailyScorecardModel, shareOrDownloadScorecard } from "@/engine/scorecardImage";
import { formatDailyShareSummary, normalizeShareUrl } from "@/engine/shareSummary";
import { formatRankOrdinal, getLocale, getLocaleDir, type TranslationKey, t } from "@/i18n";

import { computeDailyCareerStats } from "@/network/dailyStats";
import {
  type DailyChallengeResult,
  type DailyChallengeStorage,
  getDailyResultForDate,
} from "@/network/storage";
import type { DailyChallengeDeepLink } from "@/network/url";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type GameCountry, type UiLocale } from "@/types";
import { announceAssertive, announcePolite, mountAnnouncerScope } from "./announcer";
import { createDailyChallengeComparisonCard } from "./components/dailyChallengeComparison";
import { createDailyRarityGrid } from "./components/dailyRarityGrid";
import { createInvitePanel } from "./components/invitePanel";
import { createScorecardShareButton } from "./components/scorecardShareButton";
import {
  appendChildren,
  type DomChild,
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  renderCountryLabel,
} from "./dom";
import type { BlockedPlayerInfo } from "./screens/lobby";
import { createShareActionRow } from "./shareIntents";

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
          // benign-catch: ignore if popover is already open or unsupported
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
            "aria-label": config.closeLabel ?? t("modals.close"),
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
          "namesis-dialog-scroll-body flex-1 min-h-0 overflow-y-auto py-4 rounded-xl focus-visible:outline-2 focus-visible:outline-amber-400 focus-visible:-outline-offset-2",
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
      title: t("modals.htp.step1Title"),
      desc: t("modals.htp.step1Desc"),
    },
    {
      num: "2",
      title: t("modals.htp.step2Title"),
      desc: countryMeta.howToPlay.step2Desc,
    },
    {
      num: "3",
      title: t("modals.htp.step3Title"),
      desc: t("modals.htp.step3Desc"),
    },
    {
      num: "4",
      title: t("modals.htp.step4Title"),
      desc: t("modals.htp.step4Desc", {
        threshold: cal.ultraRareThreshold,
        inCountryPhrase: countryMeta.inCountryPhrase,
        bonusPoints: cal.ultraRareBonusPoints,
      }),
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

  const examples = countryMeta.howToPlay.examples.map((ex) => ({
    name: ex.name,
    detail: t("modals.htp.examplePeople", {
      count: formatNumber(getLoadedNameCount(countryMeta.code, ex.name) ?? ex.fallbackCount),
    }),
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
            attrs: { dir: ex.dir, lang: countryMeta.inputLang },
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
    text: t("modals.htp.cta"),
    attrs: { type: "button" },
    on: { click: () => handle.close() },
  });

  handle = createAccessibleDialog(container, {
    id: "modal-how-to-play",
    titleId: "modal-how-to-play-title",
    titleContent: [
      t("modals.htp.titlePrefix"),
      el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" }),
      "?",
    ],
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
    closeLabel: t("modals.htp.closeAria"),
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
    closeLabel: t("modals.exit.closeAria"),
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
    country?: GameCountry;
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
    country: options.country,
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
      whatsappBtn: "btn-modal-invite-whatsapp",
      telegramBtn: "btn-modal-invite-telegram",
      xBtn: "btn-modal-invite-x",
      lockToggleBtn: "btn-modal-room-lock",
      spectatorsToggleBtn: "btn-modal-allow-spectators",
    },
  });

  const subtitle = el("p", {
    className: "text-xs sm:text-sm text-slate-300 text-center leading-relaxed",
    text: options.isLocked ? t("modals.invite.lockedSubtitle") : t("modals.invite.openSubtitle"),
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
    titleText: t("modals.invite.title"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(QrCode, "w-5 h-5"),
    ),
    body,
    closeLabel: t("modals.invite.closeAria"),
    maxWidthClass: "max-w-md",
    onClose: () => {
      invitePanel.dispose();
      options.onClose?.();
    },
  });

  return {
    ...dialog,
    updateLockState: (isLocked: boolean) => {
      invitePanel.update(options.roomCode, options.baseUrl, isLocked, undefined, options.country);
      subtitle.textContent = isLocked
        ? t("modals.invite.lockedSubtitle")
        : t("modals.invite.openSubtitle");
    },
    updateSpectatorsAllowed: (allowSpectators: boolean) => {
      invitePanel.update(
        options.roomCode,
        options.baseUrl,
        undefined,
        allowSpectators,
        options.country,
      );
    },
  };
}

export interface BlockedPlayersModalHandle extends ModalHandle {
  updateBlockedPlayers: (blockedPlayers: readonly BlockedPlayerInfo[]) => void;
}

const formatBlockedModalRemainingLabel = (expiresAt: number, now: number): string => {
  const remainingMs = Math.max(0, expiresAt - now);
  const remainingMin = Math.ceil(remainingMs / 60_000);
  if (remainingMin <= 1) {
    return remainingMs <= 45_000 ? t("lobby.blocked.lessThanMin") : t("lobby.blocked.oneMin");
  }
  return t("lobby.blocked.manyMins", { mins: remainingMin });
};

/**
 * Opens a compact host-only sheet listing temporarily blocked players during active
 * match phases (`input`, `results`, `podium`) with per-player and bulk unblock controls.
 */
export function openBlockedPlayersModal(
  container: HTMLElement,
  options: {
    blockedPlayers: readonly BlockedPlayerInfo[];
    onUnblockPlayer: (playerId: string) => void;
    onUnblockAllPlayers: () => void;
    onClose?: () => void;
  },
): BlockedPlayersModalHandle {
  let currentBlocked: BlockedPlayerInfo[] = [...options.blockedPlayers];
  let refreshTimer: number | null = null;
  let dialogHandle: ModalHandle | null = null;

  const clearRefreshTimer = (): void => {
    if (refreshTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  };

  const subtitle = el("p", {
    id: "modal-blocked-players-desc",
    className: "text-xs sm:text-sm text-slate-300 leading-relaxed",
    text: t("modals.blocked.subtitle"),
  });

  const listWrap = el("div", {
    className: "space-y-2.5",
  });

  const renderList = (): void => {
    clearRefreshTimer();
    const now = Date.now();
    const active = currentBlocked.filter((entry) => entry.expiresAt > now);
    currentBlocked = active;

    if (active.length === 0) {
      listWrap.replaceChildren();
      dialogHandle?.close();
      return;
    }

    const headerActions =
      active.length >= 2
        ? el(
            "button",
            {
              id: "btn-modal-unblock-all-players",
              className:
                "min-h-[44px] px-3.5 rounded-full bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": t("lobby.blocked.unblockAllAria"),
              },
              on: {
                click: () => {
                  options.onUnblockAllPlayers();
                },
              },
            },
            t("lobby.blocked.unblockAll"),
          )
        : null;

    const countRow = el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el("span", {
        className: "text-xs font-bold text-amber-300",
        text: t("lobby.blocked.heading", { count: active.length }),
      }),
      headerActions,
    );

    const rowsList = el(
      "ul",
      { className: "space-y-2" },
      ...active.map((entry) =>
        el(
          "li",
          {
            className:
              "flex items-center justify-between gap-2.5 rounded-xl bg-amber-500/10 border border-amber-400/25 px-3 py-2",
            dataset: { blockedPlayerId: entry.playerId },
          },
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 min-w-0 text-sm font-semibold text-amber-100",
            },
            el("bdi", { className: "truncate", text: entry.nickname }),
            el("span", {
              className: "text-xs font-medium text-amber-200/80 shrink-0",
              text: `· ${formatBlockedModalRemainingLabel(entry.expiresAt, now)}`,
            }),
          ),
          el(
            "button",
            {
              className:
                "min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": t("lobby.blocked.unblockAria", { nickname: entry.nickname }),
              },
              dataset: { unblockPlayerId: entry.playerId },
              on: {
                click: () => {
                  options.onUnblockPlayer(entry.playerId);
                },
              },
            },
            t("lobby.blocked.unblock"),
          ),
        ),
      ),
    );

    listWrap.replaceChildren(countRow, rowsList);

    if (typeof window !== "undefined") {
      const soonestExpiry = active.reduce(
        (min, entry) => Math.min(min, entry.expiresAt),
        Number.POSITIVE_INFINITY,
      );
      const nextDelayMs = Math.min(30_000, Math.max(250, soonestExpiry - now + 50));
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        renderList();
      }, nextDelayMs);
    }
  };

  renderList();

  const body = el("div", { className: "space-y-3" }, subtitle, listWrap);

  const dialog = createAccessibleDialog(container, {
    id: "modal-blocked-players",
    titleId: "modal-blocked-players-title",
    titleText: t("modals.blocked.title"),
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(TriangleAlert, "w-5 h-5"),
    ),
    descriptionId: "modal-blocked-players-desc",
    body,
    closeLabel: t("modals.blocked.closeAria"),
    maxWidthClass: "max-w-md",
    onClose: () => {
      clearRefreshTimer();
      options.onClose?.();
    },
  });
  dialogHandle = dialog;

  return {
    ...dialog,
    updateBlockedPlayers: (blockedPlayers: readonly BlockedPlayerInfo[]) => {
      currentBlocked = [...blockedPlayers];
      renderList();
    },
  };
}

export interface HostReconnectOverlayState {
  status: "reconnecting" | "migrating" | "offline";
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
    el("span", { text: t("modals.reconnect.retry") }),
  );

  const returnHomeBtn = el("button", {
    id: "btn-reconnect-return-home",
    className:
      "w-full min-h-[48px] rounded-xl bg-slate-800/80 hover:bg-slate-800 border border-white/10 text-white font-bold text-sm px-4 py-3 inline-flex items-center justify-center transition",
    text: t("podium.returnHome"),
    attrs: { type: "button" },
    on: { click: options.onReturnHome },
  });

  const footer = el("div", { className: "w-full flex flex-col gap-3 pt-2" });

  const handle = createAccessibleDialog(container, {
    id: "overlay-host-reconnecting",
    role: "alertdialog",
    titleId: "overlay-reconnecting-title",
    titleText: t("modals.reconnect.title"),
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
    const isMigrating = state.status === "migrating";
    const isRoomClosed = state.reason === "room_closed";
    const nextAnnouncementKey = getAnnouncementKey(state);
    const announcementChanged = nextAnnouncementKey !== lastAnnouncementKey;
    lastAnnouncementKey = nextAnnouncementKey;

    handle.element.classList.toggle("border-rose-400/30", isOffline);
    handle.element.classList.toggle("border-indigo-400/35", isMigrating);
    handle.element.setAttribute("data-reconnect-state", state.status);

    if (isOffline) {
      titleIcon.className =
        "w-14 h-14 mx-auto rounded-2xl bg-gradient-to-br from-rose-500/20 to-amber-500/15 border border-rose-400/30 text-rose-400 flex items-center justify-center shadow-inner";
      titleIcon.replaceChildren(icon(TriangleAlert, "w-7 h-7"));

      const offlineTitle = isRoomClosed
        ? t("modals.reconnect.closedTitle")
        : t("modals.reconnect.lostTitle");
      const offlineDesc = isRoomClosed
        ? t("modals.reconnect.closedDesc")
        : t("modals.reconnect.lostDesc");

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

    if (isMigrating) {
      titleIcon.className =
        "w-14 h-14 mx-auto rounded-2xl bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 flex items-center justify-center";
      titleIcon.replaceChildren(icon(LoaderCircle, "w-7 h-7 animate-spin"));

      if (titleEl) {
        titleEl.textContent = t("modals.reconnect.migratingTitle");
      }

      progressBadge.hidden = true;
      progressBadge.textContent = "";

      description.textContent = t("modals.reconnect.migratingDesc");
      footer.replaceChildren(returnHomeBtn);

      if (shouldAnnounce && announcementChanged) {
        announcePolite(t("modals.reconnect.srMigrating"));
      }

      if (moveFocus) {
        returnHomeBtn.focus();
      }
      return;
    }

    // Active retrying state
    titleIcon.className =
      "w-14 h-14 mx-auto rounded-2xl bg-amber-400/20 border border-amber-400/40 text-amber-300 flex items-center justify-center";
    titleIcon.replaceChildren(icon(LoaderCircle, "w-7 h-7 animate-spin"));

    if (titleEl) {
      titleEl.textContent = t("modals.reconnect.title");
    }

    const hasAttemptProgress =
      typeof state.attempt === "number" &&
      typeof state.maxAttempts === "number" &&
      state.attempt > 0 &&
      state.maxAttempts > 0;

    if (hasAttemptProgress) {
      progressBadge.textContent = t("modals.reconnect.attempt", {
        attempt: state.attempt ?? 0,
        maxAttempts: state.maxAttempts ?? 0,
      });
      progressBadge.hidden = false;
    } else {
      progressBadge.textContent = "";
      progressBadge.hidden = true;
    }

    description.textContent = t("modals.reconnect.autoDesc");
    footer.replaceChildren(returnHomeBtn);

    if (shouldAnnounce && announcementChanged) {
      announcePolite(
        hasAttemptProgress
          ? t("modals.reconnect.srAttempt", {
              attempt: state.attempt ?? 0,
              maxAttempts: state.maxAttempts ?? 0,
            })
          : t("modals.reconnect.srDefault"),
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

export type DailyHubTab = "stats" | "archive";

export interface DailySummaryModalOptions {
  result: DailyChallengeResult;
  currentStreak: number;
  bestStreak: number;
  shareUrl: string;
  country?: CountryCode;
  challenger?: DailyChallengeDeepLink | null;
  locale?: UiLocale;
  isArchive?: boolean;
  onNotify: (message: string) => void;
  onOpenDailyHub?: (initialTab?: DailyHubTab) => void;
  onClose?: () => void;
}

/**
 * Opens an accessible modal displaying a completed Daily Challenge result,
 * spoiler-free 5-tile rarity emoji grid, streak, countdown to next midnight,
 * a one-tap share/copy button, and an optional shortcut to the Daily Hub.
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
    locale,
    isArchive = false,
    onNotify,
    onOpenDailyHub,
  } = options;
  const activeLocale = locale ?? getLocale();
  const streakLabel =
    currentStreak === 1
      ? t("home.dailyStreakOne")
      : t("home.dailyStreakMany", { count: formatNumber(currentStreak) });
  const timezoneLabel = getDailyTimezoneLabel(country, locale);

  let countdownTimer: number | null = null;
  let countdownBox: HTMLElement | null = null;
  if (!isArchive) {
    const countdownTextEl = el("bdi", {
      id: "daily-modal-countdown",
      className: "font-black text-amber-200 tabular-nums",
      attrs: { dir: "ltr" },
      text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
    });

    countdownTimer =
      typeof window !== "undefined"
        ? window.setInterval(() => {
            countdownTextEl.textContent = formatDailyCountdown(
              getMsUntilNextDailyReset(undefined, country),
            );
          }, 1_000)
        : null;

    countdownBox = el(
      "div",
      {
        className:
          "inline-flex flex-wrap items-center justify-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/70 border border-slate-700/70 text-xs text-slate-300",
      },
      icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
      el("span", { text: t("home.dailyNextIn") }),
      countdownTextEl,
      el("span", {
        className: "text-slate-400",
        text: timezoneLabel,
        attrs: { lang: activeLocale, dir: getLocaleDir(activeLocale) },
      }),
    );
  }

  const stopTimer = (): void => {
    if (countdownTimer !== null && typeof window !== "undefined") {
      window.clearInterval(countdownTimer);
    }
  };

  const shareImageBtn = createScorecardShareButton({
    id: "btn-daily-modal-share-image",
    label: t("podium.shareDailyImage"),
    variant: "daily",
    compact: true,
    onClick: async () => {
      const activeLocale = locale ?? getLocale();
      const model = buildDailyScorecardModel(
        {
          puzzleNumber: result.puzzleNumber,
          score: result.score,
          streak: isArchive ? 0 : currentStreak,
          rounds: result.rounds,
          shareUrl,
          rank: result.rank,
        },
        country,
        activeLocale,
      );
      const outcome = await shareOrDownloadScorecard(model);
      if (outcome === "shared" || outcome === "aborted") {
        return;
      }
      onNotify(
        outcome === "downloaded" ? t("podium.scorecardDownloaded") : t("podium.scorecardFailed"),
      );
    },
  });

  const shareRow = createShareActionRow({
    getPayload: () => {
      const currentLocale = locale ?? getLocale();
      const normalizedUrl = normalizeShareUrl(shareUrl, {
        preserveDailyParams: true,
        country,
        locale: currentLocale,
      });
      const summary = formatDailyShareSummary(
        {
          puzzleNumber: result.puzzleNumber,
          score: result.score,
          streak: isArchive ? 0 : currentStreak,
          rounds: result.rounds,
          shareUrl: normalizedUrl,
          isArchive,
        },
        country,
        currentLocale,
      );
      return {
        title: `Namesis #${result.puzzleNumber}`,
        text: summary,
        url: normalizedUrl,
        fallbackText: summary,
      };
    },
    onCopied: () => onNotify(t("podium.copiedDaily")),
    onFailed: () => onNotify(t("podium.copyFailed")),
    compact: true,
    columns: 2,
    ids: {
      container: "daily-modal-share-row",
      whatsapp: "btn-daily-modal-share-whatsapp",
      telegram: "btn-daily-modal-share-telegram",
      x: "btn-daily-modal-share-x",
      primary: "btn-daily-modal-share",
    },
  });

  let handle: ModalHandle | null = null;
  const hubShortcutBtn = onOpenDailyHub
    ? el(
        "button",
        {
          id: "btn-daily-summary-hub",
          className:
            "w-full min-h-[44px] rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-amber-400/25 hover:border-amber-400/45 text-slate-100 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button" },
          on: {
            click: () => {
              handle?.close();
              onOpenDailyHub(isArchive ? "archive" : "stats");
            },
          },
        },
        icon(isArchive ? Calendar : ChartColumn, "w-4 h-4 text-amber-300 shrink-0"),
        el("span", {
          text: isArchive ? t("modals.daily.openArchiveBtn") : t("home.dailyArchiveBtn"),
        }),
      )
    : null;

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
        el("span", {
          text: isArchive ? t("modals.daily.archiveCompleted") : t("modals.daily.todayCompleted"),
        }),
      ),
      !isArchive && currentStreak > 0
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
        text: t("modals.daily.rarityGridTitle"),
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
          el("span", { text: t("count.points", { score: formatNumber(result.score) }) }),
        ),
        decorativeSeparator(),
        el("span", {
          className: "text-xs font-bold text-slate-300 whitespace-nowrap",
          text: t("modals.daily.rankVsBots", { rank: formatRankOrdinal(result.rank) }),
        }),
        bestStreak > 1 ? decorativeSeparator() : null,
        bestStreak > 1
          ? el("span", {
              className: "text-xs font-semibold text-slate-300 whitespace-nowrap",
              text: t("modals.daily.bestStreak", { count: formatNumber(bestStreak) }),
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
    countdownBox,
  );

  const footer = el(
    "div",
    { className: "flex flex-col gap-2" },
    shareImageBtn.wrapper,
    shareRow.element,
    hubShortcutBtn,
  );

  handle = createAccessibleDialog(container, {
    id: "daily-summary-modal",
    titleId: "daily-summary-modal-title",
    titleContent: [
      t("home.dailyHeadingPrefix"),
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
    closeLabel: t("modals.daily.closeSummaryAria"),
    maxWidthClass: "max-w-md",
    initialFocus: shareRow.whatsappButton,
    onClose: () => {
      stopTimer();
      shareRow.dispose();
      options.onClose?.();
    },
  });

  return {
    element: handle.element,
    close: () => {
      stopTimer();
      shareRow.dispose();
      handle.close();
    },
  };
}

export interface DailyHubModalOptions {
  country?: CountryCode;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  initialTab?: DailyHubTab;
  onTabChange?: (tab: DailyHubTab) => void;
  onPlayDate: (dateKey: string) => void;
  onViewResult: (dateKey: string) => void;
  onClose?: () => void;
}

export const DAILY_RARITY_ROWS: ReadonlyArray<{
  key: DailyRoundOutcome;
  labelKey: TranslationKey;
  labelClass: string;
  barClass: string;
}> = [
  {
    key: "legendary",
    labelKey: "modals.daily.tierLegendary",
    labelClass: "text-violet-300",
    barClass: "bg-gradient-to-l from-violet-400 to-purple-500",
  },
  {
    key: "very_rare",
    labelKey: "modals.daily.tierVeryRare",
    labelClass: "text-amber-300",
    barClass: "bg-gradient-to-l from-amber-400 to-yellow-500",
  },
  {
    key: "rare",
    labelKey: "modals.daily.tierRare",
    labelClass: "text-emerald-300",
    barClass: "bg-gradient-to-l from-emerald-400 to-teal-500",
  },
  {
    key: "familiar",
    labelKey: "modals.daily.tierFamiliar",
    labelClass: "text-sky-300",
    barClass: "bg-gradient-to-l from-sky-400 to-blue-500",
  },
  {
    key: "mainstream",
    labelKey: "modals.daily.tierCommon",
    labelClass: "text-slate-300",
    barClass: "bg-slate-400",
  },
  {
    key: "miss",
    labelKey: "modals.daily.tierMiss",
    labelClass: "text-rose-300",
    barClass: "bg-rose-400/90",
  },
];

const ARCHIVE_WEEKDAY_KEYS: readonly TranslationKey[] = [
  "modals.daily.weekdaySun",
  "modals.daily.weekdayMon",
  "modals.daily.weekdayTue",
  "modals.daily.weekdayWed",
  "modals.daily.weekdayThu",
  "modals.daily.weekdayFri",
  "modals.daily.weekdaySat",
];

function formatArchiveMonthLabel(year: number, month: number, locale: UiLocale): string {
  const intlLocale = locale === "he" ? "he-IL" : "en-US";
  return new Intl.DateTimeFormat(intlLocale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function formatArchiveDateLabel(dateKey: string, locale: UiLocale): string {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return dateKey;
  }
  const intlLocale = locale === "he" ? "he-IL" : "en-US";
  return new Intl.DateTimeFormat(intlLocale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

function shiftDateKeyByDays(dateKey: string, deltaDays: number): string {
  const parts = dateKey.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Opens the accessible tabbed Daily Hub modal featuring Career Statistics (`סטטיסטיקה`)
 * and a full monthly calendar Archive (`ארכיון`) back to `DAILY_LAUNCH_DATE_KEY`.
 */
export function openDailyHubModal(
  container: HTMLElement,
  options: DailyHubModalOptions,
): ModalHandle {
  const {
    country = DEFAULT_COUNTRY_CODE,
    todayDateKey,
    storage,
    initialTab = "stats",
    onTabChange,
    onPlayDate,
    onViewResult,
    onClose,
  } = options;

  const stats = computeDailyCareerStats(storage, todayDateKey);
  const countryMeta = getCountryMeta(country);
  const locale = getLocale();
  const monthBounds = getDailyArchiveMonthBounds(todayDateKey);
  const availableMonthKeys = getDailyArchiveMonthKeys(todayDateKey);
  const todayMonthKey = getMonthKeyFromDateKey(todayDateKey);

  let activeTab: DailyHubTab = initialTab;
  let dialogHandle: ModalHandle | null = null;

  const createStatCard = (
    value: string,
    label: string,
    id: string,
    valueClass = "text-white",
  ): HTMLElement =>
    el(
      "div",
      {
        id,
        className:
          "rounded-2xl bg-white/[0.04] border border-white/10 p-3 flex flex-col items-center justify-center text-center",
      },
      el("span", {
        className: `text-2xl font-extrabold tabular-nums leading-none mb-1 ${valueClass}`,
        text: value,
      }),
      el("span", {
        className: "text-[11px] font-medium text-slate-300",
        text: label,
      }),
    );

  // --- Stats Panel ---
  let statsPanelContent: HTMLElement;
  let emptyArchiveCtaBtn: HTMLButtonElement | null = null;

  if (stats.played === 0) {
    emptyArchiveCtaBtn = el(
      "button",
      {
        id: "btn-daily-hub-empty-archive",
        className:
          "min-h-[44px] px-4 py-2 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/40 text-amber-200 font-bold text-xs transition",
        attrs: { type: "button" },
        on: {
          click: () => setActiveTab("archive", true),
        },
      },
      el("span", { text: t("modals.daily.openArchiveBtn") }),
    );

    statsPanelContent = el(
      "div",
      {
        id: "daily-hub-stats-empty",
        className:
          "rounded-2xl bg-slate-900/65 border border-white/10 p-5 text-center flex flex-col items-center gap-3",
      },
      el(
        "div",
        {
          className:
            "w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/35 text-amber-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(ChartColumn, "w-6 h-6"),
      ),
      el("p", {
        className: "text-sm font-bold text-white",
        text: t("modals.daily.emptyTitle"),
      }),
      el("p", {
        className: "text-xs text-slate-300 leading-relaxed max-w-xs",
        text: t("modals.daily.emptyDesc"),
      }),
      emptyArchiveCtaBtn,
    );
  } else {
    const maxTierCount = Math.max(
      1,
      ...DAILY_RARITY_ROWS.map((row) => stats.rarityCounts[row.key]),
    );

    const rarityRows = DAILY_RARITY_ROWS.map((row) => {
      const count = stats.rarityCounts[row.key];
      const pct = count > 0 ? Math.max(6, Math.round((count / maxTierCount) * 100)) : 0;
      const fillBar = el("div", {
        className: `h-full rounded-full ${row.barClass}`,
      });
      fillBar.style.width = `${pct}%`;

      return el(
        "div",
        {
          className: "flex items-center gap-2.5 text-xs",
          dataset: { rarityTier: row.key, rarityCount: String(count) },
        },
        el("span", {
          className: `w-16 text-start font-semibold shrink-0 ${row.labelClass}`,
          text: t(row.labelKey),
        }),
        el(
          "div",
          {
            className: "flex-1 h-2.5 rounded-full bg-slate-800/90 overflow-hidden",
            attrs: { "aria-hidden": "true" },
          },
          fillBar,
        ),
        el("span", {
          className: "w-7 text-end font-bold text-slate-200 tabular-nums shrink-0",
          text: formatNumber(count),
        }),
      );
    });

    statsPanelContent = el(
      "div",
      { id: "daily-hub-stats-content", className: "flex flex-col gap-3.5" },
      el(
        "div",
        { className: "grid grid-cols-2 gap-2.5", dataset: { purpose: "stat-grid" } },
        createStatCard(
          formatNumber(stats.played),
          t("modals.daily.statPlayed"),
          "daily-stat-played",
        ),
        createStatCard(
          `${stats.winRate}%`,
          t("modals.daily.statWins"),
          "daily-stat-winrate",
          "text-amber-400",
        ),
        createStatCard(
          formatNumber(stats.currentStreak),
          t("modals.daily.statCurrentStreak"),
          "daily-stat-current-streak",
        ),
        createStatCard(
          formatNumber(stats.bestStreak),
          t("modals.daily.statBestStreak"),
          "daily-stat-best-streak",
        ),
      ),
      el(
        "div",
        { className: "grid grid-cols-2 gap-2.5" },
        el(
          "div",
          {
            id: "daily-stat-avg-score",
            className:
              "rounded-xl bg-slate-900/65 border border-white/10 px-3 py-2 flex items-center justify-between gap-2 text-xs",
          },
          el("span", { className: "text-slate-300 font-medium", text: t("modals.daily.avgScore") }),
          el("span", {
            className: "font-extrabold text-white tabular-nums",
            text: formatNumber(stats.averageScore),
          }),
        ),
        el(
          "div",
          {
            id: "daily-stat-best-score",
            className:
              "rounded-xl bg-slate-900/65 border border-white/10 px-3 py-2 flex items-center justify-between gap-2 text-xs",
          },
          el("span", {
            className: "text-slate-300 font-medium",
            text: t("modals.daily.bestScore"),
          }),
          el("span", {
            className: "font-extrabold text-amber-300 tabular-nums",
            text: formatNumber(stats.bestScore),
          }),
        ),
      ),
      el(
        "div",
        { className: "flex flex-col gap-2", dataset: { purpose: "rarity-distribution" } },
        el("h3", {
          className: "text-xs font-bold text-slate-300 tracking-wide",
          text: t("modals.daily.rarityDistTitle"),
        }),
        el("div", { className: "flex flex-col gap-2" }, ...rarityRows),
      ),
    );
  }

  const statsPanel = el(
    "div",
    {
      id: "daily-hub-panel-stats",
      attrs: {
        role: "tabpanel",
        "aria-labelledby": "daily-hub-tab-stats",
      },
    },
    statsPanelContent,
  );

  // --- Archive Panel (Monthly Calendar) ---
  let archivePanelChildren: DomChild[];

  if (!monthBounds || !todayMonthKey || availableMonthKeys.length === 0) {
    archivePanelChildren = [
      el("p", {
        className: "text-xs text-slate-400 text-center py-6",
        text: t("modals.daily.noArchiveAvailable"),
      }),
    ];
  } else {
    let displayedMonthKey = todayMonthKey;
    let selectedDateKey = todayDateKey;

    const prevMonthBtn = el(
      "button",
      {
        id: "daily-archive-prev-month",
        className:
          "min-w-[44px] min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 flex items-center justify-center text-slate-200 hover:text-white disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-white/[0.05] transition-colors shrink-0",
        attrs: {
          type: "button",
          "aria-label": t("modals.daily.prevMonthAria"),
        },
      },
      icon(ChevronLeft, "w-4 h-4 rtl:rotate-180"),
    );

    const nextMonthBtn = el(
      "button",
      {
        id: "daily-archive-next-month",
        className:
          "min-w-[44px] min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 flex items-center justify-center text-slate-200 hover:text-white disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-white/[0.05] transition-colors shrink-0",
        attrs: {
          type: "button",
          "aria-label": t("modals.daily.nextMonthAria"),
        },
      },
      icon(ChevronRight, "w-4 h-4 rtl:rotate-180"),
    );

    const monthSelect = el(
      "select",
      {
        id: "daily-archive-month-select",
        className:
          "min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 px-3 py-1.5 text-sm font-bold text-white cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400",
        attrs: {
          "aria-label": t("modals.daily.monthSelectAria"),
        },
      },
      ...availableMonthKeys.map((monthKey) => {
        const parsed = parseArchiveMonthKey(monthKey);
        const label = parsed
          ? formatArchiveMonthLabel(parsed.year, parsed.month, locale)
          : monthKey;
        return el("option", {
          className: "bg-[#110f28] text-white",
          attrs: { value: monthKey },
          text: label,
        });
      }),
    );

    const jumpTodayBtn = el("button", {
      id: "daily-archive-jump-today",
      className:
        "min-h-[44px] px-3 py-1.5 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition-colors whitespace-nowrap",
      attrs: { type: "button" },
      text: t("modals.daily.jumpToToday"),
    });

    const monthCounterBadge = el("span", {
      id: "daily-archive-month-counter",
      className:
        "px-2.5 py-1 rounded-full bg-amber-400/15 border border-amber-400/30 text-amber-300 text-xs font-bold tracking-tight tabular-nums whitespace-nowrap",
    });

    const weekdayHeaderRow = el(
      "div",
      {
        className: "grid grid-cols-7 gap-1.5 text-center pt-0.5",
        attrs: { "aria-hidden": "true" },
      },
      ...ARCHIVE_WEEKDAY_KEYS.map((key) =>
        el("span", {
          className: "text-[11px] font-semibold uppercase tracking-wider text-slate-400",
          text: t(key),
        }),
      ),
    );

    const calendarGridEl = el("div", {
      id: "daily-hub-archive-grid",
      className: "grid grid-cols-7 gap-1.5",
      attrs: { role: "group" },
    });

    const selectedTitleEl = el("div", {
      id: "daily-archive-selected-title",
      className: "text-sm font-bold text-white tracking-tight flex items-center gap-1.5 flex-wrap",
    });
    const selectedSubtitleEl = el("div", {
      id: "daily-archive-selected-subtitle",
      className: "text-xs text-slate-400 flex items-center gap-2 flex-wrap",
    });
    const selectedActionBtn = el("button", {
      id: "daily-archive-action-btn",
      attrs: { type: "button" },
    });

    const selectedDayBar = el(
      "div",
      {
        id: "daily-archive-selected-bar",
        className:
          "bg-slate-900/80 border border-white/10 rounded-xl px-3.5 py-3 flex items-center justify-between gap-3",
        dataset: { purpose: "selected-day-detail" },
      },
      el(
        "div",
        { className: "flex flex-col gap-0.5 min-w-0" },
        selectedTitleEl,
        selectedSubtitleEl,
      ),
      selectedActionBtn,
    );

    const renderSelectedDayBar = (): void => {
      const result = getDailyResultForDate(storage, selectedDateKey);
      const puzzleNumber = getDailyPuzzleNumber(selectedDateKey);
      const isToday = selectedDateKey === todayDateKey;
      const formattedDate = formatArchiveDateLabel(selectedDateKey, locale);

      selectedTitleEl.replaceChildren(
        el("bdi", { attrs: { dir: "ltr" }, text: `#${puzzleNumber}` }),
        decorativeSeparator(),
        el("span", { text: formattedDate }),
      );

      if (result) {
        selectedSubtitleEl.replaceChildren(
          createDailyRarityGrid({
            tag: "span",
            className: "text-xs leading-none tracking-tight",
            rounds: result.rounds,
          }),
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1 text-xs font-bold text-emerald-300 tabular-nums",
            },
            icon(Check, "w-3.5 h-3.5 shrink-0"),
            el("span", { text: t("count.points", { score: formatNumber(result.score) }) }),
          ),
        );
        selectedActionBtn.className =
          "min-h-[44px] bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/45 text-emerald-200 font-bold text-xs sm:text-sm px-3.5 py-2 rounded-lg inline-flex items-center gap-1.5 transition-colors shadow-sm shrink-0 whitespace-nowrap";
        selectedActionBtn.replaceChildren(
          icon(Eye, "w-3.5 h-3.5 shrink-0"),
          el("span", { text: t("modals.daily.viewResult") }),
        );
      } else {
        selectedSubtitleEl.replaceChildren(
          el("span", {
            className: "text-xs text-slate-400",
            text: isToday ? t("modals.daily.notPlayed") : t("modals.daily.missed"),
          }),
        );
        selectedActionBtn.className =
          "min-h-[44px] bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs sm:text-sm px-4 py-2 rounded-lg inline-flex items-center gap-1.5 transition-colors shadow-sm shrink-0 whitespace-nowrap";
        selectedActionBtn.replaceChildren(
          icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
          el("span", { text: t("modals.daily.play") }),
        );
      }
      selectedActionBtn.dataset["dateKey"] = selectedDateKey;
      selectedActionBtn.dataset["action"] = result ? "view" : "play";
    };

    selectedActionBtn.addEventListener("click", () => {
      const result = getDailyResultForDate(storage, selectedDateKey);
      dialogHandle?.close();
      if (result) {
        onViewResult(selectedDateKey);
      } else {
        onPlayDate(selectedDateKey);
      }
    });

    const getDayButtonClass = (
      isCompleted: boolean,
      isToday: boolean,
      isSelected: boolean,
    ): string => {
      const base =
        "h-11 sm:h-12 w-full rounded-xl flex flex-col items-center justify-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400";
      if (isSelected) {
        return isCompleted
          ? `${base} bg-emerald-500/25 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)] gap-0.5`
          : `${base} bg-amber-400/15 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)]`;
      }
      if (isCompleted) {
        return isToday
          ? `${base} bg-emerald-500/15 border-2 border-amber-400/75 hover:bg-emerald-500/20 gap-0.5`
          : `${base} bg-emerald-500/15 border border-emerald-500/40 hover:bg-emerald-500/20 gap-0.5`;
      }
      if (isToday) {
        return `${base} bg-amber-400/[0.06] border-2 border-amber-400/75 hover:bg-amber-400/15`;
      }
      return `${base} bg-white/[0.04] border border-white/[0.07] hover:bg-white/[0.09]`;
    };

    const announceSelectedDay = (dateKey: string): void => {
      const result = getDailyResultForDate(storage, dateKey);
      const puzzleNumber = getDailyPuzzleNumber(dateKey);
      const dateLabel = formatArchiveDateLabel(dateKey, locale);
      const status = result
        ? t("modals.daily.dayCompletedStatus", { score: formatNumber(result.score) })
        : dateKey === todayDateKey
          ? t("modals.daily.notPlayed")
          : t("modals.daily.missed");
      announcePolite(
        t("modals.daily.daySelectedSr", {
          puzzleNumber: String(puzzleNumber),
          dateLabel,
          status,
        }),
      );
    };

    const renderMonth = (
      options: { announceMonth?: boolean; focusSelected?: boolean } = {},
    ): void => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      displayedMonthKey = grid.monthKey;
      monthSelect.value = grid.monthKey;

      prevMonthBtn.disabled = !grid.hasPrevMonth;
      nextMonthBtn.disabled = !grid.hasNextMonth;
      jumpTodayBtn.hidden = grid.monthKey === todayMonthKey;

      if (!grid.validDateKeys.includes(selectedDateKey)) {
        selectedDateKey =
          grid.monthKey === todayMonthKey
            ? todayDateKey
            : (grid.validDateKeys[grid.validDateKeys.length - 1] ?? todayDateKey);
      }

      const monthLabel = formatArchiveMonthLabel(grid.year, grid.month, locale);
      const monthCompleted = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) !== null,
      ).length;
      const monthTotal = grid.validDateKeys.length;

      monthCounterBadge.textContent = t("modals.daily.archiveCompletedCount", {
        completed: formatNumber(monthCompleted),
        total: formatNumber(monthTotal),
      });
      calendarGridEl.setAttribute("aria-label", t("modals.daily.calendarGridAria", { monthLabel }));

      const cells: HTMLElement[] = [];
      for (let i = 0; i < grid.leadingBlankSlots; i += 1) {
        cells.push(
          el("div", {
            className: "h-11 sm:h-12 w-full",
            attrs: { "aria-hidden": "true" },
          }),
        );
      }

      let selectedButtonEl: HTMLButtonElement | null = null;

      for (const day of grid.days) {
        if (!day.inRange) {
          cells.push(
            el("button", {
              className:
                "h-11 sm:h-12 w-full rounded-xl bg-white/[0.02] border border-white/[0.04] flex flex-col items-center justify-center text-sm font-medium text-slate-600 opacity-45 cursor-not-allowed",
              attrs: {
                type: "button",
                disabled: true,
                "aria-disabled": "true",
              },
              dataset: {
                calendarDate: day.dateKey,
                archiveStatus: "disabled",
              },
              text: String(day.dayOfMonth),
            }),
          );
          continue;
        }

        const existingResult = getDailyResultForDate(storage, day.dateKey);
        const isCompleted = existingResult !== null;
        const isSelected = day.dateKey === selectedDateKey;
        const dateLabel = formatArchiveDateLabel(day.dateKey, locale);
        const statusText = isCompleted
          ? t("modals.daily.dayCompletedStatus", { score: formatNumber(existingResult.score) })
          : day.isToday
            ? t("modals.daily.notPlayed")
            : t("modals.daily.missed");

        const content: DomChild[] = [
          el("span", {
            className:
              isCompleted || isSelected || day.isToday
                ? "text-sm font-bold text-white leading-none tabular-nums"
                : "text-sm font-medium text-slate-200 leading-none tabular-nums",
            text: String(day.dayOfMonth),
          }),
        ];

        if (isCompleted) {
          content.push(icon(Check, "w-3 h-3 text-emerald-400 shrink-0"));
        } else if (day.isToday) {
          content.push(
            el("span", {
              className: "text-[9px] font-bold text-amber-400 leading-none mt-0.5",
              text: t("modals.daily.today"),
            }),
          );
        }

        const dayBtn = el(
          "button",
          {
            className: getDayButtonClass(isCompleted, day.isToday, isSelected),
            attrs: {
              type: "button",
              "aria-pressed": isSelected ? "true" : "false",
              "aria-label": t("modals.daily.daySelectedSr", {
                puzzleNumber: String(day.puzzleNumber ?? 1),
                dateLabel,
                status: statusText,
              }),
              tabindex: isSelected ? "0" : "-1",
            },
            dataset: {
              dateKey: day.dateKey,
              calendarDate: day.dateKey,
              puzzleNumber: String(day.puzzleNumber ?? 1),
              archiveStatus: isCompleted ? "completed" : "unplayed",
            },
            on: {
              click: () => {
                if (selectedDateKey !== day.dateKey) {
                  selectedDateKey = day.dateKey;
                  renderMonth({ focusSelected: true });
                  announceSelectedDay(day.dateKey);
                }
              },
            },
          },
          ...content,
        );

        if (isSelected) {
          selectedButtonEl = dayBtn;
        }
        cells.push(dayBtn);
      }

      calendarGridEl.replaceChildren(...cells);
      renderSelectedDayBar();

      if (options.announceMonth) {
        announcePolite(
          t("modals.daily.monthChangedSr", {
            monthLabel,
            completed: formatNumber(monthCompleted),
            total: formatNumber(monthTotal),
          }),
        );
      }

      if (options.focusSelected && selectedButtonEl) {
        selectedButtonEl.focus();
      }
    };

    const navigateToMonth = (targetMonthKey: string, focusSelected = false): void => {
      if (targetMonthKey === displayedMonthKey) return;
      displayedMonthKey = targetMonthKey;
      renderMonth({ announceMonth: true, focusSelected });
    };

    prevMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.prevMonthKey) {
        navigateToMonth(grid.prevMonthKey);
      }
    });

    nextMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.nextMonthKey) {
        navigateToMonth(grid.nextMonthKey);
      }
    });

    monthSelect.addEventListener("change", () => {
      navigateToMonth(monthSelect.value);
    });

    jumpTodayBtn.addEventListener("click", () => {
      displayedMonthKey = todayMonthKey;
      selectedDateKey = todayDateKey;
      renderMonth({ announceMonth: true, focusSelected: true });
    });

    calendarGridEl.addEventListener("keydown", (ev) => {
      const target =
        ev.target instanceof HTMLElement
          ? ev.target.closest<HTMLButtonElement>("button[data-date-key]")
          : null;
      if (!target) return;
      const currentKey = target.dataset["dateKey"];
      if (!currentKey) return;

      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      const isRtl = getLocaleDir() === "rtl";
      let nextKey: string | null = null;

      if (ev.key === "ArrowRight") {
        nextKey = shiftDateKeyByDays(currentKey, isRtl ? -1 : 1);
      } else if (ev.key === "ArrowLeft") {
        nextKey = shiftDateKeyByDays(currentKey, isRtl ? 1 : -1);
      } else if (ev.key === "ArrowDown") {
        nextKey = shiftDateKeyByDays(currentKey, 7);
      } else if (ev.key === "ArrowUp") {
        nextKey = shiftDateKeyByDays(currentKey, -7);
      } else if (ev.key === "Home") {
        nextKey = grid.validDateKeys[0] ?? currentKey;
      } else if (ev.key === "End") {
        nextKey = grid.validDateKeys[grid.validDateKeys.length - 1] ?? currentKey;
      } else if (ev.key === "PageUp") {
        if (grid.prevMonthKey) {
          ev.preventDefault();
          navigateToMonth(grid.prevMonthKey, true);
        }
        return;
      } else if (ev.key === "PageDown") {
        if (grid.nextMonthKey) {
          ev.preventDefault();
          navigateToMonth(grid.nextMonthKey, true);
        }
        return;
      } else {
        return;
      }

      ev.preventDefault();
      if (!nextKey) return;

      // Clamp to valid inclusive archive range [DAILY_LAUNCH_DATE_KEY, todayDateKey]
      if (nextKey < DAILY_LAUNCH_DATE_KEY) {
        nextKey = DAILY_LAUNCH_DATE_KEY;
      } else if (nextKey > todayDateKey) {
        nextKey = todayDateKey;
      }

      if (nextKey === selectedDateKey) return;

      const targetMonth = getMonthKeyFromDateKey(nextKey);
      selectedDateKey = nextKey;
      if (targetMonth && targetMonth !== displayedMonthKey) {
        displayedMonthKey = targetMonth;
        renderMonth({ announceMonth: true, focusSelected: true });
      } else {
        renderMonth({ focusSelected: true });
        announceSelectedDay(nextKey);
      }
    });

    renderMonth();

    const navBar = el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el(
        "div",
        { className: "flex items-center gap-1.5" },
        prevMonthBtn,
        monthSelect,
        nextMonthBtn,
      ),
      el("div", { className: "flex items-center gap-2 ms-auto" }, jumpTodayBtn, monthCounterBadge),
    );

    archivePanelChildren = [
      el(
        "section",
        {
          className: "flex flex-col gap-3",
          attrs: { "aria-label": t("modals.daily.calendarRegionAria") },
        },
        navBar,
        weekdayHeaderRow,
        calendarGridEl,
        selectedDayBar,
      ),
    ];
  }

  const archivePanel = el(
    "div",
    {
      id: "daily-hub-panel-archive",
      className: "flex flex-col gap-3",
      attrs: {
        role: "tabpanel",
        "aria-labelledby": "daily-hub-tab-archive",
      },
    },
    ...archivePanelChildren,
  );

  // --- Segmented Tab Bar ---
  const statsTabBtn = el(
    "button",
    {
      id: "daily-hub-tab-stats",
      attrs: {
        type: "button",
        role: "tab",
        "aria-controls": "daily-hub-panel-stats",
        "aria-selected": "true",
        tabindex: "0",
      },
      on: {
        click: () => setActiveTab("stats", false),
      },
    },
    el("span", { text: t("modals.daily.tabStats") }),
  );

  const archiveTabBtn = el(
    "button",
    {
      id: "daily-hub-tab-archive",
      attrs: {
        type: "button",
        role: "tab",
        "aria-controls": "daily-hub-panel-archive",
        "aria-selected": "false",
        tabindex: "-1",
      },
      on: {
        click: () => setActiveTab("archive", false),
      },
    },
    el("span", { text: t("modals.daily.tabArchive") }),
  );

  const tabList = el(
    "div",
    {
      id: "daily-hub-tablist",
      className:
        "grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-slate-900/80 border border-white/10 mb-4",
      attrs: {
        role: "tablist",
        "aria-label": t("modals.daily.tabListAria"),
      },
      on: {
        keydown: (ev) => {
          if (
            ev.key === "ArrowLeft" ||
            ev.key === "ArrowRight" ||
            ev.key === "Home" ||
            ev.key === "End"
          ) {
            ev.preventDefault();
            if (ev.key === "Home") {
              setActiveTab("stats", true);
            } else if (ev.key === "End") {
              setActiveTab("archive", true);
            } else {
              setActiveTab(activeTab === "stats" ? "archive" : "stats", true);
            }
          }
        },
      },
    },
    statsTabBtn,
    archiveTabBtn,
  );

  // --- Footer Strip ---
  const setFooterHint = (target: HTMLElement, text: string): void => {
    const parts = text.split(" • ");
    if (parts.length <= 1) {
      target.textContent = text;
      return;
    }
    const children: DomChild[] = [];
    parts.forEach((part, idx) => {
      if (idx > 0) {
        children.push(" ", decorativeSeparator(""), " ");
      }
      children.push(part);
    });
    target.replaceChildren();
    appendChildren(target, children);
  };

  const footerHintEl = el("p", {
    className: "text-[11px] leading-snug text-slate-300",
  });
  setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));

  const footerSwitchBtn = el(
    "button",
    {
      id: "btn-daily-hub-footer-switch",
      className:
        "shrink-0 min-h-[44px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-xs transition whitespace-nowrap",
      attrs: { type: "button" },
      on: {
        click: () => setActiveTab(activeTab === "stats" ? "archive" : "stats", true),
      },
    },
    el("span", { text: t("modals.daily.goToArchive") }),
  );

  const footer = el(
    "div",
    {
      className:
        "rounded-2xl bg-slate-900/75 border border-white/10 p-3 flex items-center justify-between gap-2.5",
    },
    el(
      "div",
      { className: "flex items-center gap-2 min-w-0" },
      icon(Calendar, "w-4 h-4 text-amber-400/85 shrink-0"),
      footerHintEl,
    ),
    footerSwitchBtn,
  );

  const ACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 font-extrabold text-xs shadow-md transition";
  const INACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-transparent hover:bg-white/5 text-slate-300 font-semibold text-xs transition";

  const setActiveTab = (nextTab: DailyHubTab, moveFocus: boolean): void => {
    activeTab = nextTab;
    onTabChange?.(nextTab);
    const isStats = nextTab === "stats";

    statsTabBtn.className = isStats ? ACTIVE_TAB_CLASS : INACTIVE_TAB_CLASS;
    statsTabBtn.setAttribute("aria-selected", String(isStats));
    statsTabBtn.tabIndex = isStats ? 0 : -1;

    archiveTabBtn.className = !isStats ? ACTIVE_TAB_CLASS : INACTIVE_TAB_CLASS;
    archiveTabBtn.setAttribute("aria-selected", String(!isStats));
    archiveTabBtn.tabIndex = !isStats ? 0 : -1;

    statsPanel.hidden = !isStats;
    archivePanel.hidden = isStats;

    if (isStats) {
      setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));
      footerSwitchBtn.textContent = t("modals.daily.goToArchive");
      footerSwitchBtn.hidden = stats.played === 0;
    } else {
      setFooterHint(footerHintEl, t("modals.daily.footerArchiveHint"));
      footerSwitchBtn.textContent = t("modals.daily.backToStats");
      footerSwitchBtn.hidden = false;
    }

    if (moveFocus) {
      (isStats ? statsTabBtn : archiveTabBtn).focus();
    }
  };

  setActiveTab(initialTab, false);

  const body = el("div", { className: "flex flex-col" }, tabList, statsPanel, archivePanel);

  dialogHandle = createAccessibleDialog(container, {
    id: "daily-hub-modal",
    titleId: "daily-hub-modal-title",
    titleContent: [
      t("modals.daily.hubTitlePrefix"),
      el(
        "span",
        {
          className:
            "inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/5 border border-white/10 text-xs font-bold text-slate-200 align-middle",
        },
        renderCountryLabel(countryMeta),
      ),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0",
      },
      icon(Calendar, "w-5 h-5"),
    ),
    body,
    footer,
    closeLabel: t("modals.daily.closeHubAria"),
    maxWidthClass: "max-w-lg",
    initialFocus: initialTab === "archive" ? archiveTabBtn : statsTabBtn,
    onClose,
  });

  return dialogHandle;
}

/**
 * Opens an accessible native `<dialog>` guide explaining how to add Namesis
 * to the Home Screen from iOS / iPadOS Safari.
 */
export function openIosInstallGuideModal(
  container: HTMLElement,
  onClose?: () => void,
): ModalHandle {
  let dialogHandle: ModalHandle | null = null;

  const desc = el(
    "p",
    {
      id: "ios-install-guide-desc",
      className: "text-sm text-slate-300 leading-relaxed mb-3",
    },
    t("pwa.iosModalDescPrefix"),
    el("bdi", {
      className: "font-bold text-white",
      attrs: { dir: "ltr", lang: "en" },
      text: "Safari",
    }),
    t("pwa.iosModalDescSuffix"),
  );

  const iosStep2Label = t("pwa.iosStep2Label");
  const englishIosStep2Hint = "Add to Home Screen";
  const showEnglishIosStep2Hint =
    iosStep2Label.trim().toLowerCase() !== englishIosStep2Hint.toLowerCase();

  const steps: ReadonlyArray<{
    num: string;
    iconNode: HTMLElement;
    title: string;
    descNodes: readonly DomChild[];
  }> = [
    {
      num: "1",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-400/35 text-sky-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(Share, "w-4 h-4"),
      ),
      title: t("pwa.iosStep1Title"),
      descNodes: [
        t("pwa.iosStep1DescPrefix"),
        el("bdi", {
          className: "font-semibold text-slate-100",
          attrs: { dir: "ltr", lang: "en" },
          text: "Safari",
        }),
        t("pwa.iosStep1DescSuffix"),
      ],
    },
    {
      num: "2",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(SquarePlus, "w-4 h-4"),
      ),
      title: t("pwa.iosStep2Title"),
      descNodes: [
        t("pwa.iosStep2DescPrefix"),
        el("span", {
          className: "font-semibold text-slate-100",
          text: iosStep2Label,
        }),
        ...(showEnglishIosStep2Hint
          ? [
              " (",
              el("bdi", {
                className: "font-semibold text-slate-200",
                attrs: { dir: "ltr", lang: "en" },
                text: englishIosStep2Hint,
              }),
              ")",
            ]
          : []),
        t("pwa.iosStep2DescSuffix"),
      ],
    },
    {
      num: "3",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-400/35 text-emerald-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(Check, "w-4 h-4"),
      ),
      title: t("pwa.iosStep3Title"),
      descNodes: [
        t("pwa.iosStep3DescPrefix"),
        el("bdi", {
          className: "font-bold text-white",
          attrs: { dir: "ltr", lang: "en" },
          text: "Namesis",
        }),
        t("pwa.iosStep3DescSuffix"),
      ],
    },
  ];

  const stepsList = el(
    "ol",
    { className: "space-y-2.5" },
    ...steps.map((step) =>
      el(
        "li",
        {
          className:
            "flex items-start gap-3 rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3 py-3",
        },
        el("span", {
          className:
            "shrink-0 w-6 h-6 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 font-black text-xs flex items-center justify-center mt-1.5",
          text: step.num,
        }),
        step.iconNode,
        el(
          "div",
          { className: "space-y-0.5 min-w-0 flex-1" },
          el("div", { className: "font-bold text-white text-sm sm:text-base", text: step.title }),
          el(
            "p",
            { className: "text-xs sm:text-sm text-slate-300 leading-snug" },
            ...step.descNodes,
          ),
        ),
      ),
    ),
  );

  const body = el("div", { className: "space-y-1" }, desc, stepsList);

  const doneBtn = el("button", {
    id: "btn-ios-install-guide-done",
    className:
      "w-full min-h-[44px] rounded-2xl btn-primary-glow text-white font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2 transition",
    attrs: { type: "button" },
    text: t("pwa.iosModalDone"),
    on: {
      click: () => {
        dialogHandle?.close();
      },
    },
  });

  dialogHandle = createAccessibleDialog(container, {
    id: "ios-install-guide-dialog",
    titleId: "ios-install-guide-title",
    titleContent: [
      t("pwa.iosModalTitlePrefix"),
      el("bdi", { attrs: { dir: "ltr", lang: "en" }, text: "Namesis" }),
      t("pwa.iosModalTitleSuffix"),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
      },
      icon(Smartphone, "w-5 h-5"),
    ),
    descriptionId: "ios-install-guide-desc",
    body,
    footer: doneBtn,
    closeLabel: t("pwa.iosModalCloseAria"),
    maxWidthClass: "max-w-md",
    initialFocus: doneBtn,
    onClose,
  });

  return dialogHandle;
}

export interface HostShortcutsModalOptions {
  showFullscreenShortcut?: boolean;
  onClose?: () => void;
}

/**
 * Opens the Host Shortcuts reference dialog listing layout-independent
 * presentation keyboard shortcuts with LTR keycap badges.
 */
export function openHostShortcutsModal(
  container: HTMLElement,
  options: HostShortcutsModalOptions = {},
): ModalHandle {
  const rows: Array<{ keys: string; descKey: TranslationKey }> = [
    { keys: "Space / Enter", descKey: "modals.shortcuts.advance" },
    { keys: "P", descKey: "modals.shortcuts.pause" },
    { keys: "+ / =", descKey: "modals.shortcuts.extend" },
    { keys: "Alt + M", descKey: "modals.shortcuts.mute" },
  ];

  if (options.showFullscreenShortcut) {
    rows.push({ keys: "F", descKey: "modals.shortcuts.fullscreen" });
  }

  rows.push({ keys: "?", descKey: "modals.shortcuts.toggle" });

  const list = el(
    "ul",
    { className: "space-y-2.5", id: "host-shortcuts-list" },
    ...rows.map((row) =>
      el(
        "li",
        {
          className:
            "flex items-center justify-between gap-4 rounded-xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2.5",
        },
        el("kbd", {
          className:
            "px-2 py-1 rounded-md bg-white/10 border border-white/15 font-mono text-xs font-semibold text-slate-100 whitespace-nowrap shrink-0",
          text: row.keys,
          attrs: { dir: "ltr" },
        }),
        el("span", {
          className: "text-sm font-medium text-slate-200 text-end",
          text: t(row.descKey),
        }),
      ),
    ),
  );

  return createAccessibleDialog(container, {
    id: "host-shortcuts-dialog",
    titleId: "host-shortcuts-title",
    titleText: t("modals.shortcuts.title"),
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
      },
      icon(Keyboard, "w-5 h-5"),
    ),
    body: list,
    closeLabel: t("modals.shortcuts.closeAria"),
    maxWidthClass: "max-w-md",
    onClose: options.onClose,
  });
}
