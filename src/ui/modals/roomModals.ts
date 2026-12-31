/**
 * Multiplayer room modals & overlays:
 * - Room Invite modal
 * - Blocked Players modal
 * - Host Reconnecting / Offline recovery overlay
 */

import { LoaderCircle, QrCode, RefreshCw, TriangleAlert } from "lucide";
import { t } from "@/i18n";
import type { GameCountry } from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import {
  type BlockedPlayerInfo,
  createBlockedPlayersListController,
} from "../components/blockedPlayersList";
import { createInvitePanel } from "../components/invitePanel";
import { el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";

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

interface HostReconnectOverlayOptions {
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
