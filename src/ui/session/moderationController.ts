/**
 * Room moderation sub-controller: kick blocklist, room lock, spectator toggle,
 * streamer mode (hide room code), invite & blocked-players modals, and kick action.
 */

import { getLocale, t } from "@/i18n";
import { pickUniqueFriendlyNickname } from "@/i18n/friendlyNicknames";
import {
  loadHideRoomCodePreference,
  saveHideRoomCodePreference,
} from "@/network/storage/preferences";
import { getOwnRecordValue, type PeerStatus, type Player, type RoomState } from "@/types";
import { roomModalsLoader } from "../loaders/componentLoaders";
import { roomEngineLoader } from "../loaders/engineLoaders";
import type { BlockedPlayersModalHandle, RoomInviteModalHandle } from "../modals/roomModals";
import type { BlockedPlayerInfo } from "../screens/lobby";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import {
  isActiveMatchPhaseForBlockedSheet,
  KICK_BLOCKLIST_TTL_MS,
  type SessionChromeBridge,
  type SessionDomRefs,
  type SessionModalBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

const KICK_UNBLOCK_TOAST_PREFIX = "kick-unblock:";

function normalizeBlockedNickname(nickname: string): string {
  return String(nickname || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function getKickUnblockToastTag(playerId: string): string {
  return `${KICK_UNBLOCK_TOAST_PREFIX}${playerId}`;
}

interface ModerationControllerDeps {
  state: Pick<
    SessionState,
    | "screen"
    | "room"
    | "role"
    | "isSoloSession"
    | "hostTransport"
    | "guestUiLocales"
    | "mountedView"
  >;
  dom: Pick<
    SessionDomRefs,
    "screenMount" | "modalRoot" | "headerBlockedPlayersBtn" | "headerBlockedPlayersLabel"
  >;
  services: Pick<SessionServices, "toastController" | "publicBaseUrl" | "isDisposed"> &
    Partial<Pick<SessionServices, "getActiveUiLocale">>;
  profile: Pick<SessionProfileBridge, "updateUrlRoomParam">;
  chrome: Pick<SessionChromeBridge, "syncHeaderChrome" | "syncHeaderStatusStrip">;
  modals: Pick<
    SessionModalBridge,
    "openDeferredModal" | "getActiveModal" | "setActiveModal" | "clearActiveModalState"
  >;
  getEffectiveRoomPeerStatus: () => PeerStatus;
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  patchActiveRoomView: () => void;
  syncRoomHeaderChrome: () => void;
  deletePendingBotGuess: (playerId: string) => void;
  stopResultsAutoAdvanceIfIneligible: (targetRoom: RoomState) => boolean;
  getResultsAutoAdvancePauseReason: () => ResultsAutoAdvancePauseReason | null;
  clearResultsAutoAdvanceKickPauseReason: () => void;
  maybeAdvanceInputRound: () => void;
}

export function createModerationController(deps: ModerationControllerDeps) {
  const {
    state,
    dom,
    services,
    profile,
    chrome,
    modals,
    getEffectiveRoomPeerStatus,
    broadcastHostRoom,
    patchActiveRoomView,
    syncRoomHeaderChrome,
    deletePendingBotGuess,
    stopResultsAutoAdvanceIfIneligible,
    getResultsAutoAdvancePauseReason,
    clearResultsAutoAdvanceKickPauseReason,
    maybeAdvanceInputRound,
  } = deps;
  const showToast = services.toastController.showToast;
  const syncToastBottomOffset = services.toastController.syncBottomOffset;

  let hideRoomCode = loadHideRoomCodePreference();
  let activeInviteModal: RoomInviteModalHandle | null = null;
  let activeBlockedPlayersModal: BlockedPlayersModalHandle | null = null;
  let blockedPlayersExpiryTimer: number | null = null;

  const blockedPlayerIds = new Map<string, number>();
  const blockedNicknames = new Map<string, number>();
  const blockedPlayers = new Map<
    string,
    { playerId: string; nickname: string; normalizedNickname: string; expiresAt: number }
  >();

  const getHideRoomCode = (): boolean => hideRoomCode;

  const clearBlockedPlayersExpiryTimer = (): void => {
    if (blockedPlayersExpiryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(blockedPlayersExpiryTimer);
      blockedPlayersExpiryTimer = null;
    }
  };

  const dismissActiveKickUnblockToast = (playerId?: string): void => {
    const activeTag = services.toastController.getActiveTag();
    if (!activeTag) return;
    if (playerId !== undefined) {
      services.toastController.dismissToastByTag(getKickUnblockToastTag(playerId));
      return;
    }
    if (activeTag.startsWith(KICK_UNBLOCK_TOAST_PREFIX)) {
      services.toastController.dismissToastByTag(activeTag);
    }
  };

  const clearKickBlocklist = (): void => {
    clearBlockedPlayersExpiryTimer();
    blockedPlayerIds.clear();
    blockedNicknames.clear();
    blockedPlayers.clear();
    dismissActiveKickUnblockToast();
  };

  const pruneKickBlocklist = (now = Date.now()): void => {
    for (const [id, expiresAt] of blockedPlayerIds.entries()) {
      if (expiresAt <= now) {
        blockedPlayerIds.delete(id);
      }
    }
    for (const [nick, expiresAt] of blockedNicknames.entries()) {
      if (expiresAt <= now) {
        blockedNicknames.delete(nick);
      }
    }
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        blockedPlayers.delete(id);
      }
    }
  };

  const blockKickedPlayer = (player: Player, now = Date.now()): void => {
    const expiresAt = now + KICK_BLOCKLIST_TTL_MS;
    blockedPlayerIds.set(player.id, expiresAt);
    const normalizedNick = normalizeBlockedNickname(player.nickname);
    if (normalizedNick) {
      blockedNicknames.set(normalizedNick, expiresAt);
    }
    blockedPlayers.set(player.id, {
      playerId: player.id,
      nickname: player.nickname,
      normalizedNickname: normalizedNick,
      expiresAt,
    });
  };

  const getActiveBlockedPlayers = (now = Date.now()): BlockedPlayerInfo[] => {
    pruneKickBlocklist(now);
    return Array.from(blockedPlayers.values())
      .sort((a, b) => b.expiresAt - a.expiresAt)
      .map(({ playerId, nickname, expiresAt }) => ({ playerId, nickname, expiresAt }));
  };

  const isPlayerBlockedFromRoom = (
    playerId: string,
    nickname: string,
    now = Date.now(),
  ): boolean => {
    pruneKickBlocklist(now);
    const idExpiry = blockedPlayerIds.get(playerId);
    if (idExpiry !== undefined && idExpiry > now) {
      return true;
    }
    const normalizedNick = normalizeBlockedNickname(nickname);
    if (normalizedNick) {
      const nickExpiry = blockedNicknames.get(normalizedNick);
      if (nickExpiry !== undefined && nickExpiry > now) {
        return true;
      }
    }
    return false;
  };

  const focusScreenFallbackAfterHeaderHide = (): void => {
    const heading = dom.screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } else {
      dom.screenMount.focus({ preventScroll: true });
    }
  };

  const syncBlockedPlayersChrome = (): void => {
    clearBlockedPlayersExpiryTimer();
    const now = Date.now();
    const expiredIds: string[] = [];
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        expiredIds.push(id);
      }
    }
    const activeBlocked = getActiveBlockedPlayers(now);
    for (const expiredId of expiredIds) {
      dismissActiveKickUnblockToast(expiredId);
    }

    const canShowMidMatchTrigger =
      state.screen === "room" &&
      state.room !== null &&
      state.role === "host" &&
      !state.isSoloSession &&
      isActiveMatchPhaseForBlockedSheet(state.room.phase) &&
      activeBlocked.length > 0;

    dom.headerBlockedPlayersBtn.hidden = !canShowMidMatchTrigger;
    if (canShowMidMatchTrigger) {
      const label = t("nav.blockedBtn", { count: activeBlocked.length });
      const aria = t("nav.blockedBtnAria", { count: activeBlocked.length });
      dom.headerBlockedPlayersLabel.textContent = label;
      dom.headerBlockedPlayersBtn.setAttribute("aria-label", aria);
      dom.headerBlockedPlayersBtn.setAttribute("title", aria);
      dom.headerBlockedPlayersBtn.dataset.blockedCount = String(activeBlocked.length);
    } else {
      dom.headerBlockedPlayersLabel.textContent = "";
      delete dom.headerBlockedPlayersBtn.dataset.blockedCount;
    }

    if (activeBlockedPlayersModal) {
      if (!canShowMidMatchTrigger) {
        const modalToClose = activeBlockedPlayersModal;
        activeBlockedPlayersModal = null;
        if (modals.getActiveModal() === modalToClose) {
          modals.setActiveModal(null, null);
        }
        modalToClose.close();
      } else {
        activeBlockedPlayersModal.updateBlockedPlayers(activeBlocked);
      }
    }

    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      dom.headerBlockedPlayersBtn.hidden &&
      dom.headerBlockedPlayersBtn.contains(activeEl)
    ) {
      focusScreenFallbackAfterHeaderHide();
    }

    if (
      state.room &&
      state.role === "host" &&
      !state.isSoloSession &&
      state.room.phase === "lobby"
    ) {
      state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus(), activeBlocked);
    }

    chrome.syncHeaderStatusStrip();

    if (activeBlocked.length > 0 && typeof window !== "undefined") {
      const soonestExpiry = activeBlocked.reduce(
        (min, entry) => Math.min(min, entry.expiresAt),
        Number.POSITIVE_INFINITY,
      );
      const delayMs = Math.max(100, soonestExpiry - now + 50);
      blockedPlayersExpiryTimer = window.setTimeout(() => {
        blockedPlayersExpiryTimer = null;
        if (!services.isDisposed()) {
          syncBlockedPlayersChrome();
        }
      }, delayMs);
    }
  };

  const unblockPlayerFromRoom = (playerId: string): boolean => {
    if (!state.room || state.role !== "host") return false;
    pruneKickBlocklist();
    const entry = blockedPlayers.get(playerId);
    const hadId = blockedPlayerIds.delete(playerId);
    blockedPlayers.delete(playerId);
    if (entry?.normalizedNickname) {
      const stillBlockedByOther = Array.from(blockedPlayers.values()).some(
        (other) => other.normalizedNickname === entry.normalizedNickname,
      );
      if (!stillBlockedByOther) {
        blockedNicknames.delete(entry.normalizedNickname);
      }
    }
    if (!entry && !hadId) {
      dismissActiveKickUnblockToast(playerId);
      syncBlockedPlayersChrome();
      return false;
    }
    dismissActiveKickUnblockToast(playerId);
    syncBlockedPlayersChrome();
    const label = entry?.nickname ?? t("app.defaultKickedLabel");
    showToast(t("app.playerUnblocked", { name: label }));
    return true;
  };

  const unblockAllPlayersFromRoom = (): void => {
    if (!state.room || state.role !== "host") return;
    pruneKickBlocklist();
    const count = blockedPlayers.size;
    clearKickBlocklist();
    syncBlockedPlayersChrome();
    if (count > 0) {
      showToast(count === 1 ? t("app.singleBlockCleared") : t("app.allBlocksCleared", { count }));
    }
  };

  const toggleRoomLock = (): void => {
    if (!state.room || state.role !== "host" || state.isSoloSession) return;
    const nextLocked = !state.room.isLocked;
    state.room.isLocked = nextLocked;
    let clearedActiveBlocks = false;
    if (!nextLocked) {
      pruneKickBlocklist();
      clearedActiveBlocks =
        blockedPlayers.size > 0 || blockedPlayerIds.size > 0 || blockedNicknames.size > 0;
      clearKickBlocklist();
    }
    broadcastHostRoom({ immediateStorage: true });
    chrome.syncHeaderChrome();
    patchActiveRoomView();
    activeInviteModal?.updateLockState(nextLocked);
    showToast(
      nextLocked
        ? t("app.roomLockedToast")
        : clearedActiveBlocks
          ? t("app.roomUnlockedWithBlocks")
          : t("app.roomUnlockedToast"),
    );
  };

  const toggleAllowSpectators = (): void => {
    if (!state.room || state.role !== "host" || state.isSoloSession) return;
    const nextAllowed = state.room.settings.allowSpectators === false;
    state.room.settings = { ...state.room.settings, allowSpectators: nextAllowed };
    broadcastHostRoom({ immediateStorage: true });
    patchActiveRoomView();
    activeInviteModal?.updateSpectatorsAllowed(nextAllowed);
    showToast(nextAllowed ? t("app.spectatorsEnabled") : t("app.spectatorsDisabled"));
  };

  const toggleHideRoomCode = (): void => {
    hideRoomCode = !hideRoomCode;
    saveHideRoomCodePreference(hideRoomCode);
    if (hideRoomCode) {
      profile.updateUrlRoomParam(null);
    } else if (state.room && !state.isSoloSession && state.role !== "host") {
      profile.updateUrlRoomParam(state.room.code);
    }
    syncRoomHeaderChrome();
    state.mountedView?.lobby?.setHideRoomCode?.(hideRoomCode);
    activeInviteModal?.updateHideRoomCode(hideRoomCode);
  };

  const openInviteModalForCurrentRoom = (): void => {
    if (!state.room || state.isSoloSession || state.room.phase === "lobby") return;
    modals.openDeferredModal({
      loader: roomModalsLoader,
      guard: () => Boolean(state.room && !state.isSoloSession && state.room.phase !== "lobby"),
      open: (mod) => {
        if (!state.room) return null;
        const inviteModal = mod.openRoomInviteModal(dom.modalRoot, {
          roomCode: state.room.code,
          baseUrl: services.publicBaseUrl,
          country: state.room.settings.country,
          onNotify: showToast,
          canToggleLock: state.role === "host" && !state.isSoloSession,
          isLocked: Boolean(state.room.isLocked),
          onToggleLock: () => toggleRoomLock(),
          canToggleSpectators: state.role === "host" && !state.isSoloSession,
          allowSpectators: state.room.settings.allowSpectators !== false,
          onToggleSpectators: () => toggleAllowSpectators(),
          hideRoomCode,
          onToggleHideRoomCode: () => toggleHideRoomCode(),
          onClose: () => {
            if (activeInviteModal === inviteModal) {
              activeInviteModal = null;
            }
            modals.clearActiveModalState();
          },
        });
        activeInviteModal = inviteModal;
        return inviteModal;
      },
      reopenForLocale: openInviteModalForCurrentRoom,
      getErrorMessage: () => t("app.inviteLoadErr"),
    });
  };

  const openBlockedPlayersModalForCurrentRoom = (): void => {
    if (
      !state.room ||
      state.role !== "host" ||
      state.isSoloSession ||
      !isActiveMatchPhaseForBlockedSheet(state.room.phase)
    ) {
      return;
    }
    const activeBlocked = getActiveBlockedPlayers();
    if (activeBlocked.length === 0) {
      syncBlockedPlayersChrome();
      return;
    }
    modals.openDeferredModal({
      loader: roomModalsLoader,
      guard: () =>
        Boolean(
          state.room &&
            state.role === "host" &&
            !state.isSoloSession &&
            isActiveMatchPhaseForBlockedSheet(state.room.phase) &&
            getActiveBlockedPlayers().length > 0,
        ),
      open: (mod) => {
        const latestBlocked = getActiveBlockedPlayers();
        if (latestBlocked.length === 0) return null;
        const blockedModal = mod.openBlockedPlayersModal(dom.modalRoot, {
          blockedPlayers: latestBlocked,
          onUnblockPlayer: (playerId) => {
            unblockPlayerFromRoom(playerId);
          },
          onUnblockAllPlayers: () => {
            unblockAllPlayersFromRoom();
          },
          onClose: () => {
            if (activeBlockedPlayersModal === blockedModal) {
              activeBlockedPlayersModal = null;
            }
            if (modals.getActiveModal() === blockedModal) {
              modals.setActiveModal(null, null);
            }
            syncToastBottomOffset(false);
            if (dom.headerBlockedPlayersBtn.hidden && document.activeElement === document.body) {
              focusScreenFallbackAfterHeaderHide();
            }
          },
        });
        activeBlockedPlayersModal = blockedModal;
        return blockedModal;
      },
      reopenForLocale: openBlockedPlayersModalForCurrentRoom,
      getErrorMessage: () => t("app.blockedLoadErr"),
    });
  };

  const renamePlayerInRoom = (playerId: string, nextNickname: string): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
    const target = getOwnRecordValue(state.room.players, playerId);
    if (!target || target.isHost || target.isBot) return;
    const trimmed = nextNickname.trim().slice(0, 18);
    if (trimmed.length < 2) return;
    const roomEngine = roomEngineLoader.get();
    if (!roomEngine) return;
    const activeLocale = services.getActiveUiLocale?.() ?? getLocale();
    const resolved = roomEngine.disambiguateNickname(
      trimmed,
      state.room.players,
      playerId,
      activeLocale,
    );
    target.nickname = resolved;
    target.nicknameLockedByHost = true;
    broadcastHostRoom({ immediateStorage: true });
    if (state.mountedView?.lobby) {
      state.mountedView.lobby.patch(
        state.room,
        getEffectiveRoomPeerStatus(),
        getActiveBlockedPlayers(),
      );
    } else {
      patchActiveRoomView();
    }
    showToast(t("lobby.hostRenameToast", { nickname: resolved }));
  };

  const rerollPlayerNicknameInRoom = (playerId: string): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
    const target = getOwnRecordValue(state.room.players, playerId);
    if (!target || target.isHost || target.isBot) return;
    const roomEngine = roomEngineLoader.get();
    if (!roomEngine) return;
    const activeLocale = services.getActiveUiLocale?.() ?? getLocale();
    const locale = state.guestUiLocales.get(playerId) ?? activeLocale;
    const candidate = pickUniqueFriendlyNickname(state.room.players, locale, {
      excludePlayerId: playerId,
      excludeNicknames: [target.nickname],
    });
    const resolved = roomEngine.disambiguateNickname(
      candidate,
      state.room.players,
      playerId,
      locale,
    );
    target.nickname = resolved;
    target.nicknameLockedByHost = true;
    broadcastHostRoom({ immediateStorage: true });
    if (state.mountedView?.lobby) {
      state.mountedView.lobby.patch(
        state.room,
        getEffectiveRoomPeerStatus(),
        getActiveBlockedPlayers(),
      );
    } else {
      patchActiveRoomView();
    }
    showToast(t("lobby.hostSafeNameToast", { nickname: resolved }));
  };

  const kickPlayerFromRoom = (playerId: string): void => {
    if (!state.room || state.role !== "host") return;
    if (state.isSoloSession && state.room.phase !== "lobby") return;
    const target = getOwnRecordValue(state.room.players, playerId);
    if (!target || target.isHost) return;

    delete state.room.players[playerId];
    deletePendingBotGuess(playerId);
    state.guestUiLocales.delete(playerId);
    const roundSubs = state.room.submissions[state.room.round];
    if (roundSubs) {
      delete roundSubs[playerId];
    }
    state.room.submittedPlayerIds = state.room.submittedPlayerIds.filter((id) => id !== playerId);

    if (!target.isBot) {
      blockKickedPlayer(target);
      state.hostTransport?.kickPeer(playerId, t("wk.host"), "HOST_KICKED");
    }

    if (state.room.phase === "results") {
      if (!stopResultsAutoAdvanceIfIneligible(state.room)) {
        broadcastHostRoom();
        if (getResultsAutoAdvancePauseReason() === "kick") {
          clearResultsAutoAdvanceKickPauseReason();
        } else {
          state.mountedView?.results?.patch(state.room);
        }
      }
    } else {
      broadcastHostRoom();
      if (state.room.phase === "lobby") {
        state.mountedView?.lobby?.patch(
          state.room,
          getEffectiveRoomPeerStatus(),
          getActiveBlockedPlayers(),
        );
      } else if (state.room.phase === "input") {
        state.mountedView?.input?.patchRoom(state.room);
        if (!state.room.isPaused) {
          maybeAdvanceInputRound();
        }
      } else if (state.room.phase === "podium") {
        state.mountedView?.podium?.patch(state.room);
      }
    }
    if (state.isSoloSession) {
      showToast(t("app.playerRemovedGame", { name: target.nickname }));
    } else if (target.isBot) {
      showToast(t("app.playerRemovedRoom", { name: target.nickname }));
    } else {
      syncBlockedPlayersChrome();
      showToast(t("app.playerRemovedBlocked", { name: target.nickname }), {
        persistAcrossNav: true,
        tag: getKickUnblockToastTag(target.id),
        action: {
          label: t("app.unblock"),
          ariaLabel: t("app.unblockAria", { name: target.nickname }),
          onClick: () => {
            unblockPlayerFromRoom(target.id);
          },
        },
      });
    }
  };

  const closeInviteModalIfInLobby = (isLobbyPhase: boolean): void => {
    if (isLobbyPhase && activeInviteModal) {
      const modalToClose = activeInviteModal;
      activeInviteModal = null;
      if (modals.getActiveModal() === modalToClose) {
        modals.setActiveModal(null);
      }
      modalToClose.close();
    }
  };

  const updateInviteModalSpectators = (allowed: boolean): void => {
    activeInviteModal?.updateSpectatorsAllowed(allowed);
  };

  const clearModalRefs = (): void => {
    activeInviteModal = null;
    activeBlockedPlayersModal = null;
  };

  return {
    getHideRoomCode,
    clearBlockedPlayersExpiryTimer,
    clearKickBlocklist,
    getActiveBlockedPlayers,
    isPlayerBlockedFromRoom,
    syncBlockedPlayersChrome,
    unblockPlayerFromRoom,
    unblockAllPlayersFromRoom,
    toggleRoomLock,
    toggleHideRoomCode,
    openInviteModalForCurrentRoom,
    openBlockedPlayersModalForCurrentRoom,
    kickPlayerFromRoom,
    renamePlayerInRoom,
    rerollPlayerNicknameInRoom,
    closeInviteModalIfInLobby,
    updateInviteModalSpectators,
    clearModalRefs,
  };
}
