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
  ArrowLeftRight,
  Calendar,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clock,
  Copy,
  Download,
  Eye,
  Filter,
  Flame,
  Keyboard,
  LoaderCircle,
  Play,
  QrCode,
  RefreshCw,
  Share,
  Smartphone,
  Sparkles,
  SquarePlus,
  TriangleAlert,
  Trophy,
  Upload,
  X,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getLoadedNameCount } from "@/data/namesMeta";
import { type CountryCalibrationInput, getCountryCalibration } from "@/engine/calibration";
import { getConstraintById } from "@/engine/constraints";
import {
  buildDailyArchiveMonthGrid,
  findNearestMonthWithUnplayedDaily,
  findNextUnplayedDailyDateKey,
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
  applyStatsBackup,
  type BackupErrorCode,
  type BackupRestoreMode,
  collectLocalStatsBackup,
  decodeTransferCode,
  encodeTransferCode,
  parseBackupJson,
  type StatsBackupEnvelopeV1,
  type StatsBackupSummary,
  serializeBackupJson,
} from "@/network/statsBackup";
import {
  type DailyChallengeResult,
  type DailyChallengeStorage,
  type DailyRoundDetail,
  getDailyResultForDate,
  loadDailyChallengeState,
} from "@/network/storage";
import type { DailyChallengeDeepLink } from "@/network/url";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type GameCountry, type UiLocale } from "@/types";
import { announceAssertive, announcePolite, mountAnnouncerScope } from "./announcer";
import { applyCountryNameAttributes, renderCanonicalizedName } from "./bidi";
import {
  type BlockedPlayerInfo,
  createBlockedPlayersListController,
} from "./components/blockedPlayersList";
import { createDailyChallengeComparisonCard } from "./components/dailyChallengeComparison";
import { createDailyRarityGrid } from "./components/dailyRarityGrid";
import { createInvitePanel } from "./components/invitePanel";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  renderStatusBadgeContent,
  type StatusBadge,
} from "./components/roundBadges";
import { createScorecardShareButton } from "./components/scorecardShareButton";
import { createDailyRolloverController, type DailyRolloverController } from "./dailyRollover";
import {
  appendChildren,
  type DomChild,
  decorativeIcon,
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  renderCountryLabel,
  setDisabledPreservingFocus,
} from "./dom";
import {
  applyBackgroundInert,
  type DialogRole,
  getFocusableElements,
  type ModalHandle,
  openExitConfirmModal,
  restoreDialogOverlays,
  trapFocusOnTab,
} from "./exitConfirmDialog";
import type { IosInstallBrowser } from "./pwaInstall";
import { createShareActionRow } from "./shareIntents";

