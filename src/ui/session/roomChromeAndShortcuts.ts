/**
 * In-room header chrome sync, global host keyboard shortcuts,
 * PWA install state propagation, and locale rerender draft preservation.
 */

import { Lock, LockOpen } from "lucide";
import { relocalizeDefaultTeams } from "@/engine/teams";
import { t } from "@/i18n";
import { type GameCountry, getOwnRecordValue, isUntimedRound, type RoomState } from "@/types";
import { announcePolite } from "../announcer";
import { el, icon, syncToggleButton } from "../dom";
import { roomEngineLoader } from "../loaders/engineLoaders";
import type { PwaInstallController } from "../pwaInstall";
import {
  hostPlayerIdFor,
  MAX_ROUND_EXTENSIONS,
  type SessionChromeBridge,
  type SessionDomRefs,
  type SessionModalBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface RoomChromeAndShortcutsDeps {
  state: SessionState;
  dom: Pick<
    SessionDomRefs,
    | "root"
    | "screenMount"
    | "modalRoot"
    | "headerRoomPill"
    | "headerRoomCodeLabel"
    | "headerLockBtn"
    | "headerSpectatorPill"
    | "headerSpectatorCountLabel"
  >;
  services: Pick<SessionServices, "getActiveUiLocale" | "isSingleKeyShortcutsEnabled">;
  profile: Pick<SessionProfileBridge, "updateUrlRoomParam">;
  chrome: Pick<
    SessionChromeBridge,
    "focusMountedScreen" | "syncHeaderChrome" | "syncDocumentTitle" | "syncShortcutsChrome"
  >;
  modals: Pick<SessionModalBridge, "getActiveModal">;
  database: {
    relocalizeDefaultNickname: (value: string) => string | null;
    syncStoredPlayerNicknames: (targetRoom: RoomState) => void;
    relocalizeHostBots: (
      country: GameCountry,
      onAsyncApplied: () => void,
      failureStage: "country_relocalize" | "locale_relocalize",
    ) => boolean;
  };
  overlays: {
    syncHostStatusBanner: () => void;
    hasReconnectOverlay: () => boolean;
    rerenderReconnectOverlayForLocale: () => void;
  };
  persistence: {
    broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  };
  timer: {
    hasActivePhaseTimer: () => boolean;
    getRoundExtensionsUsed: () => number;
    getResultsRevealCompletedToken: () => number;
    canAutoAdvanceFromResults: (targetRoom: RoomState) => boolean;
    togglePauseRound: () => void;
    extendRoundTimer: () => void;
    togglePauseResultsAutoAdvance: () => void;
    extendResultsAutoAdvance: () => void;
  };
  moderation: {
    getHideRoomCode: () => boolean;
    syncBlockedPlayersChrome: () => void;
    closeInviteModalIfInLobby: (isLobbyPhase: boolean) => void;
  };
  rounds: {
    advanceFromResults: () => void;
  };
  unmountCurrentView: () => void;
  syncScreenView: () => void;
  patchActiveRoomView: () => void;
}

export function createRoomChromeAndShortcuts(deps: RoomChromeAndShortcutsDeps) {
  const {
    state,
    dom,
    services,
    profile,
    chrome,
    modals,
    database,
    overlays,
    persistence,
    timer,
    moderation,
    rounds,
    unmountCurrentView,
    syncScreenView,
    patchActiveRoomView,
  } = deps;

  let lastHeaderLockState: boolean | null = null;
  let lastAnnouncedSpectatorCount: number | null = null;

  const syncRoomHeaderChrome = (): void => {
    const inRoom = state.screen === "room" && state.room !== null;
    const isLobbyPhase = inRoom && state.room !== null && state.room.phase === "lobby";
    const showHeaderRoomPill = inRoom && !state.isSoloSession && !isLobbyPhase;
    dom.headerRoomPill.hidden = !showHeaderRoomPill;
    const showHeaderLock = inRoom && state.role === "host" && !state.isSoloSession && !isLobbyPhase;
    dom.headerLockBtn.hidden = !showHeaderLock;
    chrome.syncShortcutsChrome();
    moderation.closeInviteModalIfInLobby(isLobbyPhase);

    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      ((dom.headerRoomPill.hidden && dom.headerRoomPill.contains(activeEl)) ||
        (dom.headerLockBtn.hidden && dom.headerLockBtn.contains(activeEl)))
    ) {
      chrome.focusMountedScreen(true);
    }
    if (showHeaderLock && state.room) {
      const locked = Boolean(state.room.isLocked);
      if (locked !== lastHeaderLockState) {
        lastHeaderLockState = locked;
        const lockLabel = t("nav.lockRoom");
        syncToggleButton(dom.headerLockBtn, {
          pressed: locked,
          ariaLabel: lockLabel,
          title: lockLabel,
        });
        dom.headerLockBtn.dataset.roomLocked = String(locked);
        const lockBase =
          "min-h-[44px] min-w-[44px] px-0 lg:px-3.5 rounded-xl text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition";
        dom.headerLockBtn.className = locked
          ? `${lockBase} bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/55 ring-1 ring-amber-400/40 text-amber-200`
          : `${lockBase} glass-pill hover:bg-slate-800/90 text-slate-200`;
        dom.headerLockBtn.replaceChildren(
          icon(
            locked ? Lock : LockOpen,
            locked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
          ),
          el("span", {
            className: "hidden lg:inline whitespace-nowrap",
            text: lockLabel,
          }),
        );
      }
    }
    if (inRoom && state.room && !state.isSoloSession) {
      const hideRoomCode = moderation.getHideRoomCode();
      dom.headerRoomCodeLabel.textContent = hideRoomCode ? "••••" : state.room.code;
      dom.headerRoomPill.setAttribute(
        "aria-label",
        hideRoomCode ? t("nav.inviteAria") : t("nav.inviteCodeAria", { code: state.room.code }),
      );
      dom.headerRoomPill.dataset.roomCodeHidden = String(hideRoomCode);
      dom.headerRoomPill.setAttribute("title", t("nav.inviteTitle"));
      if (hideRoomCode && new URLSearchParams(window.location.search).has("room")) {
        profile.updateUrlRoomParam(null);
      }
      const roomEngine = roomEngineLoader.get();
      const spectatorCount = roomEngine
        ? roomEngine.getConnectedSpectatorCount(state.room)
        : Object.values(state.room.spectators ?? {}).filter((s) => s.connected).length;
      dom.headerSpectatorPill.hidden = spectatorCount <= 0;
      if (spectatorCount > 0) {
        dom.headerSpectatorCountLabel.textContent = t("nav.specs", { count: spectatorCount });
        dom.headerSpectatorPill.setAttribute(
          "aria-label",
          spectatorCount === 1
            ? t("nav.specsOneAria")
            : t("nav.specsAria", { count: spectatorCount }),
        );
      } else {
        dom.headerSpectatorCountLabel.textContent = "";
      }
      if (lastAnnouncedSpectatorCount === null) {
        lastAnnouncedSpectatorCount = spectatorCount;
      } else if (lastAnnouncedSpectatorCount !== spectatorCount) {
        lastAnnouncedSpectatorCount = spectatorCount;
        announcePolite(
          spectatorCount === 0
            ? t("nav.specsNoneAria")
            : spectatorCount === 1
              ? t("nav.specsOneAria")
              : t("nav.specsAria", { count: spectatorCount }),
        );
      }
    } else {
      dom.headerRoomCodeLabel.textContent = "";
      dom.headerSpectatorPill.hidden = true;
      dom.headerSpectatorCountLabel.textContent = "";
      lastAnnouncedSpectatorCount = null;
    }
    moderation.syncBlockedPlayersChrome();
    overlays.syncHostStatusBanner();
  };

  const handleGlobalKeyDown = (
    ev: KeyboardEvent,
    target: HTMLElement | null,
    isEditableTarget: boolean,
  ): void => {
    // Host presentation shortcuts (layout-independent via ev.code)
    if (
      state.role !== "host" ||
      state.screen !== "room" ||
      !state.room ||
      overlays.hasReconnectOverlay() ||
      ev.ctrlKey ||
      ev.metaKey ||
      ev.altKey ||
      isEditableTarget
    ) {
      return;
    }

    if (modals.getActiveModal() || dom.modalRoot.querySelector("dialog[open]")) {
      return;
    }

    const singleKeyEnabled = services.isSingleKeyShortcutsEnabled();
    const isSpaceKey = singleKeyEnabled && !ev.shiftKey && ev.code === "Space";
    const isEnterKey = !ev.shiftKey && (ev.code === "Enter" || ev.code === "NumpadEnter");
    const isInteractiveTriggerFocused = Boolean(
      target?.closest('button, a, summary, [role="button"]'),
    );

    if (state.room.phase === "lobby") {
      if (isEnterKey && !isInteractiveTriggerFocused) {
        const startBtn = dom.screenMount.querySelector<HTMLButtonElement>("#btn-start-game");
        if (startBtn && !startBtn.disabled) {
          ev.preventDefault();
          startBtn.click();
        }
      }
      return;
    }

    if (state.room.phase === "input") {
      if (
        !singleKeyEnabled ||
        state.activeDailyChallenge ||
        isUntimedRound(state.room.settings, {
          soloMode: state.isSoloSession,
          dailyChallenge: Boolean(state.activeDailyChallenge),
        })
      ) {
        return;
      }
      if (!ev.shiftKey && ev.code === "KeyP") {
        if (!state.room.isFinalizingRound) {
          ev.preventDefault();
          timer.togglePauseRound();
        }
        return;
      }
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (
          !state.room.isFinalizingRound &&
          timer.getRoundExtensionsUsed() < MAX_ROUND_EXTENSIONS
        ) {
          ev.preventDefault();
          timer.extendRoundTimer();
        }
      }
      return;
    }

    if (state.room.phase === "results") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        if (state.mountedView?.results?.skipReveal()) {
          ev.preventDefault();
          return;
        }
        const nextRoundBtn = dom.screenMount.querySelector<HTMLButtonElement>("#btn-next-round");
        if (
          timer.getResultsRevealCompletedToken() === state.room.roundToken &&
          nextRoundBtn &&
          !nextRoundBtn.disabled
        ) {
          ev.preventDefault();
          rounds.advanceFromResults();
        }
        return;
      }

      if (!singleKeyEnabled) return;

      const isResultsAutoAdvanceActive =
        timer.getResultsRevealCompletedToken() === state.room.roundToken &&
        timer.canAutoAdvanceFromResults(state.room) &&
        (state.room.roundTotalDurationMs > 0 ||
          timer.hasActivePhaseTimer() ||
          Boolean(state.room.isPaused));

      if (!ev.shiftKey && ev.code === "KeyP") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          timer.togglePauseResultsAutoAdvance();
        }
        return;
      }

      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          timer.extendResultsAutoAdvance();
        }
      }
      return;
    }

    if (state.room.phase === "podium") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        const playAgainBtn = dom.screenMount.querySelector<HTMLButtonElement>("#btn-play-again");
        if (playAgainBtn && !playAgainBtn.disabled) {
          ev.preventDefault();
          playAgainBtn.click();
        }
      }
    }
  };

  const handlePwaInstallChange = (
    installState: ReturnType<PwaInstallController["getState"]>,
  ): void => {
    state.mountedView?.podium?.setInstallPromptState(
      installState.mode,
      installState.canShowPodiumPrompt,
    );
  };

  const handleLocaleChange = (helpers: {
    readDraft: (selector: string) => string;
    restoreDraft: (selector: string, value: string) => void;
    runLocaleRerender: (fn: () => void) => void;
  }): void => {
    const draftGuess = helpers.readDraft("#inp-guess");
    const shadowGuessEl = dom.root.querySelector<HTMLInputElement>("#inp-shadow-guess");
    const draftShadowGuess = shadowGuessEl ? shadowGuessEl.value : null;
    const customPresetNameEl = dom.root.querySelector<HTMLInputElement>("#inp-custom-preset-name");
    const draftCustomPresetName = customPresetNameEl ? customPresetNameEl.value : null;
    const hostNickEl = dom.root.querySelector<HTMLInputElement>("#inp-host-nick");
    const draftHostNick =
      hostNickEl &&
      (hostNickEl.value === "" || !database.relocalizeDefaultNickname(hostNickEl.value))
        ? hostNickEl.value
        : null;
    const guestNickEl = dom.root.querySelector<HTMLInputElement>("#inp-guest-nick");
    const draftGuestNick = guestNickEl ? guestNickEl.value : null;
    const specNickEl = dom.root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick");
    const draftSpecNick = specNickEl ? specNickEl.value : null;

    const nextDefaultHostNick = database.relocalizeDefaultNickname(state.hostNickname);
    if (nextDefaultHostNick) state.hostNickname = nextDefaultHostNick;

    const rerenderForLocale = (): void => {
      unmountCurrentView();
      helpers.runLocaleRerender(syncScreenView);
    };

    if (state.role === "host" && state.room) {
      let roomPlayersChanged = false;
      const hId = hostPlayerIdFor(state.room.code);
      const hostPlayer = getOwnRecordValue(state.room.players, hId);
      if (hostPlayer) {
        const nextPlayerDefaultNick = database.relocalizeDefaultNickname(hostPlayer.nickname);
        if (nextPlayerDefaultNick && nextPlayerDefaultNick !== hostPlayer.nickname) {
          const roomEngine = roomEngineLoader.get();
          hostPlayer.nickname = roomEngine
            ? roomEngine.disambiguateNickname(
                nextPlayerDefaultNick,
                state.room.players,
                hId,
                services.getActiveUiLocale(),
              )
            : nextPlayerDefaultNick;
          roomPlayersChanged = true;
        }
      }

      if (
        Object.values(state.room.players).some((p) => p.isBot) &&
        database.relocalizeHostBots(
          state.room.settings.country,
          () => {
            const phase = state.screen === "room" ? state.room?.phase : null;
            if (phase === "results" || phase === "podium") rerenderForLocale();
            else patchActiveRoomView();
          },
          "locale_relocalize",
        )
      ) {
        roomPlayersChanged = true;
      }

      const roomTeamsChanged =
        Boolean(state.room.teams) &&
        relocalizeDefaultTeams(state.room.teams, services.getActiveUiLocale());
      if (roomPlayersChanged) database.syncStoredPlayerNicknames(state.room);
      if (roomPlayersChanged || roomTeamsChanged) persistence.broadcastHostRoom();
    }

    lastHeaderLockState = null;
    if (state.screen === "room") {
      if (state.mountedView?.recovery) {
        chrome.syncHeaderChrome();
        chrome.syncDocumentTitle();
      } else {
        rerenderForLocale();
      }
    }

    if (draftGuess) helpers.restoreDraft("#inp-guess", draftGuess);
    if (draftShadowGuess !== null) {
      if (!dom.root.querySelector<HTMLInputElement>("#inp-shadow-guess")) {
        dom.root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.click();
      }
      helpers.restoreDraft("#inp-shadow-guess", draftShadowGuess);
    }
    if (draftCustomPresetName !== null) {
      helpers.restoreDraft("#inp-custom-preset-name", draftCustomPresetName);
    }
    if (draftHostNick !== null) helpers.restoreDraft("#inp-host-nick", draftHostNick);
    if (draftGuestNick !== null) {
      if (!dom.root.querySelector<HTMLInputElement>("#inp-guest-nick")) {
        dom.root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.click();
      }
      helpers.restoreDraft("#inp-guest-nick", draftGuestNick);
    }
    if (draftSpecNick !== null) helpers.restoreDraft("#inp-spectator-claim-nick", draftSpecNick);

    overlays.rerenderReconnectOverlayForLocale();
  };

  return {
    syncRoomHeaderChrome,
    handleGlobalKeyDown,
    handlePwaInstallChange,
    handleLocaleChange,
  };
}