export { type DialogRole, type ModalHandle, openExitConfirmModal };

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
          "namesis-dialog-header shrink-0 flex items-center justify-between gap-3 pb-4 border-b border-slate-700/60",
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
        className: "namesis-dialog-scroll-wrapper relative flex-1 min-h-0 flex flex-col",
        attrs: { "data-scroll-fade": "false" },
      },
      scrollBody,
      scrollFade,
    );

    dialogContent = [
      header,
      scrollWrapper,
      ...(config.footer
        ? [
            el(
              "div",
              { className: "namesis-dialog-footer shrink-0 pt-3 border-t border-slate-700/60" },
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
      className: `namesis-dialog namesis-dialog-max-h glass-card-highlight w-[calc(100%-0.5rem)] sm:w-[calc(100%-2rem)] ${config.maxWidthClass ?? "max-w-lg"} rounded-3xl ${config.centered ? "p-6" : "px-2.5 py-5 sm:p-6"} shadow-2xl flex flex-col overflow-hidden text-slate-50`,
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
  const steps: ReadonlyArray<{ num: string; title: string; titleGlyph?: string; desc: string }> = [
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
      titleGlyph: "💥",
      desc: t("modals.htp.step3Desc"),
    },
    {
      num: "4",
      title: t("modals.htp.step4Title"),
      titleGlyph: "💎",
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
          el(
            "div",
            { className: "font-bold text-white text-base" },
            step.title,
            ...(step.titleGlyph ? [" ", decorativeIcon(step.titleGlyph)] : []),
          ),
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
    badgeGlyph: ex.badgeGlyph,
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
          el(
            "div",
            { className: "text-xs font-bold" },
            ex.badge,
            " ",
            decorativeIcon(ex.badgeGlyph),
          ),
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

export interface RoomInviteModalHandle extends ModalHandle {
  updateLockState: (isLocked: boolean) => void;
  updateSpectatorsAllowed: (allowSpectators: boolean) => void;
  updateHideRoomCode: (hideRoomCode: boolean) => void;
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
    hideRoomCode?: boolean;
    onToggleHideRoomCode?: () => void;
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
    hideRoomCode: options.hideRoomCode,
    onToggleHideRoomCode: options.onToggleHideRoomCode,
    ids: {
      roomCode: "modal-invite-room-code",
      copyCodeBtn: "btn-modal-copy-code",
      qrImg: "modal-invite-qr-img",
      qrPlaceholder: "modal-invite-qr-placeholder",
      qrRevealBtn: "btn-modal-reveal-qr",
      localWarning: "modal-invite-local-warning",
      copyLinkBtn: "btn-modal-copy-invite",
      shareLinkBtn: "btn-modal-share-invite",
      whatsappBtn: "btn-modal-invite-whatsapp",
      telegramBtn: "btn-modal-invite-telegram",
      xBtn: "btn-modal-invite-x",
      lockToggleBtn: "btn-modal-room-lock",
      spectatorsToggleBtn: "btn-modal-allow-spectators",
      hideCodeToggleBtn: "btn-modal-hide-room-code",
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
    updateHideRoomCode: (hideRoomCode: boolean) => {
      invitePanel.update(
        options.roomCode,
        options.baseUrl,
        undefined,
        undefined,
        options.country,
        hideRoomCode,
      );
    },
  };
}

export interface BlockedPlayersModalHandle extends ModalHandle {
  updateBlockedPlayers: (blockedPlayers: readonly BlockedPlayerInfo[]) => void;
}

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
  let dialogHandle: ModalHandle | null = null;

  const subtitle = el("p", {
    id: "modal-blocked-players-desc",
    className: "text-xs sm:text-sm text-slate-300 leading-relaxed",
    text: t("modals.blocked.subtitle"),
  });

  const listWrap = el("div", {
    className: "space-y-2.5",
  });

  const blockedPlayersController = createBlockedPlayersListController({
    initialBlockedPlayers: options.blockedPlayers,
    variant: "modal",
    unblockAllButtonId: "btn-modal-unblock-all-players",
    maxRefreshMs: 30_000,
    minRefreshMs: 250,
    onEmpty: () => {
      listWrap.replaceChildren();
      dialogHandle?.close();
    },
    onRender: (headerRow, rowsList) => {
      listWrap.replaceChildren(headerRow, rowsList);
    },
    onUnblockPlayer: options.onUnblockPlayer,
    onUnblockAllPlayers: options.onUnblockAllPlayers,
  });

  blockedPlayersController.render();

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
      blockedPlayersController.dispose();
      options.onClose?.();
    },
  });
  dialogHandle = dialog;

  return {
    ...dialog,
    updateBlockedPlayers: (blockedPlayers: readonly BlockedPlayerInfo[]) => {
      blockedPlayersController.update(blockedPlayers);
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
  onPlayTodayDaily?: () => void;
  onClose?: () => void;
}

function formatDailyReviewPopulation(
  count: number,
  country: GameCountry,
  locale: UiLocale,
): string {
  if (count <= 0) return "";
  const countryMeta = getCountryMeta(country, locale);
  if (count < 100) {
    return countryMeta.formatOnlyInCountry(formatNumber(count), locale);
  }
  return countryMeta.formatCountInCountry(formatNumber(count));
}

function getDailyReviewBadge(detail: DailyRoundDetail): StatusBadge {
  if (detail.status === "valid" && detail.outcome !== "miss") {
    return getRarityTierBadge(detail.outcome, {
      legendaryBorderClass: "border-violet-400/50",
    });
  }
  if (detail.status === "no_submission") {
    return {
      text: t("modals.daily.tierMiss"),
      className: "border-slate-700 bg-slate-800 text-slate-400",
    };
  }
  return getNonValidStatusBadge(detail.status);
}

function createDailyRoundBreakdownSection(
  result: DailyChallengeResult,
  country: GameCountry,
  activeLocale: UiLocale,
): HTMLElement {
  const details = result.roundDetails;
  const hasDetails = Array.isArray(details) && details.length > 0;
  const chevron = icon(
    ChevronDown,
    "w-4 h-4 text-slate-400 transition-transform duration-200 shrink-0",
  );

  const panelContent: HTMLElement = hasDetails
    ? el(
        "ul",
        {
          id: "daily-modal-review-list",
          className: "divide-y divide-slate-800/90 text-start",
        },
        ...details.map((detail, index) => {
          const roundNum = index + 1;
          const constraintLabel = getConstraintById(
            detail.constraintId,
            country,
            activeLocale,
          ).label;
          const populationText = formatDailyReviewPopulation(detail.count, country, activeLocale);
          const badge = getDailyReviewBadge(detail);
          const nameColorClass =
            detail.status === "valid" && detail.outcome === "legendary"
              ? "text-amber-300"
              : detail.status === "valid"
                ? "text-slate-100"
                : "text-slate-300";

          const nameNode =
            detail.status === "no_submission"
              ? el("span", {
                  className: "italic text-slate-500 truncate",
                  text: t("modals.daily.noSubmission"),
                })
              : applyCountryNameAttributes(
                  el(
                    "span",
                    { className: `font-bold truncate ${nameColorClass}` },
                    renderCanonicalizedName(
                      detail.submittedName,
                      detail.canonicalName,
                      detail.status,
                      country,
                    ),
                  ),
                  country,
                );

          return el(
            "li",
            {
              className:
                "px-3.5 py-1.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 text-xs",
              dataset: {
                dailyReviewRound: String(roundNum),
                dailyReviewStatus: detail.status,
                dailyReviewOutcome: detail.outcome,
              },
            },
            el(
              "div",
              { className: "flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 min-w-0" },
              el("span", {
                className:
                  "px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold text-[11px] shrink-0 whitespace-nowrap",
                text: t("modals.daily.roundShort", { round: formatNumber(roundNum) }),
              }),
              el("span", {
                className:
                  "px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 text-[11px] font-medium shrink-0 whitespace-nowrap",
                text: constraintLabel,
              }),
              nameNode,
              populationText
                ? el("span", {
                    className: "text-[11px] text-slate-400 shrink-0 whitespace-nowrap",
                    text: populationText,
                  })
                : null,
            ),
            el(
              "div",
              { className: "flex items-center gap-2 shrink-0 ms-auto" },
              el(
                "span",
                {
                  className: `px-2 py-0.5 rounded-full border text-[11px] font-semibold whitespace-nowrap ${badge.className}`,
                },
                renderStatusBadgeContent(badge),
              ),
              detail.points > 0
                ? el(
                    "span",
                    {
                      className:
                        "min-w-[3.5rem] text-end font-bold text-slate-100 tabular-nums whitespace-nowrap",
                    },
                    el("bdi", {
                      attrs: { dir: "ltr" },
                      text: `+${formatNumber(detail.points)}`,
                    }),
                    t("podium.pointsSuffix"),
                  )
                : el("span", {
                    className:
                      "min-w-[3.5rem] text-end font-medium text-slate-500 tabular-nums whitespace-nowrap",
                    text: t("podium.zeroPoints"),
                  }),
            ),
          );
        }),
      )
    : el("p", {
        id: "daily-modal-review-legacy",
        className: "px-4 py-3 text-xs text-slate-400 text-start",
        text: t("modals.daily.legacyDetailsUnavailable"),
      });

  const panel = el(
    "div",
    {
      id: "daily-modal-review-panel",
      className: "hidden border-t border-slate-800/90",
    },
    panelContent,
  );

  const toggleBtn = el(
    "button",
    {
      id: "btn-daily-modal-review-toggle",
      className:
        "w-full px-4 py-2.5 flex items-center justify-between gap-3 text-start hover:bg-white/[0.03] transition-colors",
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-controls": "daily-modal-review-panel",
      },
      on: {
        click: () => {
          const isExpanded = toggleBtn.getAttribute("aria-expanded") === "true";
          const nextExpanded = !isExpanded;
          toggleBtn.setAttribute("aria-expanded", String(nextExpanded));
          panel.classList.toggle("hidden", !nextExpanded);
          chevron.classList.toggle("rotate-180", nextExpanded);
        },
      },
    },
    el(
      "div",
      { className: "min-w-0 flex-1 text-start" },
      el("div", {
        className: "text-xs font-bold text-slate-100 tracking-wide",
        text: t("modals.daily.reviewTitle", { count: formatNumber(result.rounds.length) }),
      }),
      el("div", {
        className: "text-[11px] text-slate-400",
        text: t("modals.daily.reviewSubtitle"),
      }),
    ),
    chevron,
  );

  return el(
    "section",
    {
      id: "daily-modal-review-card",
      className: "rounded-xl bg-slate-950/75 border border-slate-700/60 overflow-hidden text-start",
    },
    toggleBtn,
    panel,
  );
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

  let handle: ModalHandle | null = null;
  let rolloverController: DailyRolloverController | null = null;
  let countdownBox: HTMLElement | null = null;
  if (!isArchive) {
    const countdownTextEl = el("bdi", {
      id: "daily-modal-countdown",
      className: "font-black text-amber-200 tabular-nums",
      attrs: { dir: "ltr" },
      text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
    });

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

    const initialCountdownBox = countdownBox;
    rolloverController = createDailyRolloverController({
      renderedDateKey: result.dateKey,
      country,
      onTick: (formatted) => {
        countdownTextEl.textContent = formatted;
      },
      onRollover: () => {
        const rolloverBtn = el(
          "button",
          {
            id: "btn-daily-modal-rollover",
            className:
              "w-full min-h-[44px] rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-sm px-4 inline-flex items-center justify-center gap-2 shadow-lg shadow-amber-500/20 transition cursor-pointer",
            attrs: { type: "button" },
            on: {
              click: () => {
                handle?.close();
                options.onPlayTodayDaily?.();
              },
            },
          },
          icon(Sparkles, "w-4 h-4 shrink-0"),
          el("span", { text: t("modals.daily.rolloverPlayBtn") }),
        );
        initialCountdownBox.replaceWith(rolloverBtn);
      },
    });
  }

  const stopTimer = (): void => {
    rolloverController?.dispose();
    rolloverController = null;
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
          isArchive,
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
    onPopupBlockedCopied: (message) => onNotify(message),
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
    { className: "space-y-3 text-center" },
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
        " ",
        decorativeIcon("✓"),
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
        className: "rounded-2xl bg-slate-900/75 border border-amber-400/30 p-3.5 space-y-2",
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
        !isArchive && bestStreak > 1 ? decorativeSeparator() : null,
        !isArchive && bestStreak > 1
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
    createDailyRoundBreakdownSection(result, country, activeLocale),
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
    maxWidthClass: "max-w-[560px]",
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
  onOpenBackup?: () => void;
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

type ArchiveDateFormatKind = "month" | "date";

const archiveDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getArchiveDateFormatter(
  locale: UiLocale,
  kind: ArchiveDateFormatKind,
): Intl.DateTimeFormat {
  const intlLocale = locale === "he" ? "he-IL" : "en-US";
  const cacheKey = `${intlLocale}:${kind}`;
  let formatter = archiveDateFormatters.get(cacheKey);
  if (!formatter) {
    formatter =
      kind === "month"
        ? new Intl.DateTimeFormat(intlLocale, {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
          })
        : new Intl.DateTimeFormat(intlLocale, {
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
          });
    archiveDateFormatters.set(cacheKey, formatter);
  }
  return formatter;
}

export function resetArchiveDateFormatterCacheForTests(): void {
  archiveDateFormatters.clear();
}

function formatArchiveMonthLabel(year: number, month: number, locale: UiLocale): string {
  return getArchiveDateFormatter(locale, "month").format(new Date(Date.UTC(year, month - 1, 1)));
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
  return getArchiveDateFormatter(locale, "date").format(new Date(Date.UTC(year, month - 1, day)));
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

  const openBackupFromHub = (): void => {
    if (options.onOpenBackup) {
      options.onOpenBackup();
      return;
    }
    dialogHandle?.close();
    openStatsBackupModal(container, {
      onBack: () => {
        openDailyHubModal(container, {
          ...options,
          storage: loadDailyChallengeState(undefined, country),
          initialTab: "stats",
        });
      },
      onRestored: () => {
        openDailyHubModal(container, {
          ...options,
          storage: loadDailyChallengeState(undefined, country),
          initialTab: "stats",
        });
      },
    });
  };

  const backupTriggerBtn = el(
    "button",
    {
      id: "btn-daily-hub-backup",
      className:
        stats.played === 0
          ? "min-h-[44px] px-4 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-100 font-bold text-xs inline-flex items-center justify-center gap-2 transition"
          : "w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: { click: openBackupFromHub },
    },
    icon(ArrowLeftRight, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.daily.backupTransferBtn") }),
  );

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
      el(
        "div",
        { className: "flex flex-wrap items-center justify-center gap-2 pt-1" },
        emptyArchiveCtaBtn,
        backupTriggerBtn,
      ),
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
      backupTriggerBtn,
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

  // --- Archive Panel (Monthly Calendar) ---
  let archivePanelChildren: DomChild[];
  let selectedDayBar: HTMLElement | null = null;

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
    let unplayedOnly = false;
    let nearestUnplayedMonth: { monthKey: string; dateKey: string } | null = null;
    const nextUnplayedDateKey = findNextUnplayedDailyDateKey(todayDateKey, storage.history);
    const isAllCaughtUp = nextUnplayedDateKey === null;

    const getUnplayedToggleClass = (pressed: boolean): string =>
      pressed
        ? "min-h-[44px] px-3 py-1.5 rounded-xl bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/60 text-amber-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
        : "min-h-[44px] px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap";

    const unplayedToggleBtn = el(
      "button",
      {
        id: "daily-archive-unplayed-toggle",
        className: getUnplayedToggleClass(false),
        attrs: {
          type: "button",
          "aria-pressed": "false",
        },
      },
      icon(Filter, "w-3.5 h-3.5 shrink-0"),
      el("span", { text: t("modals.daily.unplayedOnlyFilter") }),
    );

    const playNextUnplayedBtn = el(
      "button",
      {
        id: "daily-archive-play-next",
        className:
          "min-h-[44px] px-3.5 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5 transition-colors shadow-sm whitespace-nowrap",
        attrs: {
          type: "button",
          hidden: isAllCaughtUp,
        },
        dataset: nextUnplayedDateKey ? { nextUnplayedDateKey } : {},
        on: {
          click: () => {
            if (!nextUnplayedDateKey) return;
            dialogHandle?.close();
            onPlayDate(nextUnplayedDateKey);
          },
        },
      },
      icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
      el("span", { text: t("modals.daily.playNextUnplayed") }),
    );

    const allCaughtUpStatusEl = el(
      "div",
      {
        id: "daily-archive-all-caught-up",
        className:
          "inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/15 border border-emerald-400/35 px-3 py-2 text-xs font-bold text-emerald-200",
        attrs: {
          role: "status",
          hidden: !isAllCaughtUp,
        },
      },
      icon(Check, "w-3.5 h-3.5 text-emerald-400 shrink-0"),
      el("span", { text: t("modals.daily.allCaughtUp") }),
    );

    const monthEmptyJumpBtn = el("button", {
      id: "daily-archive-jump-unplayed-month",
      className:
        "min-h-[44px] px-3 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5 transition-colors shadow-sm whitespace-nowrap shrink-0",
      attrs: { type: "button" },
      on: {
        click: () => {
          if (!nearestUnplayedMonth) return;
          displayedMonthKey = nearestUnplayedMonth.monthKey;
          selectedDateKey = nearestUnplayedMonth.dateKey;
          renderMonth({ announceMonth: true, focusSelected: true });
        },
      },
    });

    const monthEmptyBannerEl = el(
      "div",
      {
        id: "daily-archive-month-empty-banner",
        className:
          "rounded-xl bg-slate-900/80 border border-amber-400/30 px-3 py-2 flex items-center justify-between gap-2 flex-wrap",
        attrs: {
          role: "status",
          hidden: true,
        },
      },
      el("span", {
        className: "text-xs font-medium text-slate-200",
        text: t("modals.daily.noUnplayedInMonth"),
      }),
      monthEmptyJumpBtn,
    );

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
          "min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 px-2 sm:px-3 py-1.5 text-xs sm:text-sm font-bold text-white cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400",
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
        "px-2 sm:px-2.5 py-1 rounded-full bg-amber-400/15 border border-amber-400/30 text-amber-300 text-[11px] sm:text-xs font-bold tracking-tight tabular-nums whitespace-nowrap",
    });

    const weekdayHeaderRow = el(
      "div",
      {
        className: "grid grid-cols-7 gap-1 sm:gap-1.5 text-center pt-0.5",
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
      className: "grid grid-cols-7 gap-1 sm:gap-1.5",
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

    selectedDayBar = el(
      "div",
      {
        id: "daily-archive-selected-bar",
        className:
          "bg-slate-900/80 border border-white/10 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3",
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
      isDimmed: boolean,
    ): string => {
      const base =
        "min-h-11 sm:min-h-12 py-1 w-full rounded-xl flex flex-col items-center justify-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400";
      const dimSuffix = isDimmed ? " opacity-35 hover:opacity-55" : "";
      if (isSelected) {
        return isCompleted
          ? `${base} bg-emerald-500/25 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)] gap-0.5${dimSuffix}`
          : `${base} bg-amber-400/15 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)]`;
      }
      if (isCompleted) {
        return isToday
          ? `${base} bg-emerald-500/15 border-2 border-amber-400/75 hover:bg-emerald-500/20 gap-0.5${dimSuffix}`
          : `${base} bg-emerald-500/15 border border-emerald-500/40 hover:bg-emerald-500/20 gap-0.5${dimSuffix}`;
      }
      if (isToday) {
        return unplayedOnly
          ? `${base} bg-amber-400/15 border-2 border-amber-400/85 hover:bg-amber-400/20`
          : `${base} bg-amber-400/[0.06] border-2 border-amber-400/75 hover:bg-amber-400/15`;
      }
      return unplayedOnly
        ? `${base} bg-amber-400/[0.08] border border-amber-300/35 hover:bg-amber-400/15`
        : `${base} bg-white/[0.04] border border-white/[0.07] hover:bg-white/[0.09]`;
    };

    const getDayNumberClass = (
      isCompleted: boolean,
      isToday: boolean,
      isSelected: boolean,
    ): string =>
      isCompleted || isSelected || isToday || unplayedOnly
        ? "text-sm font-bold text-white leading-none tabular-nums"
        : "text-sm font-medium text-slate-200 leading-none tabular-nums";

    interface RenderedDayEntry {
      button: HTMLButtonElement;
      dayNumberEl: HTMLSpanElement;
      isCompleted: boolean;
      isToday: boolean;
    }

    const renderedDayEntries = new Map<string, RenderedDayEntry>();

    const applyDaySelectionState = (entry: RenderedDayEntry, isSelected: boolean): void => {
      const isDimmed = unplayedOnly && entry.isCompleted;
      entry.button.setAttribute("aria-pressed", isSelected ? "true" : "false");
      entry.button.setAttribute("tabindex", isSelected ? "0" : "-1");
      entry.button.dataset["archiveDimmed"] = isDimmed ? "true" : "false";
      entry.button.className = getDayButtonClass(
        entry.isCompleted,
        entry.isToday,
        isSelected,
        isDimmed,
      );
      entry.dayNumberEl.className = getDayNumberClass(entry.isCompleted, entry.isToday, isSelected);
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

    const selectDayInCurrentMonth = (
      nextDateKey: string,
      options: { focusSelected?: boolean } = {},
    ): void => {
      const previousDateKey = selectedDateKey;
      if (previousDateKey === nextDateKey) return;

      const prevEntry = renderedDayEntries.get(previousDateKey);
      const nextEntry = renderedDayEntries.get(nextDateKey);
      selectedDateKey = nextDateKey;

      if (!prevEntry || !nextEntry) {
        renderMonth({ focusSelected: options.focusSelected });
        announceSelectedDay(nextDateKey);
        return;
      }

      applyDaySelectionState(prevEntry, false);
      applyDaySelectionState(nextEntry, true);
      renderSelectedDayBar();

      if (options.focusSelected) {
        nextEntry.button.focus();
      }
      announceSelectedDay(nextDateKey);
    };

    const renderMonth = (
      options: { announceMonth?: boolean; focusSelected?: boolean } = {},
    ): void => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      renderedDayEntries.clear();

      displayedMonthKey = grid.monthKey;
      monthSelect.value = grid.monthKey;

      jumpTodayBtn.hidden = grid.monthKey === todayMonthKey;

      const unplayedInMonth = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) === null,
      );

      if (!grid.validDateKeys.includes(selectedDateKey)) {
        selectedDateKey =
          unplayedOnly && unplayedInMonth.length > 0
            ? (unplayedInMonth[unplayedInMonth.length - 1] ?? todayDateKey)
            : grid.monthKey === todayMonthKey
              ? todayDateKey
              : (grid.validDateKeys[grid.validDateKeys.length - 1] ?? todayDateKey);
      } else if (
        unplayedOnly &&
        unplayedInMonth.length > 0 &&
        getDailyResultForDate(storage, selectedDateKey) !== null
      ) {
        selectedDateKey = unplayedInMonth[unplayedInMonth.length - 1] ?? selectedDateKey;
      }

      if (unplayedOnly && unplayedInMonth.length === 0 && !isAllCaughtUp) {
        nearestUnplayedMonth = findNearestMonthWithUnplayedDaily(
          grid.monthKey,
          todayDateKey,
          storage.history,
        );
        if (nearestUnplayedMonth) {
          const parsedNearest = parseArchiveMonthKey(nearestUnplayedMonth.monthKey);
          const nearestLabel = parsedNearest
            ? formatArchiveMonthLabel(parsedNearest.year, parsedNearest.month, locale)
            : nearestUnplayedMonth.monthKey;
          monthEmptyJumpBtn.textContent = t("modals.daily.jumpToUnplayedMonth", {
            monthLabel: nearestLabel,
          });
          monthEmptyJumpBtn.dataset["targetMonthKey"] = nearestUnplayedMonth.monthKey;
          monthEmptyJumpBtn.dataset["targetDateKey"] = nearestUnplayedMonth.dateKey;
          monthEmptyBannerEl.hidden = false;
        } else {
          monthEmptyBannerEl.hidden = true;
        }
      } else {
        nearestUnplayedMonth = null;
        monthEmptyBannerEl.hidden = true;
      }

      calendarGridEl.dataset["unplayedFilter"] = unplayedOnly ? "true" : "false";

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
            className: "min-h-11 sm:min-h-12 w-full",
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
                "min-h-11 sm:min-h-12 py-1 w-full rounded-xl bg-white/[0.02] border border-white/[0.04] flex flex-col items-center justify-center text-sm font-medium text-slate-600 opacity-45 cursor-not-allowed",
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

        const dayNumberEl = el("span", {
          className: getDayNumberClass(isCompleted, day.isToday, isSelected),
          text: String(day.dayOfMonth),
        });
        const content: DomChild[] = [dayNumberEl];

        if (isCompleted && day.isToday) {
          content.push(
            " ",
            el(
              "span",
              {
                className:
                  "inline-flex flex-wrap items-center justify-center gap-0.5 max-w-full leading-none mt-0.5",
              },
              icon(Check, "w-2.5 h-2.5 sm:w-3 sm:h-3 text-emerald-400 shrink-0"),
              el("span", {
                className: "text-[0.625rem] font-bold text-amber-400 leading-none",
                text: t("modals.daily.today"),
              }),
            ),
          );
        } else if (isCompleted) {
          content.push(icon(Check, "w-3 h-3 text-emerald-400 shrink-0"));
        } else if (day.isToday) {
          content.push(
            " ",
            el("span", {
              className: "text-[0.625rem] font-bold text-amber-400 leading-none mt-0.5",
              text: t("modals.daily.today"),
            }),
          );
        }

        const visibleDayLabel = day.isToday
          ? `${day.dayOfMonth} ${t("modals.daily.today")}`
          : String(day.dayOfMonth);
        const daySummary = t("modals.daily.daySelectedSr", {
          puzzleNumber: String(day.puzzleNumber ?? 1),
          dateLabel,
          status: statusText,
        });

        const isDimmed = unplayedOnly && isCompleted;
        const dayBtn = el(
          "button",
          {
            className: getDayButtonClass(isCompleted, day.isToday, isSelected, isDimmed),
            attrs: {
              type: "button",
              "aria-current": day.isToday ? "date" : undefined,
              "aria-pressed": isSelected ? "true" : "false",
              "aria-label": `${visibleDayLabel} — ${daySummary}`,
              tabindex: isSelected ? "0" : "-1",
            },
            dataset: {
              dateKey: day.dateKey,
              calendarDate: day.dateKey,
              puzzleNumber: String(day.puzzleNumber ?? 1),
              archiveStatus: isCompleted ? "completed" : "unplayed",
              archiveDimmed: isDimmed ? "true" : "false",
            },
            on: {
              click: () => {
                selectDayInCurrentMonth(day.dateKey, { focusSelected: true });
              },
            },
          },
          ...content,
        );

        renderedDayEntries.set(day.dateKey, {
          button: dayBtn,
          dayNumberEl,
          isCompleted,
          isToday: day.isToday,
        });

        if (isSelected) {
          selectedButtonEl = dayBtn;
        }
        cells.push(dayBtn);
      }

      calendarGridEl.replaceChildren(...cells);
      renderSelectedDayBar();

      // Re-enable any newly available month button first so boundary navigation
      // (including 2-month archives) can transfer focus to the opposite enabled button.
      if (grid.hasPrevMonth) {
        prevMonthBtn.disabled = false;
      }
      if (grid.hasNextMonth) {
        nextMonthBtn.disabled = false;
      }
      setDisabledPreservingFocus(
        prevMonthBtn,
        !grid.hasPrevMonth,
        nextMonthBtn,
        monthSelect,
        selectedButtonEl,
      );
      setDisabledPreservingFocus(
        nextMonthBtn,
        !grid.hasNextMonth,
        prevMonthBtn,
        monthSelect,
        selectedButtonEl,
      );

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

    unplayedToggleBtn.addEventListener("click", () => {
      unplayedOnly = !unplayedOnly;
      unplayedToggleBtn.setAttribute("aria-pressed", unplayedOnly ? "true" : "false");
      unplayedToggleBtn.className = getUnplayedToggleClass(unplayedOnly);
      renderMonth();
      announcePolite(
        t(unplayedOnly ? "modals.daily.filterEnabledSr" : "modals.daily.filterDisabledSr"),
      );
    });

    const findAdjacentUnplayedDateKey = (startKey: string, step: 1 | -1): string | null => {
      let cursor = shiftDateKeyByDays(startKey, step);
      while (cursor >= DAILY_LAUNCH_DATE_KEY && cursor <= todayDateKey) {
        if (getDailyResultForDate(storage, cursor) === null) {
          return cursor;
        }
        cursor = shiftDateKeyByDays(cursor, step);
      }
      return null;
    };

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
        const delta: 1 | -1 = isRtl ? -1 : 1;
        nextKey = unplayedOnly
          ? findAdjacentUnplayedDateKey(currentKey, delta)
          : shiftDateKeyByDays(currentKey, delta);
      } else if (ev.key === "ArrowLeft") {
        const delta: 1 | -1 = isRtl ? 1 : -1;
        nextKey = unplayedOnly
          ? findAdjacentUnplayedDateKey(currentKey, delta)
          : shiftDateKeyByDays(currentKey, delta);
      } else if (ev.key === "ArrowDown") {
        if (unplayedOnly) {
          let candidate = shiftDateKeyByDays(currentKey, 7);
          if (candidate > todayDateKey) candidate = todayDateKey;
          if (
            candidate >= DAILY_LAUNCH_DATE_KEY &&
            getDailyResultForDate(storage, candidate) === null
          ) {
            nextKey = candidate;
          } else {
            nextKey =
              findAdjacentUnplayedDateKey(candidate, 1) ??
              findAdjacentUnplayedDateKey(currentKey, 1);
          }
        } else {
          nextKey = shiftDateKeyByDays(currentKey, 7);
        }
      } else if (ev.key === "ArrowUp") {
        if (unplayedOnly) {
          let candidate = shiftDateKeyByDays(currentKey, -7);
          if (candidate < DAILY_LAUNCH_DATE_KEY) candidate = DAILY_LAUNCH_DATE_KEY;
          if (candidate <= todayDateKey && getDailyResultForDate(storage, candidate) === null) {
            nextKey = candidate;
          } else {
            nextKey =
              findAdjacentUnplayedDateKey(candidate, -1) ??
              findAdjacentUnplayedDateKey(currentKey, -1);
          }
        } else {
          nextKey = shiftDateKeyByDays(currentKey, -7);
        }
      } else if (ev.key === "Home") {
        if (unplayedOnly) {
          const firstUnplayed = grid.validDateKeys.find(
            (key) => getDailyResultForDate(storage, key) === null,
          );
          nextKey = firstUnplayed ?? currentKey;
        } else {
          nextKey = grid.validDateKeys[0] ?? currentKey;
        }
      } else if (ev.key === "End") {
        if (unplayedOnly) {
          const unplayedKeys = grid.validDateKeys.filter(
            (key) => getDailyResultForDate(storage, key) === null,
          );
          nextKey = unplayedKeys[unplayedKeys.length - 1] ?? currentKey;
        } else {
          nextKey = grid.validDateKeys[grid.validDateKeys.length - 1] ?? currentKey;
        }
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
      if (targetMonth && targetMonth !== displayedMonthKey) {
        selectedDateKey = nextKey;
        displayedMonthKey = targetMonth;
        renderMonth({ announceMonth: true, focusSelected: true });
      } else {
        selectDayInCurrentMonth(nextKey, { focusSelected: true });
      }
    });

    renderMonth();

    const navBar = el(
      "div",
      { className: "flex items-center justify-between gap-1.5 sm:gap-2 flex-wrap" },
      el(
        "div",
        { className: "flex items-center gap-1 sm:gap-1.5" },
        prevMonthBtn,
        monthSelect,
        nextMonthBtn,
      ),
      el("div", { className: "flex items-center gap-2 ms-auto" }, jumpTodayBtn, monthCounterBadge),
    );

    const filterBar = el(
      "div",
      {
        id: "daily-archive-filter-bar",
        className: "flex items-center justify-between gap-2 flex-wrap",
      },
      unplayedToggleBtn,
      el(
        "div",
        { className: "flex items-center gap-2 ms-auto" },
        playNextUnplayedBtn,
        allCaughtUpStatusEl,
      ),
    );

    const streakCaptionEl = el("p", {
      id: "daily-archive-streak-caption",
      className: "text-center text-[11px] leading-snug text-slate-400 pt-0.5",
    });
    setFooterHint(streakCaptionEl, t("modals.daily.footerArchiveHint"));

    archivePanelChildren = [
      el(
        "section",
        {
          className: "flex flex-col gap-2.5 sm:gap-3",
          attrs: { "aria-label": t("modals.daily.calendarRegionAria") },
        },
        navBar,
        filterBar,
        monthEmptyBannerEl,
        weekdayHeaderRow,
        calendarGridEl,
        streakCaptionEl,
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

  const statsFooterStrip = el(
    "div",
    {
      id: "daily-hub-stats-footer",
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

  const footer = el("div", { className: "w-full" }, statsFooterStrip, selectedDayBar);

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
      statsFooterStrip.hidden = false;
      if (selectedDayBar) {
        selectedDayBar.hidden = true;
      }
      setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));
      footerSwitchBtn.textContent = t("modals.daily.goToArchive");
      footerSwitchBtn.hidden = stats.played === 0;
    } else {
      statsFooterStrip.hidden = true;
      if (selectedDayBar) {
        selectedDayBar.hidden = false;
      }
    }

    if (dialogHandle) {
      dialogHandle.element.dataset["activeTab"] = nextTab;
      const footerWrapper =
        dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
      if (footerWrapper) {
        footerWrapper.hidden = !isStats && !selectedDayBar;
      }
      const scrollBodyEl = dialogHandle.element.querySelector<HTMLElement>(
        ".namesis-dialog-scroll-body",
      );
      scrollBodyEl?.dispatchEvent(new Event("scroll"));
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

  dialogHandle.element.dataset["activeTab"] = activeTab;
  dialogHandle.element.dataset["hasArchive"] = selectedDayBar ? "true" : "false";
  const initialFooterWrapper =
    dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
  if (initialFooterWrapper) {
    initialFooterWrapper.hidden = activeTab === "archive" && !selectedDayBar;
  }

  return dialogHandle;
}

const IOS_INSTALL_BROWSER_NAMES: Readonly<Record<IosInstallBrowser, string>> = {
  safari: "Safari",
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
};

/**
 * Opens an accessible native `<dialog>` guide explaining how to add Namesis
 * to the Home Screen from iOS / iPadOS Safari or supported third-party iOS browsers.
 */
export function openIosInstallGuideModal(
  container: HTMLElement,
  onClose?: () => void,
  browser: IosInstallBrowser = "safari",
): ModalHandle {
  let dialogHandle: ModalHandle | null = null;
  const browserName = IOS_INSTALL_BROWSER_NAMES[browser];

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
      text: browserName,
    }),
    t("pwa.iosModalDescSuffix"),
  );

  const iosStep1DescPrefixKey: TranslationKey =
    browser === "safari"
      ? "pwa.iosStep1DescPrefix"
      : browser === "chrome"
        ? "pwa.iosStep1ChromeDescPrefix"
        : "pwa.iosStep1BrowserDescPrefix";
  const iosStep1DescSuffixKey: TranslationKey =
    browser === "safari"
      ? "pwa.iosStep1DescSuffix"
      : browser === "chrome"
        ? "pwa.iosStep1ChromeDescSuffix"
        : "pwa.iosStep1BrowserDescSuffix";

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
        t(iosStep1DescPrefixKey),
        el("bdi", {
          className: "font-semibold text-slate-100",
          attrs: { dir: "ltr", lang: "en" },
          text: browserName,
        }),
        t(iosStep1DescSuffixKey),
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
  isHost?: boolean;
  isSoloSession?: boolean;
  isDailyChallenge?: boolean;
  singleKeyShortcutsEnabled?: boolean;
  onToggleSingleKeyShortcuts?: (enabled: boolean) => void;
  onClose?: () => void;
}

interface ShortcutRowSpec {
  id: string;
  keys: string;
  disabledKeys?: string;
  descKey: TranslationKey;
  singleKeyOnly: boolean;
}

/**
 * Opens the Keyboard / Host Shortcuts dialog with a persistent single-key shortcuts
 * toggle (WCAG 2.2 SC 2.1.4) and layout-independent LTR keycap badges.
 */
export function openHostShortcutsModal(
  container: HTMLElement,
  options: HostShortcutsModalOptions = {},
): ModalHandle {
  const isHost = options.isHost ?? true;
  const isDailyChallenge = Boolean(options.isDailyChallenge);
  const allowHostTimerShortcuts = isHost && !isDailyChallenge;
  const isMultiplayerHost = isHost && !options.isSoloSession;
  let singleKeyEnabled = options.singleKeyShortcutsEnabled ?? true;

  const rows: ShortcutRowSpec[] = [];
  if (isHost) {
    rows.push({
      id: "advance",
      keys: "Space / Enter",
      disabledKeys: "Enter",
      descKey: "modals.shortcuts.advance",
      singleKeyOnly: false,
    });
    if (allowHostTimerShortcuts) {
      rows.push(
        {
          id: "pause",
          keys: "P",
          descKey: "modals.shortcuts.pause",
          singleKeyOnly: true,
        },
        {
          id: "extend",
          keys: "+ / =",
          descKey: "modals.shortcuts.extend",
          singleKeyOnly: true,
        },
      );
    }
  }

  rows.push({
    id: "mute",
    keys: "Alt + M",
    descKey: "modals.shortcuts.mute",
    singleKeyOnly: false,
  });

  if (options.showFullscreenShortcut) {
    rows.push({
      id: "fullscreen",
      keys: "F",
      descKey: "modals.shortcuts.fullscreen",
      singleKeyOnly: true,
    });
  }

  rows.push({
    id: "toggle",
    keys: "?",
    descKey: "modals.shortcuts.toggle",
    singleKeyOnly: true,
  });

  const switchLabelId = "single-key-shortcuts-label";
  const switchDescId = "single-key-shortcuts-desc";

  const getSwitchDesc = (enabled: boolean): string =>
    isHost
      ? t(
          enabled
            ? isDailyChallenge
              ? "modals.shortcuts.singleKeyDailyDescOn"
              : "modals.shortcuts.singleKeyDescOn"
            : "modals.shortcuts.singleKeyDescOff",
        )
      : t(
          enabled
            ? "modals.shortcuts.singleKeyNonHostDescOn"
            : "modals.shortcuts.singleKeyNonHostDescOff",
        );

  const switchDescEl = el("p", {
    id: switchDescId,
    className: "text-xs text-slate-300 leading-relaxed mt-0.5",
    text: getSwitchDesc(singleKeyEnabled),
  });

  const switchThumb = el("span", {
    className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${singleKeyEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
    attrs: { "aria-hidden": "true" },
  });

  const switchTrack = el(
    "span",
    {
      className:
        "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
      attrs: { "aria-hidden": "true" },
      dataset: { switchTrack: "true", checked: String(singleKeyEnabled) },
    },
    switchThumb,
  );

  const switchBtn = el(
    "button",
    {
      id: "btn-toggle-single-key-shortcuts",
      className:
        "min-h-[44px] min-w-[44px] -me-1 px-1 inline-flex items-center justify-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300 shrink-0",
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(singleKeyEnabled),
        "aria-labelledby": switchLabelId,
        "aria-describedby": switchDescId,
      },
    },
    switchTrack,
  );

  const rowRefs: Array<{
    spec: ShortcutRowSpec;
    li: HTMLLIElement;
    kbd: HTMLElement;
    offBadge: HTMLSpanElement;
  }> = [];

  const list = el(
    "ul",
    { className: "space-y-2.5", id: "host-shortcuts-list" },
    ...rows.map((row) => {
      const kbd = el("kbd", {
        className:
          "px-2 py-1 rounded-md bg-white/10 border border-white/15 font-mono text-xs font-semibold text-slate-100 whitespace-nowrap shrink-0",
        text: !singleKeyEnabled && row.disabledKeys ? row.disabledKeys : row.keys,
        attrs: { dir: "ltr", lang: "en" },
      });
      const offBadge = el("span", {
        className:
          "px-1.5 py-0.5 rounded-md bg-slate-800/90 border border-slate-600/70 text-[11px] font-semibold text-slate-300 whitespace-nowrap shrink-0",
        text: t("modals.shortcuts.offBadge"),
        attrs: { hidden: !row.singleKeyOnly || singleKeyEnabled },
        dataset: { shortcutOffBadge: "true" },
      });
      const li = el(
        "li",
        {
          className:
            "flex items-center justify-between gap-4 rounded-xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2.5 transition-opacity",
          dataset: { shortcutRow: row.id },
        },
        el("div", { className: "flex items-center gap-2 shrink-0" }, kbd, offBadge),
        el("span", {
          className: "text-sm font-medium text-slate-200 text-end",
          text: t(row.descKey),
        }),
      );
      rowRefs.push({ spec: row, li, kbd, offBadge });
      return li;
    }),
  );

  const syncModalState = (): void => {
    switchBtn.setAttribute("aria-checked", String(singleKeyEnabled));
    switchDescEl.textContent = getSwitchDesc(singleKeyEnabled);
    switchTrack.dataset.checked = String(singleKeyEnabled);
    switchThumb.className = `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${singleKeyEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;

    for (const { spec, li, kbd, offBadge } of rowRefs) {
      const isRowDisabled = spec.singleKeyOnly && !singleKeyEnabled;
      li.classList.toggle("opacity-50", isRowDisabled);
      if (isRowDisabled) {
        li.dataset.shortcutDisabled = "true";
      } else {
        delete li.dataset.shortcutDisabled;
      }
      offBadge.hidden = !isRowDisabled;
      if (spec.disabledKeys) {
        kbd.textContent = singleKeyEnabled ? spec.keys : spec.disabledKeys;
      }
    }
  };

  switchBtn.addEventListener("click", () => {
    singleKeyEnabled = !singleKeyEnabled;
    syncModalState();
    options.onToggleSingleKeyShortcuts?.(singleKeyEnabled);
  });

  syncModalState();

  const switchCard = el(
    "div",
    {
      className:
        "flex items-center justify-between gap-3 rounded-xl bg-slate-900/80 border border-indigo-400/25 px-3.5 py-3 mb-3.5",
    },
    el(
      "div",
      { className: "min-w-0" },
      el("div", {
        id: switchLabelId,
        className: "text-sm font-bold text-slate-100",
        text: t("modals.shortcuts.singleKeyLabel"),
      }),
      switchDescEl,
    ),
    switchBtn,
  );

  const body = el("div", {}, switchCard, list);

  return createAccessibleDialog(container, {
    id: "host-shortcuts-dialog",
    titleId: "host-shortcuts-title",
    titleText: isMultiplayerHost
      ? t("modals.shortcuts.title")
      : t("modals.shortcuts.keyboardTitle"),
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
      },
      icon(Keyboard, "w-5 h-5"),
    ),
    body,
    closeLabel: isMultiplayerHost
      ? t("modals.shortcuts.closeAria")
      : t("modals.shortcuts.keyboardCloseAria"),
    maxWidthClass: "max-w-md",
    onClose: options.onClose,
  });
}

export interface StatsBackupModalOptions {
  onBack?: () => void;
  onRestored?: (summary: StatsBackupSummary) => void;
  onNotify?: (message: string) => void;
  onClose?: () => void;
}

function getBackupErrorMessage(code: BackupErrorCode): string {
  switch (code) {
    case "empty_input":
      return t("modals.backup.errEmpty");
    case "invalid_prefix":
      return t("modals.backup.errInvalidPrefix");
    case "invalid_code":
      return t("modals.backup.errInvalidCode");
    case "payload_too_large":
      return t("modals.backup.errTooLarge");
    case "invalid_json":
      return t("modals.backup.errInvalidJson");
    case "unsupported_version":
      return t("modals.backup.errUnsupportedVersion");
    case "invalid_format":
      return t("modals.backup.errInvalidFormat");
  }
}

/**
 * Opens the accessible Backup & Transfer modal allowing players to:
 * - Copy a compact versioned transfer code (`NMS1-...`)
 * - Paste a transfer code or import a `.json` backup file
 * - Choose Merge (Keep Both) or Replace All and preview detected stats before writing
 * - Download an offline `.json` backup file
 */
export function openStatsBackupModal(
  container: HTMLElement,
  options: StatsBackupModalOptions = {},
): ModalHandle {
  let activeMode: BackupRestoreMode = "merge";
  let currentTransferCode = "";
  let pendingEnvelope: StatsBackupEnvelopeV1 | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let dialogHandle: ModalHandle | null = null;

  const clearCopyTimer = (): void => {
    if (copyFeedbackTimer !== null) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  };

  // Subtitle
  const subtitleEl = el("p", {
    id: "backup-modal-subtitle",
    className: "text-[13px] leading-relaxed text-slate-300/85",
    text: t("modals.backup.subtitle"),
  });

  // --- Card 1: Transfer Code ---
  const codeValueEl = el("code", {
    id: "backup-transfer-code-value",
    className: "block font-mono text-xs text-slate-200 truncate select-all",
    attrs: {
      dir: "ltr",
      "aria-label": t("modals.backup.transferCodeValueAria"),
    },
    text: t("modals.backup.generatingCode"),
  });

  const copyCodeLabelEl = el("span", { text: t("modals.backup.copyCodeBtn") });
  const copyCodeBtn = el(
    "button",
    {
      id: "btn-backup-copy-code",
      className:
        "shrink-0 min-h-[44px] min-w-[44px] px-3.5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 active:scale-[0.98] text-slate-950 font-bold text-xs sm:text-[13px] inline-flex items-center justify-center gap-1.5 transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed",
      attrs: { type: "button", disabled: true },
    },
    icon(Copy, "w-4 h-4 shrink-0"),
    copyCodeLabelEl,
  );

  const refreshTransferCode = async (): Promise<void> => {
    try {
      const envelope = collectLocalStatsBackup();
      const code = await encodeTransferCode(envelope);
      if (disposed) return;
      currentTransferCode = code;
      codeValueEl.textContent = code;
      copyCodeBtn.disabled = false;
    } catch {
      // benign-catch: fall back cleanly if encoding fails in constrained browser environments
      if (disposed) return;
      currentTransferCode = "";
      codeValueEl.textContent = t("modals.backup.errTooLarge");
      copyCodeBtn.disabled = true;
    }
  };

  void refreshTransferCode();

  // Inline feedback banners
  const errorTextEl = el("span", { id: "backup-error-text" });
  const errorBanner = el(
    "div",
    {
      id: "backup-error-banner",
      className:
        "rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2.5 text-xs text-rose-200 flex items-start gap-2",
      attrs: { role: "alert", hidden: true },
    },
    icon(TriangleAlert, "w-4 h-4 text-rose-300 shrink-0 mt-0.5"),
    errorTextEl,
  );

  const successTextEl = el("span", { id: "backup-success-text" });
  const successBanner = el(
    "div",
    {
      id: "backup-success-banner",
      className:
        "rounded-xl bg-emerald-500/15 border border-emerald-400/40 px-3 py-2.5 text-xs text-emerald-200 flex items-start gap-2",
      attrs: { role: "status", hidden: true },
    },
    icon(Check, "w-4 h-4 text-emerald-300 shrink-0 mt-0.5"),
    successTextEl,
  );

  const showError = (message: string): void => {
    successBanner.hidden = true;
    errorTextEl.textContent = message;
    errorBanner.hidden = false;
    announceAssertive(message);
  };

  const showSuccess = (message: string): void => {
    errorBanner.hidden = true;
    successTextEl.textContent = message;
    successBanner.hidden = false;
    announcePolite(message);
  };

  const clearBanners = (): void => {
    errorBanner.hidden = true;
    successBanner.hidden = true;
  };

  copyCodeBtn.addEventListener("click", async () => {
    if (!currentTransferCode) return;
    clearBanners();
    let copied = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(currentTransferCode);
        copied = true;
      }
    } catch {
      // benign-catch: clipboard API may be blocked in non-HTTPS or restricted contexts
    }

    if (!copied && typeof document.execCommand === "function") {
      try {
        const tempInput = document.createElement("textarea");
        tempInput.value = currentTransferCode;
        tempInput.setAttribute("readonly", "true");
        tempInput.style.position = "fixed";
        tempInput.style.opacity = "0";
        document.body.appendChild(tempInput);
        tempInput.select();
        copied = document.execCommand("copy");
        tempInput.remove();
      } catch {
        // benign-catch: legacy copy fallback unavailable
      }
    }

    if (copied) {
      clearCopyTimer();
      copyCodeLabelEl.textContent = t("modals.backup.copiedBtn");
      announcePolite(t("modals.backup.copiedAnnounce"));
      options.onNotify?.(t("modals.backup.copiedAnnounce"));
      copyFeedbackTimer = setTimeout(() => {
        copyFeedbackTimer = null;
        if (!disposed) {
          copyCodeLabelEl.textContent = t("modals.backup.copyCodeBtn");
        }
      }, 1600);
    } else {
      showError(t("modals.backup.copyError"));
    }
  });

  // Restore from Code input
  const restoreInput = el("input", {
    id: "backup-restore-code-input",
    className:
      "w-full min-h-[44px] bg-[#090B1A] border border-white/15 focus:border-amber-400 focus:ring-1 focus:ring-amber-400 rounded-xl px-3 py-2.5 text-[13px] font-mono text-white placeholder-slate-400 transition-colors",
    attrs: {
      type: "text",
      dir: "ltr",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: t("modals.backup.restoreCodePlaceholder"),
    },
  });

  const ACTIVE_MODE_CLASS =
    "min-h-[44px] bg-amber-400 text-slate-950 font-bold text-xs py-2 px-2.5 rounded-lg transition-all text-center";
  const INACTIVE_MODE_CLASS =
    "min-h-[44px] bg-transparent text-slate-300 hover:text-white font-medium text-xs py-2 px-2.5 rounded-lg transition-all text-center";

  const previewModeBadgeEl = el("span", {
    id: "backup-preview-mode-badge",
    className:
      "text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200",
    text: t("modals.backup.previewModeMerge"),
  });

  const mergeModeBtn = el("button", {
    id: "btn-backup-mode-merge",
    className: ACTIVE_MODE_CLASS,
    attrs: {
      type: "button",
      role: "radio",
      "aria-checked": "true",
      tabindex: "0",
    },
    dataset: { mode: "merge" },
    text: t("modals.backup.modeMerge"),
  });

  const replaceModeBtn = el("button", {
    id: "btn-backup-mode-replace",
    className: INACTIVE_MODE_CLASS,
    attrs: {
      type: "button",
      role: "radio",
      "aria-checked": "false",
      tabindex: "-1",
    },
    dataset: { mode: "replace" },
    text: t("modals.backup.modeReplace"),
  });

  const setRestoreMode = (mode: BackupRestoreMode, moveFocus = false): void => {
    activeMode = mode;
    const isMerge = mode === "merge";
    mergeModeBtn.className = isMerge ? ACTIVE_MODE_CLASS : INACTIVE_MODE_CLASS;
    mergeModeBtn.setAttribute("aria-checked", String(isMerge));
    mergeModeBtn.tabIndex = isMerge ? 0 : -1;

    replaceModeBtn.className = !isMerge ? ACTIVE_MODE_CLASS : INACTIVE_MODE_CLASS;
    replaceModeBtn.setAttribute("aria-checked", String(!isMerge));
    replaceModeBtn.tabIndex = !isMerge ? 0 : -1;

    previewModeBadgeEl.textContent = isMerge
      ? t("modals.backup.previewModeMerge")
      : t("modals.backup.previewModeReplace");

    if (moveFocus) {
      (isMerge ? mergeModeBtn : replaceModeBtn).focus();
    }
  };

  mergeModeBtn.addEventListener("click", () => setRestoreMode("merge"));
  replaceModeBtn.addEventListener("click", () => setRestoreMode("replace"));

  const modeGroup = el(
    "div",
    {
      id: "backup-mode-group",
      className: "grid grid-cols-2 gap-1.5 bg-[#090B1A] p-1 rounded-xl border border-white/10",
      attrs: {
        role: "radiogroup",
        "aria-label": t("modals.backup.modeGroupAria"),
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
              setRestoreMode("merge", true);
            } else if (ev.key === "End") {
              setRestoreMode("replace", true);
            } else {
              setRestoreMode(activeMode === "merge" ? "replace" : "merge", true);
            }
          }
        },
      },
    },
    mergeModeBtn,
    replaceModeBtn,
  );

  // Pre-import preview card
  const previewDailyVal = el("span", {
    id: "backup-preview-daily-count",
    className: "text-base font-extrabold text-white tabular-nums",
    text: "0",
  });
  const previewStreakVal = el("span", {
    id: "backup-preview-best-streak",
    className: "text-base font-extrabold text-amber-300 tabular-nums",
    text: "0",
  });
  const previewSoloVal = el("span", {
    id: "backup-preview-solo-games",
    className: "text-base font-extrabold text-white tabular-nums",
    text: "0",
  });
  const previewPresetsVal = el("span", {
    id: "backup-preview-presets-count",
    className: "text-base font-extrabold text-white tabular-nums",
    text: "0",
  });

  const makePreviewStatTile = (valueEl: HTMLElement, label: string): HTMLElement =>
    el(
      "div",
      {
        className:
          "rounded-xl bg-[#090B1A] border border-white/10 px-3 py-2 flex flex-col items-center text-center gap-0.5",
      },
      valueEl,
      el("span", { className: "text-[11px] text-slate-300 font-medium", text: label }),
    );

  const confirmRestoreBtn = el("button", {
    id: "btn-backup-confirm-restore",
    className:
      "flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs sm:text-[13px] transition shadow-sm",
    attrs: { type: "button" },
    text: t("modals.backup.confirmRestoreBtn"),
  });

  const cancelPreviewBtn = el("button", {
    id: "btn-backup-cancel-preview",
    className:
      "min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 font-semibold text-xs sm:text-[13px] transition",
    attrs: { type: "button" },
    text: t("modals.backup.cancelPreviewBtn"),
  });

  const previewCard = el(
    "section",
    {
      id: "backup-preview-card",
      className:
        "rounded-2xl bg-indigo-950/60 border border-amber-400/35 p-3.5 flex flex-col gap-3",
      attrs: {
        hidden: true,
        "aria-labelledby": "backup-preview-heading",
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el("h3", {
        id: "backup-preview-heading",
        className: "text-xs sm:text-sm font-bold text-white",
        text: t("modals.backup.previewHeading"),
      }),
      previewModeBadgeEl,
    ),
    el(
      "div",
      { className: "grid grid-cols-2 gap-2" },
      makePreviewStatTile(previewDailyVal, t("modals.backup.previewDailyPuzzles")),
      makePreviewStatTile(previewStreakVal, t("modals.backup.previewBestStreak")),
      makePreviewStatTile(previewSoloVal, t("modals.backup.previewSoloGames")),
      makePreviewStatTile(previewPresetsVal, t("modals.backup.previewPresets")),
    ),
    el("div", { className: "flex items-center gap-2" }, confirmRestoreBtn, cancelPreviewBtn),
  );

  const hidePreview = (): void => {
    pendingEnvelope = null;
    previewCard.hidden = true;
  };

  const showPreview = (envelope: StatsBackupEnvelopeV1, summary: StatsBackupSummary): void => {
    clearBanners();
    pendingEnvelope = envelope;
    previewDailyVal.textContent = formatNumber(summary.dailyCompletedCount);
    previewStreakVal.textContent = formatNumber(summary.bestDailyStreak);
    previewSoloVal.textContent = formatNumber(summary.soloGamesPlayed);
    previewPresetsVal.textContent = formatNumber(summary.presetsCount);
    previewModeBadgeEl.textContent =
      activeMode === "merge"
        ? t("modals.backup.previewModeMerge")
        : t("modals.backup.previewModeReplace");
    previewCard.hidden = false;
    confirmRestoreBtn.focus();
  };

  cancelPreviewBtn.addEventListener("click", () => {
    hidePreview();
    restoreInput.focus();
  });

  confirmRestoreBtn.addEventListener("click", () => {
    if (!pendingEnvelope) return;
    const result = applyStatsBackup(pendingEnvelope, activeMode);
    hidePreview();
    restoreInput.value = "";
    const msg = result.quotaWarning
      ? t("modals.backup.restoreQuotaWarning")
      : t("modals.backup.restoreSuccess");
    showSuccess(msg);
    options.onNotify?.(msg);
    void refreshTransferCode();
    options.onRestored?.(result.summary);
  });

  const previewRestoreBtn = el("button", {
    id: "btn-backup-preview-restore",
    className:
      "w-full min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.99] border border-white/15 text-white font-semibold text-[13.5px] py-2.5 px-4 rounded-xl transition-all",
    attrs: { type: "button" },
    text: t("modals.backup.previewRestoreBtn"),
  });

  previewRestoreBtn.addEventListener("click", async () => {
    hidePreview();
    const raw = restoreInput.value;
    const parsed = await decodeTransferCode(raw);
    if (disposed) return;
    if (!parsed.ok) {
      showError(getBackupErrorMessage(parsed.errorCode));
      return;
    }
    showPreview(parsed.envelope, parsed.summary);
  });

  const transferCodeCard = el(
    "section",
    {
      className: "rounded-2xl bg-[#0F1126]/85 border border-white/10 p-4 flex flex-col gap-3.5",
      dataset: { purpose: "transfer-code-card" },
    },
    el("h3", {
      className: "text-sm font-semibold text-white tracking-tight",
      text: t("modals.backup.transferCodeHeading"),
    }),
    el(
      "div",
      { className: "flex items-center gap-2" },
      el(
        "div",
        {
          className:
            "flex-1 min-w-0 min-h-[44px] flex items-center bg-[#090B1A] border border-white/10 rounded-xl px-3 py-2 overflow-hidden",
        },
        codeValueEl,
      ),
      copyCodeBtn,
    ),
    el("div", { className: "h-px bg-white/10 my-0.5", attrs: { "aria-hidden": "true" } }),
    el(
      "div",
      { className: "flex flex-col gap-1.5" },
      el("label", {
        className: "text-xs font-medium text-slate-300",
        attrs: { for: "backup-restore-code-input" },
        text: t("modals.backup.restoreFromCodeLabel"),
      }),
      restoreInput,
    ),
    modeGroup,
    previewRestoreBtn,
  );

  // --- Card 2: JSON File Backup ---
  const fileInput = el("input", {
    id: "backup-import-file-input",
    className: "sr-only",
    attrs: {
      type: "file",
      accept: ".json,application/json",
      tabindex: "-1",
      "aria-hidden": "true",
    },
  });

  fileInput.addEventListener("change", async () => {
    hidePreview();
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      if (disposed) return;
      const parsed = parseBackupJson(text);
      if (!parsed.ok) {
        showError(getBackupErrorMessage(parsed.errorCode));
        return;
      }
      showPreview(parsed.envelope, parsed.summary);
    } catch {
      // benign-catch: file read may fail if permission was revoked
      if (!disposed) {
        showError(t("modals.backup.errFileRead"));
      }
    }
  });

  const downloadJsonBtn = el(
    "button",
    {
      id: "btn-backup-download-json",
      className:
        "min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.98] border border-white/15 rounded-xl flex items-center justify-center gap-2 px-3 text-[13px] font-semibold text-white transition-all",
      attrs: { type: "button" },
      on: {
        click: () => {
          clearBanners();
          const envelope = collectLocalStatsBackup();
          const jsonText = serializeBackupJson(envelope);
          const dateStamp = new Date(envelope.exportedAt).toISOString().slice(0, 10);
          const filename = `namesis-backup-${dateStamp}.json`;
          try {
            const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = filename;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            URL.revokeObjectURL(url);
            announcePolite(t("modals.backup.downloadedAnnounce"));
            options.onNotify?.(t("modals.backup.downloadedAnnounce"));
          } catch {
            // benign-catch: object URL / download may be unavailable in restricted webviews
            showError(t("modals.backup.errFileRead"));
          }
        },
      },
    },
    icon(Download, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.backup.downloadJsonBtn") }),
  );

  const importJsonBtn = el(
    "button",
    {
      id: "btn-backup-import-json",
      className:
        "min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.98] border border-white/15 rounded-xl flex items-center justify-center gap-2 px-3 text-[13px] font-semibold text-white transition-all",
      attrs: { type: "button" },
      on: {
        click: () => {
          clearBanners();
          fileInput.click();
        },
      },
    },
    icon(Upload, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.backup.importJsonBtn") }),
  );

  const jsonBackupCard = el(
    "section",
    {
      className: "rounded-2xl bg-[#0F1126]/85 border border-white/10 p-4 flex flex-col gap-3",
      dataset: { purpose: "json-backup-card" },
    },
    el(
      "div",
      { className: "flex flex-col gap-1" },
      el("h3", {
        className: "text-sm font-semibold text-white tracking-tight",
        text: t("modals.backup.jsonHeading"),
      }),
      el("p", {
        className: "text-xs leading-snug text-slate-300/80",
        text: t("modals.backup.jsonDesc"),
      }),
    ),
    el("div", { className: "grid grid-cols-2 gap-2.5" }, downloadJsonBtn, importJsonBtn),
    fileInput,
  );

  const footerNoteEl = el("p", {
    className: "text-xs leading-relaxed text-slate-400 text-center px-1 pt-0.5",
    text: t("modals.backup.footerNote"),
  });

  const body = el(
    "div",
    { className: "flex flex-col gap-4" },
    subtitleEl,
    errorBanner,
    successBanner,
    previewCard,
    transferCodeCard,
    jsonBackupCard,
    footerNoteEl,
  );

  const titleIcon = options.onBack
    ? el(
        "button",
        {
          id: "btn-backup-back",
          className:
            "min-w-[44px] min-h-[44px] -ms-1.5 rounded-xl flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/10 transition-colors shrink-0",
          attrs: {
            type: "button",
            "aria-label": t("modals.backup.backAria"),
          },
          on: {
            click: () => {
              const onBack = options.onBack;
              dialogHandle?.close();
              onBack?.();
            },
          },
        },
        icon(ChevronLeft, "w-5 h-5 rtl:rotate-180"),
      )
    : el(
        "span",
        {
          className:
            "w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0",
        },
        icon(ArrowLeftRight, "w-5 h-5"),
      );

  dialogHandle = createAccessibleDialog(container, {
    id: "stats-backup-modal",
    titleId: "stats-backup-modal-title",
    titleText: t("modals.backup.title"),
    titleIcon,
    descriptionId: "backup-modal-subtitle",
    body,
    closeLabel: t("modals.backup.closeAria"),
    maxWidthClass: "max-w-md",
    initialFocus: copyCodeBtn,
    onClose: () => {
      disposed = true;
      clearCopyTimer();
      options.onClose?.();
    },
  });

  return {
    element: dialogHandle.element,
    close: () => {
      disposed = true;
      clearCopyTimer();
      dialogHandle?.close();
    },
  };
}
