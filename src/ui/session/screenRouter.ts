/**
 * In-room screen router & per-phase screen mount builders (lobby, countdown, input, results, podium),
 * header chrome sync, host keyboard shortcuts, and locale rerender preservation.
 */

import { Lock, LockOpen } from "lucide";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import { findNextUnplayedDailyDateKey } from "@/engine/dailyArchive";
import { getDailyDateKey } from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import {
  assignPlayerToTeam,
  autoBalanceTeams,
  ensureRoomTeams,
  relocalizeDefaultTeams,
  renameTeam,
} from "@/engine/teams";
import { t } from "@/i18n";
import {
  isCuratedFriendlyNickname,
  MAX_NICKNAME_REROLLS,
  pickUniqueFriendlyNickname,
} from "@/i18n/friendlyNicknames";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { saveHostSettings } from "@/network/storage/hostSettings";
import { saveHomeCountry } from "@/network/storage/preferences";
import { savePlayerAvatar, savePlayerProfile } from "@/network/storage/profile";
import type { loadPlayerSession } from "@/network/storage/sessions";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { sanitizeBaseUrl } from "@/network/url";
import { classifyErrorKind, reportDiagnostic, setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type GameSettings,
  getOwnRecordValue,
  isUntimedRound,
  isValidAvatarColor,
  isValidAvatarEmoji,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
  type RoundPhase,
  resolveGameCountry,
  resolveRoundDurationSec,
} from "@/types";
import { announcePolite } from "../announcer";
import { createScreenRecoveryCard } from "../components/screenRecoveryCard";
import { stopActiveConfetti } from "../confettiStop";
import { el, icon, syncSingleKeyShortcutsInTree, syncToggleButton } from "../dom";
import { runDeferredModule } from "../lazyLoader";
import { nameInsightsCardLoader } from "../loaders/componentLoaders";
import {
  constraintsLoader,
  nameInsightsDataLoader,
  roomEngineLoader,
} from "../loaders/engineLoaders";
import {
  countdownScreenLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  podiumScreenLoader,
  resultsScreenLoader,
} from "../loaders/screenLoaders";
import type { PwaInstallController } from "../pwaInstall";
import type { BlockedPlayerInfo } from "../screens/lobby";
import type { PodiumDailyChallengeInfo } from "../screens/podium";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import { clearShadowGuess } from "../shadowGuessStore";
import {
  type CreateHostSessionOptions,
  didCoreMatchRulesChange,
  getDefaultHostNickname,
  hostPlayerIdFor,
  MAX_ROUND_EXTENSIONS,
  type MountedRoomView,
  type SessionChromeBridge,
  type SessionDomRefs,
  type SessionHomeBridge,
  type SessionModalBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface ScreenRouterDeps {
  state: SessionState;
  dom: SessionDomRefs;
  services: SessionServices;
  profile: Pick<
    SessionProfileBridge,
    | "setSelectedHomeCountry"
    | "getPreferredAvatar"
    | "setPreferredAvatar"
    | "setPreferredNickname"
    | "updateUrlCountryParam"
    | "updateUrlRoomParam"
  >;
  home: Pick<
    SessionHomeBridge,
    "isLocaleRerender" | "hasMountedHomeView" | "unmountHomeView" | "showHomeScreen"
  >;
  chrome: SessionChromeBridge;
  modals: Pick<
    SessionModalBridge,
    "getActiveModal" | "openDailyHubModalForCountry" | "openStatsBackupModal"
  >;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
  getNamesDbLoadErrToast: () => string;
  relocalizeDefaultNickname: (value: string) => string | null;
  syncStoredPlayerNicknames: (targetRoom: RoomState) => void;
  relocalizeHostBots: (
    country: GameCountry,
    onAsyncApplied: () => void,
    failureStage: "country_relocalize" | "locale_relocalize",
  ) => boolean;
  getEffectiveRoomPeerStatus: () => PeerStatus;
  handleHostReconnect: () => void;
  syncHostStatusBanner: () => void;
  sendLocalReaction: (emoji: ReactionEmoji) => void;
  clearReactionOverlay: () => void;
  hasReconnectOverlay: () => boolean;
  rerenderReconnectOverlayForLocale: () => void;
  isInHostBatch: () => boolean;
  markHostBatchViewPatch: () => void;
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  patchCurrentPlayerSession: (
    patch: Partial<
      Pick<
        NonNullable<ReturnType<typeof loadPlayerSession>>,
        "avatarEmoji" | "avatarColor" | "nickname"
      >
    >,
  ) => void;
  addBotsToRoom: (count: number) => void;
  flushPendingBotGuesses: (activeDb?: NameDatabase | null, allowDuringFinalizing?: boolean) => void;
  hasActivePhaseTimer: () => boolean;
  getRoundExtensionsUsed: () => number;
  getResultsRevealCompletedToken: () => number;
  setResultsRevealCompletedToken: (token: number) => void;
  getResultsAutoAdvancePauseReason: () => ResultsAutoAdvancePauseReason | null;
  computeCurrentRemainingMs: () => number;
  getInputTotalDurationMs: (target: RoomState) => number;
  canAutoAdvanceFromResults: (targetRoom: RoomState) => boolean;
  togglePauseRound: () => void;
  extendRoundTimer: () => void;
  startResultsAutoAdvanceIfEligible: () => void;
  pauseResultsAutoAdvance: (reason?: ResultsAutoAdvancePauseReason) => void;
  clearResultsAutoAdvanceKickPauseReason: () => void;
  togglePauseResultsAutoAdvance: () => void;
  extendResultsAutoAdvance: () => void;
  getHideRoomCode: () => boolean;
  getActiveBlockedPlayers: () => BlockedPlayerInfo[];
  syncBlockedPlayersChrome: () => void;
  unblockPlayerFromRoom: (playerId: string) => boolean;
  unblockAllPlayersFromRoom: () => void;
  toggleRoomLock: () => void;
  toggleHideRoomCode: () => void;
  kickPlayerFromRoom: (playerId: string) => void;
  renamePlayerInRoom?: (playerId: string, nickname: string) => void;
  rerollPlayerNicknameInRoom?: (playerId: string) => void;
  closeInviteModalIfInLobby: (isLobbyPhase: boolean) => void;
  updateInviteModalSpectators: (allowed: boolean) => void;
  ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
  startRound: (targetRound?: number) => void;
  recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
  returnPlayerFromAfk?: (playerId: string) => boolean;
  finalizeRound: (options?: { flushPendingBots?: boolean; allowRetry?: boolean }) => Promise<void>;
  retryFinalizeRound: () => void;
  skipFailedRound: () => void;
  advanceFromResults: () => void;
  autoBalanceAndContinue?: () => void;
  endMatchEarly?: () => void;
  restartSameRoom: () => void;
  clearSeatClaimTimeout: () => void;
  pushRoomHistoryGuard: () => void;
  isRelayFailoverActive: () => boolean;
  leaveToHome: () => void;
  exitRoomToHome: () => void;
  requestRoomExit: () => void;
  handleManualHostTransfer: (targetPlayerId: string) => void;
  claimOpenSeat: (nextNickname?: string, nextAvatar?: PlayerAvatar) => boolean;
  createHostSession: (options: CreateHostSessionOptions) => void;
  startDailyChallengeSession: (country?: GameCountry, targetDateKey?: string) => void;
}

interface PhaseMountContext {
  viewKey: string;
  isSeatClaimRemount: boolean;
  isMountCurrent: () => boolean;
  finishRoomMount: (nextView: MountedRoomView, element: HTMLElement) => void;
  handleScreenLoadError: () => void;
  toggleLocalPlayerReady: (
    expectedPhase: "lobby" | "podium",
    ready: boolean,
    patchView: (nextRoom: RoomState) => void,
  ) => void;
}

export function createScreenRouter(deps: ScreenRouterDeps) {
  const {
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    ensureHostDb,
    getNamesDbLoadErrToast,
    relocalizeDefaultNickname,
    syncStoredPlayerNicknames,
    relocalizeHostBots,
    getEffectiveRoomPeerStatus,
    handleHostReconnect,
    syncHostStatusBanner,
    sendLocalReaction,
    clearReactionOverlay,
    hasReconnectOverlay,
    rerenderReconnectOverlayForLocale,
    isInHostBatch,
    markHostBatchViewPatch,
    broadcastHostRoom,
    patchCurrentPlayerSession,
    addBotsToRoom,
    flushPendingBotGuesses,
    hasActivePhaseTimer,
    getRoundExtensionsUsed,
    getResultsRevealCompletedToken,
    setResultsRevealCompletedToken,
    getResultsAutoAdvancePauseReason,
    computeCurrentRemainingMs,
    getInputTotalDurationMs,
    canAutoAdvanceFromResults,
    togglePauseRound,
    extendRoundTimer,
    startResultsAutoAdvanceIfEligible,
    pauseResultsAutoAdvance,
    clearResultsAutoAdvanceKickPauseReason,
    togglePauseResultsAutoAdvance,
    extendResultsAutoAdvance,
    getHideRoomCode,
    getActiveBlockedPlayers,
    syncBlockedPlayersChrome,
    unblockPlayerFromRoom,
    unblockAllPlayersFromRoom,
    toggleRoomLock,
    toggleHideRoomCode,
    kickPlayerFromRoom,
    renamePlayerInRoom,
    rerollPlayerNicknameInRoom,
    closeInviteModalIfInLobby,
    updateInviteModalSpectators,
    ensureHostPlayer,
    startRound,
    recordHostSubmission,
    returnPlayerFromAfk,
    finalizeRound,
    retryFinalizeRound,
    skipFailedRound,
    advanceFromResults,
    restartSameRoom,
    clearSeatClaimTimeout,
    pushRoomHistoryGuard,
    isRelayFailoverActive,
    leaveToHome,
    exitRoomToHome,
    requestRoomExit,
    handleManualHostTransfer,
    claimOpenSeat,
    createHostSession,
    startDailyChallengeSession,
  } = deps;
  const showToast = services.toastController.showToast;

  let screenMountGeneration = 0;
  let lastHeaderLockState: boolean | null = null;
  let lastAnnouncedSpectatorCount: number | null = null;

  const bumpScreenMountGeneration = (): void => {
    screenMountGeneration += 1;
  };

  const unmountCurrentView = (): void => {
    clearSeatClaimTimeout();
    home.unmountHomeView();
    state.mountedView?.lobby?.dispose();
    state.mountedView?.input?.dispose();
    state.mountedView?.results?.dispose();
    state.mountedView?.podium?.dispose?.();
    state.mountedView?.recovery?.dispose();
    state.mountedView = null;
    clearReactionOverlay();
    stopActiveConfetti();
    services.toastController.handleScreenUnmount();
  };

  const notifyExistingScreenRecoveryError = (recoveryKey: string): boolean => {
    if (state.mountedView?.key !== recoveryKey || !state.mountedView.recovery) {
      return false;
    }
    state.mountedView.recovery.setBusy(false);
    state.mountedView.recovery.resetAnnouncement();
    state.mountedView.recovery.announceError();
    showToast(t("app.screenLoadErr"));
    return true;
  };

  const showSessionLoadRecovery = (recoveryKey: string, onRetry: () => void): void => {
    if (notifyExistingScreenRecoveryError(recoveryKey)) {
      return;
    }
    const hadPreviousView = state.mountedView !== null || home.hasMountedHomeView();
    const recoveryView = createScreenRecoveryCard({
      onRetry: () => {
        if (services.isDisposed()) return;
        recoveryView.setBusy(true);
        onRetry();
      },
      onReturnHome: () => {
        services.sound.unlock();
        leaveToHome();
      },
      onReloadPage: () => {
        services.reloadPage();
      },
    });
    unmountCurrentView();
    dom.screenMount.replaceChildren(recoveryView.element);
    state.mountedView = {
      key: recoveryKey,
      screen: "room",
      phase: "lobby",
      round: 0,
      recovery: recoveryView,
    };
    chrome.resetWindowScroll();
    chrome.focusMountedScreen(hadPreviousView);
    recoveryView.announceError();
    showToast(t("app.screenLoadErr"));
  };

  const applyActiveRoomViewPatch = (): void => {
    if (!state.room || !state.mountedView || state.mountedView.screen !== "room") return;
    chrome.syncHeaderChrome();
    if (state.room.phase === "lobby" && state.mountedView.lobby) {
      state.mountedView.lobby.patch(
        state.room,
        getEffectiveRoomPeerStatus(),
        state.role === "host" && !state.isSoloSession ? getActiveBlockedPlayers() : [],
      );
    } else if (
      (state.room.phase === "input" || state.room.phase === "finalizing") &&
      state.mountedView.input
    ) {
      state.mountedView.input.patchRoom(state.room);
    } else if (state.room.phase === "results" && state.mountedView.results) {
      state.mountedView.results.patch(state.room);
    } else if (state.room.phase === "podium" && state.mountedView.podium) {
      state.mountedView.podium.patch(state.room);
    }
  };

  const patchActiveRoomView = (): void => {
    if (isInHostBatch()) {
      markHostBatchViewPatch();
      return;
    }
    applyActiveRoomViewPatch();
  };

  const patchInputRoomView = (): void => {
    if (!state.room) return;
    if (isInHostBatch()) {
      markHostBatchViewPatch();
      return;
    }
    state.mountedView?.input?.patchRoom(state.room);
  };

  const syncAmbientMusic = (): void => {
    const isHostOrSolo =
      state.screen === "room" &&
      state.room !== null &&
      (state.role === "host" || state.isSoloSession);
    if (!isHostOrSolo || !state.room || state.room.isPaused) {
      services.sound.stopMusic();
      return;
    }
    if (state.room.phase === "lobby") {
      services.sound.setMusicTrack("lobby");
    } else if (state.room.phase === "input") {
      services.sound.setMusicTrack("input");
    } else {
      services.sound.stopMusic();
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Per-Phase Screen Mount Builders                                          */
  /* ------------------------------------------------------------------------ */

  const mountLobbyScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const mountLobby = (mod: typeof import("../screens/lobby")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const lobbyView = mod.createLobbyScreen(
        state.room,
        state.role,
        state.localPlayerId,
        getEffectiveRoomPeerStatus(),
        services.publicBaseUrl,
        state.isSoloSession ? state.soloNicknameInputValue : state.hostNickname,
        {
          onUpdateSettings: (patch: Partial<GameSettings>) => {
            if (!state.room || state.role !== "host") return;
            const prevSettings = state.room.settings;
            const prevCountry = resolveGameCountry(prevSettings.country);
            const nextCountry = resolveGameCountry(patch.country ?? prevSettings.country);
            const nextRoundDurationSec = resolveRoundDurationSec(
              patch.roundDurationSec ?? prevSettings.roundDurationSec,
              {
                soloMode: state.isSoloSession,
                dailyChallenge: Boolean(state.activeDailyChallenge),
              },
            );
            state.room.settings = {
              ...prevSettings,
              ...patch,
              country: nextCountry,
              roundDurationSec: nextRoundDurationSec,
            };
            const persistRoomSettings = (settings: GameSettings): void => {
              if (state.activeDailyChallenge) return;
              if (state.isSoloSession) {
                const { hostPlays: _ignoredHostPlays, ...soloPersistableSettings } = settings;
                saveHostSettings(soloPersistableSettings);
              } else {
                saveHostSettings(settings);
              }
            };
            if (nextCountry !== prevCountry) {
              const applyPoolReconciliation = (
                constraintsMod: typeof import("@/engine/constraints"),
                target: RoomState,
              ): void => {
                const { nextPool } = constraintsMod.reconcileCustomConstraintPoolForCountrySwitch(
                  target.settings.customConstraintPool,
                  prevCountry,
                  nextCountry,
                );
                target.settings = {
                  ...target.settings,
                  customConstraintPool: nextPool,
                  customConstraintId: nextPool[0] ?? "none",
                };
              };
              const constraintsMod = constraintsLoader.get();
              if (constraintsMod) {
                applyPoolReconciliation(constraintsMod, state.room);
              } else {
                const targetRoom = state.room;
                const expectedPool = state.room.settings.customConstraintPool;
                void constraintsLoader
                  .load()
                  .then((loadedMod) => {
                    if (
                      services.isDisposed() ||
                      state.room !== targetRoom ||
                      state.role !== "host" ||
                      resolveGameCountry(state.room.settings.country) !== nextCountry ||
                      state.room.settings.customConstraintPool !== expectedPool
                    ) {
                      return;
                    }
                    applyPoolReconciliation(loadedMod, state.room);
                    persistRoomSettings(state.room.settings);
                    broadcastHostRoom();
                    state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
                  })
                  .catch(() => {
                    // benign-catch: best-effort async pool reconciliation; startRound retries constraintsLoader.load()
                  });
              }
              relocalizeHostBots(
                nextCountry,
                () => {
                  if (state.room) {
                    state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
                  }
                },
                "country_relocalize",
              );
              profile.setSelectedHomeCountry(nextCountry);
              saveHomeCountry(nextCountry);
              profile.updateUrlCountryParam(nextCountry);
              void ensureHostDb(nextCountry).catch((err) => {
                reportDiagnostic("ui.db_preload", err, {
                  failureStage: "country_change",
                  country: nextCountry,
                  errorKind: classifyErrorKind(err),
                });
                if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
                  showToast(getNamesDbLoadErrToast());
                }
              });
            }
            if (didCoreMatchRulesChange(prevSettings, state.room.settings)) {
              let resetGuestReadyCount = 0;
              for (const p of Object.values(state.room.players)) {
                if (!p.isHost && !p.isBot && p.connected) {
                  if (p.ready === true) {
                    resetGuestReadyCount += 1;
                  }
                  p.ready = false;
                }
              }
              if (resetGuestReadyCount > 0) {
                lobbyView.showRulesResetNotice?.();
                showToast(t("app.rulesChangedReadyResetHost"));
              }
            }
            if (patch.botDifficulty) {
              for (const p of Object.values(state.room.players)) {
                if (p.isBot) p.botDifficulty = patch.botDifficulty;
              }
            }
            if (patch.allowSpectators !== undefined) {
              updateInviteModalSpectators(patch.allowSpectators !== false);
              showToast(
                patch.allowSpectators !== false
                  ? t("app.spectatorsEnabled")
                  : t("app.spectatorsDisabled"),
              );
            }
            if (patch.friendlyNicknames !== undefined) {
              const enabled = patch.friendlyNicknames === true;
              if (enabled) {
                const roomLocale = services.getActiveUiLocale();
                const roomEngine = roomEngineLoader.get();
                for (const p of Object.values(state.room.players)) {
                  if (p.isHost || p.isBot) continue;
                  const playerLocale = state.guestUiLocales.get(p.id) ?? roomLocale;
                  if (typeof p.nicknameRerollsRemaining !== "number") {
                    p.nicknameRerollsRemaining = MAX_NICKNAME_REROLLS;
                  }
                  if (!isCuratedFriendlyNickname(p.nickname, playerLocale)) {
                    const candidate = pickUniqueFriendlyNickname(state.room.players, playerLocale, {
                      excludePlayerId: p.id,
                    });
                    p.nickname = roomEngine
                      ? roomEngine.disambiguateNickname(
                          candidate,
                          state.room.players,
                          p.id,
                          playerLocale,
                        )
                      : candidate;
                  }
                }
                if (state.room.spectators) {
                  const specNames: string[] = [];
                  for (const spec of Object.values(state.room.spectators)) {
                    const specLocale = state.guestUiLocales.get(spec.id) ?? roomLocale;
                    if (!isCuratedFriendlyNickname(spec.nickname, specLocale)) {
                      const candidate = pickUniqueFriendlyNickname(state.room.players, specLocale, {
                        excludeNicknames: specNames,
                      });
                      spec.nickname = roomEngine
                        ? roomEngine.disambiguateNickname(
                            candidate,
                            state.room.players,
                            undefined,
                            specLocale,
                          )
                        : candidate;
                    }
                    specNames.push(spec.nickname);
                  }
                }
              }
              const friendlyNotice = enabled
                ? t("app.friendlyNicknamesEnabled")
                : t("app.friendlyNicknamesDisabled");
              showToast(friendlyNotice);
              announcePolite(friendlyNotice);
            }
            if (patch.finalRoundMultiplier !== undefined) {
              showToast(
                patch.finalRoundMultiplier !== false
                  ? t("app.finalRoundMultiplierEnabled")
                  : t("app.finalRoundMultiplierDisabled"),
              );
            }
            if (
              !state.isSoloSession &&
              !state.activeDailyChallenge &&
              (patch.teamMode !== undefined || patch.teamCount !== undefined) &&
              state.room.settings.teamMode === true
            ) {
              ensureRoomTeams(state.room, services.getActiveUiLocale());
            }
            persistRoomSettings(state.room.settings);
            broadcastHostRoom();
            lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
          },
          onToggleHostPlays: (enabled, nick) => {
            if (!state.room || state.role !== "host") return;
            ensureHostPlayer(state.room, enabled, nick);
            if (!state.activeDailyChallenge && !state.isSoloSession) {
              saveHostSettings(state.room.settings);
            }
            broadcastHostRoom();
            lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
          },
          onHostNicknameChange: (nick) => {
            if (!state.room || state.role !== "host") return;
            const trimmed = nick.trim().slice(0, 18);
            if (state.isSoloSession) {
              state.soloNicknameInputValue = nick.slice(0, 18);
              profile.setPreferredNickname(trimmed);
              savePlayerProfile({ nickname: trimmed || null });
              state.hostNickname = trimmed || t("app.defaultPlayerNick");
            } else {
              state.hostNickname = trimmed || getDefaultHostNickname();
            }
            const hId = hostPlayerIdFor(state.room.code);
            const hostPlayer = getOwnRecordValue(state.room.players, hId);
            if (hostPlayer) {
              const roomEngine = roomEngineLoader.get();
              hostPlayer.nickname = roomEngine
                ? roomEngine.disambiguateNickname(
                    state.hostNickname,
                    state.room.players,
                    hId,
                    services.getActiveUiLocale(),
                  )
                : state.hostNickname;
              broadcastHostRoom();
              lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
            }
          },
          onUpdateAvatar: (nextAvatar) => {
            if (state.room?.phase !== "lobby") return;
            if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
              return;
            }
            profile.setPreferredAvatar({ ...nextAvatar });
            savePlayerAvatar(profile.getPreferredAvatar());

            if (state.role === "host") {
              const hId = hostPlayerIdFor(state.room.code);
              const hostPlayer = getOwnRecordValue(state.room.players, hId);
              if (hostPlayer) {
                hostPlayer.avatarEmoji = nextAvatar.emoji;
                hostPlayer.avatarColor = nextAvatar.color;
                broadcastHostRoom();
                lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
              }
              return;
            }

            if (state.role === "player" && state.localPlayerId && state.clientTransport) {
              state.clientTransport.updateAvatar?.(nextAvatar.emoji, nextAvatar.color);
              const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
              if (selfPlayer) {
                selfPlayer.avatarEmoji = nextAvatar.emoji;
                selfPlayer.avatarColor = nextAvatar.color;
                lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
              }
              patchCurrentPlayerSession({
                avatarEmoji: nextAvatar.emoji,
                avatarColor: nextAvatar.color,
              });
            }
          },
          onUpdateNickname: (nextNickname) => {
            if (state.room?.phase !== "lobby") return;
            if (state.room.settings.friendlyNicknames === true) return;
            if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
            const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
            if (selfPlayer?.nicknameLockedByHost === true) return;
            const trimmed = nextNickname.trim().slice(0, 18);
            if (trimmed.length < 2) return;
            const sent = state.clientTransport.updateNickname?.(trimmed);
            if (sent === false) return;
            if (selfPlayer) {
              selfPlayer.nickname = trimmed;
              lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
            }
            patchCurrentPlayerSession({ nickname: trimmed });
          },
          onRerollNickname: () => {
            if (state.room?.phase !== "lobby") return;
            if (state.room.settings.friendlyNicknames !== true) return;
            if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
            const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
            const remaining =
              typeof selfPlayer?.nicknameRerollsRemaining === "number"
                ? selfPlayer.nicknameRerollsRemaining
                : MAX_NICKNAME_REROLLS;
            if (remaining <= 0) return;
            state.clientTransport.rerollNickname?.();
          },
          onToggleReady: (ready) =>
            ctx.toggleLocalPlayerReady("lobby", ready, (nextRoom) =>
              lobbyView.patch(nextRoom, getEffectiveRoomPeerStatus()),
            ),
          onClaimSeat: (nextNickname, nextAvatar) => claimOpenSeat(nextNickname, nextAvatar),
          onAddBot: (count) => addBotsToRoom(count),
          onAssignPlayerTeam: (playerId, teamId) => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            if (assignPlayerToTeam(state.room, playerId, teamId)) {
              broadcastHostRoom();
              lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
            }
          },
          onRenameTeam: (teamId, name) => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            if (renameTeam(state.room, teamId, name)) {
              broadcastHostRoom();
              lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
            }
          },
          onAutoBalanceTeams: () => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            ensureRoomTeams(state.room, services.getActiveUiLocale());
            autoBalanceTeams(state.room);
            broadcastHostRoom();
            lobbyView.patch(state.room, getEffectiveRoomPeerStatus());
            showToast(t("lobby.teamAutoBalancedToast"));
          },
          onKickPlayer: (pid) => kickPlayerFromRoom(pid),
          onRenamePlayer: renamePlayerInRoom
            ? (pid, nickname) => renamePlayerInRoom(pid, nickname)
            : undefined,
          onRerollPlayerNickname: rerollPlayerNicknameInRoom
            ? (pid) => rerollPlayerNicknameInRoom(pid)
            : undefined,
          onTransferHost: (pid) => handleManualHostTransfer(pid),
          onUnblockPlayer: (pid) => unblockPlayerFromRoom(pid),
          onUnblockAllPlayers: () => unblockAllPlayersFromRoom(),
          onToggleRoomLock: () => toggleRoomLock(),
          onToggleHideRoomCode: () => toggleHideRoomCode(),
          onStartGame: () => startRound(),
          onSendReaction: state.isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
          onNotify: showToast,
          onReconnect: handleHostReconnect,
          onSwitchToParty: () => {
            if (!state.room) {
              createHostSession({ soloMode: false });
              return;
            }
            createHostSession({
              soloMode: false,
              preserveFromSolo: {
                settings: { ...state.room.settings },
                nickname: state.hostNickname,
              },
            });
          },
        },
        {
          soloMode: state.isSoloSession,
          blockedPlayers:
            state.role === "host" && !state.isSoloSession ? getActiveBlockedPlayers() : [],
          spectatorAvatar:
            state.role === "spectator" ? { ...profile.getPreferredAvatar() } : undefined,
          locale: services.getActiveUiLocale(),
          initialPresetName: state.activeLobbyPresetName || undefined,
          relayFailoverActive: isRelayFailoverActive(),
          hideRoomCode: getHideRoomCode(),
          isOffline: services.connectivity.isOffline(),
          offlinePackReadiness: services.getOfflinePackReadiness?.(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "lobby",
          round: state.room.round,
          lobby: lobbyView,
        },
        lobbyView.element,
      );
      countdownScreenLoader.prefetch();
      inputScreenLoader.prefetch();
    };

    runDeferredModule(lobbyScreenLoader, mountLobby, ctx.handleScreenLoadError);
  };

  const mountCountdownScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const mountCountdown = (mod: typeof import("../screens/countdown")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const countdownView = mod.createCountdownScreen(
        state.room,
        Math.max(
          1,
          Math.ceil(state.room.roundRemainingMs / 1000) || state.room.settings.countdownSec,
        ),
        {
          locale: services.getActiveUiLocale(),
          dailyChallenge: Boolean(state.activeDailyChallenge),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "countdown",
          round: state.room.round,
          countdown: countdownView,
        },
        countdownView.element,
      );
      inputScreenLoader.prefetch();
    };

    runDeferredModule(countdownScreenLoader, mountCountdown, ctx.handleScreenLoadError);
  };

  const mountInputScreen = (ctx: PhaseMountContext): void => {
    const mountInput = (mod: typeof import("../screens/input"), isAsync: boolean): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const inputView = mod.createInputScreen(
        state.room,
        state.role,
        state.localPlayerId,
        {
          onSubmitGuess: (guess) => {
            if (!state.room) return false;
            const targetRound = state.room.round;
            if (state.role === "host" && state.localPlayerId) {
              recordHostSubmission(state.localPlayerId, targetRound, guess);
              return true;
            }
            if (state.role === "player" && state.clientTransport) {
              const wasAlreadySoundedThisRound = state.submittedSoundRound === targetRound;
              if (!wasAlreadySoundedThisRound) {
                state.pendingPlayerSubmitRound = targetRound;
              }
              return state.clientTransport.submitGuess(targetRound, guess).then((delivered) => {
                const playedDuringSync =
                  !wasAlreadySoundedThisRound && state.submittedSoundRound === targetRound;
                if (state.pendingPlayerSubmitRound === targetRound) {
                  state.pendingPlayerSubmitRound = null;
                }
                if (
                  delivered &&
                  !services.isDisposed() &&
                  state.room &&
                  state.room.round === targetRound &&
                  !playedDuringSync
                ) {
                  state.submittedSoundRound = targetRound;
                  playCue("submit");
                }
                return delivered;
              });
            }
            return false;
          },
          onFinishRoundEarly: () => {
            flushPendingBotGuesses();
            void finalizeRound({ flushPendingBots: true });
          },
          onTogglePause: () => {
            togglePauseRound();
          },
          onExtendTimer: () => {
            extendRoundTimer();
          },
          onRetryScoring: () => {
            retryFinalizeRound();
          },
          onSkipRound: () => {
            skipFailedRound();
          },
          onClaimSeat: () => claimOpenSeat(),
          onReturnFromAfk: () => {
            if (!state.room) return false;
            if (state.role === "host" && state.localPlayerId) {
              return returnPlayerFromAfk?.(state.localPlayerId) ?? false;
            }
            if (state.role === "player" && state.clientTransport) {
              const sent = state.clientTransport.returnFromAfk?.() ?? false;
              if (!sent) {
                showToast(t("input.awayReturnFailed"));
              }
              return sent;
            }
            return false;
          },
          onKickPlayer: (pid) => kickPlayerFromRoom(pid),
          onTransferHost: (pid) => handleManualHostTransfer(pid),
        },
        {
          soloMode: state.isSoloSession,
          dailyChallenge: state.activeDailyChallenge
            ? {
                dateKey: state.activeDailyChallenge.dateKey,
                puzzleNumber: state.activeDailyChallenge.puzzleNumber,
                isArchive:
                  state.activeDailyChallenge.dateKey !==
                  getDailyDateKey(undefined, resolveGameCountry(state.room.settings.country)),
              }
            : false,
          locale: services.getActiveUiLocale(),
          isOffline: () => services.connectivity.isOffline(),
          relayFailoverActive: isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "input",
          round: state.room.round,
          input: inputView,
        },
        inputView.element,
      );
      if (isAsync && state.room.phase === "input") {
        const totalMs = getInputTotalDurationMs(state.room);
        inputView.updateTimer(computeCurrentRemainingMs(), totalMs);
        if (!state.room.isPaused) {
          inputView.focusInput();
        }
      }
      resultsScreenLoader.prefetch();
      if (getCountryMeta(resolveGameCountry(state.room.settings.country)).hasInsightsData) {
        nameInsightsDataLoader.prefetch();
        nameInsightsCardLoader.prefetch();
      }
    };

    runDeferredModule(inputScreenLoader, mountInput, ctx.handleScreenLoadError);
  };

  const mountResultsScreen = (ctx: PhaseMountContext): void => {
    const shouldSkipReveal = home.isLocaleRerender() || ctx.isSeatClaimRemount;
    const mountResults = (mod: typeof import("../screens/results")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const resultsView = mod.createResultsScreen(
        state.room,
        state.role,
        state.localPlayerId,
        state.previousRanks,
        {
          onNextRound: advanceFromResults,
          onAutoBalanceAndContinue: deps.autoBalanceAndContinue,
          onEndMatchEarly: deps.endMatchEarly,
          onPlayCue: playCue,
          onKickPlayer: kickPlayerFromRoom,
          onTransferHost: handleManualHostTransfer,
          onSendReaction: state.isSoloSession ? undefined : sendLocalReaction,
          onRevealComplete: () => {
            if (state.room) setResultsRevealCompletedToken(state.room.roundToken);
            startResultsAutoAdvanceIfEligible();
          },
          onTogglePauseAutoAdvance: togglePauseResultsAutoAdvance,
          onExtendAutoAdvance: extendResultsAutoAdvance,
          onSmartPauseAutoAdvance: pauseResultsAutoAdvance,
          onClearAutoAdvanceKickPause: clearResultsAutoAdvanceKickPauseReason,
          onClaimSeat: claimOpenSeat,
          onNotify: showToast,
        },
        {
          soloMode: state.isSoloSession,
          dailyChallenge: Boolean(state.activeDailyChallenge),
          getAutoAdvancePauseReason: getResultsAutoAdvancePauseReason,
          locale: services.getActiveUiLocale(),
          skipReveal: shouldSkipReveal,
          shareUrl: sanitizeBaseUrl(services.publicBaseUrl) || CANONICAL_ORIGIN,
          relayFailoverActive: isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "results",
          round: state.room.round,
          results: resultsView,
        },
        resultsView.element,
      );
      if (state.room.phase === "results") {
        const totalMs = state.room.roundTotalDurationMs;
        const remainingMs = computeCurrentRemainingMs();
        if (totalMs > 0 || remainingMs > 0 || state.room.isPaused) {
          resultsView.patch(state.room);
          resultsView.updateAutoAdvanceTimer(remainingMs, totalMs);
        }
      }
      if (state.room.round >= state.room.settings.roundsCount) podiumScreenLoader.prefetch();
    };

    runDeferredModule(resultsScreenLoader, mountResults, ctx.handleScreenLoadError);
  };

  const mountPodiumScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const shouldSuppressCelebration = home.isLocaleRerender() || ctx.isSeatClaimRemount;
    const mountPodium = (mod: typeof import("../screens/podium")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const shareUrl = sanitizeBaseUrl(services.publicBaseUrl) || CANONICAL_ORIGIN;
      const podiumCountry = state.room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const soloCareerStats = state.isSoloSession
        ? (state.lastSoloPodiumRecord?.stats ?? loadSoloCareerStats(podiumCountry))
        : null;
      const resolvedDailyPodiumInfo: PodiumDailyChallengeInfo | null = state.lastDailyPodiumInfo
        ? state.lastDailyPodiumInfo.isArchive
          ? {
              ...state.lastDailyPodiumInfo,
              nextUnplayedDateKey: findNextUnplayedDailyDateKey(
                getDailyDateKey(undefined, podiumCountry),
                loadDailyChallengeState(undefined, podiumCountry).history,
                { excludeDateKey: state.lastDailyPodiumInfo.dateKey },
              ),
            }
          : state.lastDailyPodiumInfo
        : null;
      const podiumView = mod.createPodiumScreen(
        state.room,
        state.role,
        state.localPlayerId,
        shareUrl,
        {
          onPlayAgain: () => {
            if (state.activeDailyChallenge) {
              createHostSession({ soloMode: true });
            } else {
              restartSameRoom();
            }
          },
          onReturnHome: () => {
            services.sound.unlock();
            requestRoomExit();
          },
          onOpenDailyHub: state.activeDailyChallenge
            ? (initialTab) =>
                modals.openDailyHubModalForCountry(
                  state.room?.settings.country ?? DEFAULT_COUNTRY_CODE,
                  initialTab,
                )
            : undefined,
          onPlayTodayDaily: state.activeDailyChallenge
            ? () => startDailyChallengeSession(podiumCountry)
            : undefined,
          onPlayNextUnplayed: state.activeDailyChallenge
            ? (dateKey) => startDailyChallengeSession(podiumCountry, dateKey)
            : undefined,
          onNotify: showToast,
          onPlayCue: (cue) => playCue(cue),
          onKickPlayer: (pid) => kickPlayerFromRoom(pid),
          onTransferHost: (pid) => handleManualHostTransfer(pid),
          onToggleReady: (ready) =>
            ctx.toggleLocalPlayerReady("podium", ready, (nextRoom) => podiumView.patch(nextRoom)),
          onSendReaction: state.isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
          onInstallClick: () => {
            chrome.handleInstallAction();
          },
          onDismissInstallPrompt: () => {
            services.pwaInstall.dismissPodiumPrompt();
          },
          onOpenBackup: modals.openStatsBackupModal
            ? () => {
                modals.openStatsBackupModal?.();
              }
            : undefined,
          onClaimSeat: () => claimOpenSeat(),
        },
        {
          soloMode: state.isSoloSession,
          locale: services.getActiveUiLocale(),
          soloCareerStats: state.activeDailyChallenge ? null : soloCareerStats,
          isNewBestScore:
            state.isSoloSession && !state.activeDailyChallenge
              ? Boolean(state.lastSoloPodiumRecord?.isNewBestScore)
              : false,
          isNewRarestName:
            state.isSoloSession && !state.activeDailyChallenge
              ? Boolean(state.lastSoloPodiumRecord?.isNewRarestName)
              : false,
          soloMatchRarestName:
            state.isSoloSession && !state.activeDailyChallenge
              ? state.lastSoloMatchRarest
              : undefined,
          dailyChallenge: resolvedDailyPodiumInfo,
          soloChallenge:
            state.isSoloSession && !state.activeDailyChallenge && state.activeSoloChallenge
              ? {
                  seed: state.activeSoloChallenge.seed,
                  roundsCount: state.activeSoloChallenge.roundsCount,
                  constraintMode: state.activeSoloChallenge.constraintMode,
                  challenger: state.activeSoloChallenge.challenger ?? null,
                }
              : null,
          suppressCelebration: shouldSuppressCelebration,
          installMode: services.pwaInstall.getState().mode,
          showInstallPrompt: services.pwaInstall.getState().canShowPodiumPrompt,
          relayFailoverActive: isRelayFailoverActive(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "podium",
          round: state.room.round,
          podium: podiumView,
        },
        podiumView.element,
      );
    };

    runDeferredModule(podiumScreenLoader, mountPodium, ctx.handleScreenLoadError);
  };

  /* ------------------------------------------------------------------------ */
  /* Screen Sync Router                                                       */
  /* ------------------------------------------------------------------------ */

  const syncScreenView = (): void => {
    const shouldPauseAurora =
      state.screen !== "home" && state.room !== null && state.room.phase !== "lobby";
    dom.auroraLayer.dataset.auroraPaused = shouldPauseAurora ? "true" : "false";
    chrome.syncHeaderChrome();
    chrome.syncDocumentTitle();
    setRumScreenPhase(state.screen, state.room?.phase ?? null);
    services.swUpdate.setScreenPhase(state.screen, state.room?.phase ?? null);
    syncAmbientMusic();

    if (state.screen === "home" || !state.room) {
      screenMountGeneration += 1;
      unmountCurrentView();
      home.showHomeScreen();
      return;
    }

    if (!state.hasRoomHistoryGuard) {
      pushRoomHistoryGuard();
    }

    // Keep InputView mounted across `input` -> `finalizing` so DOM never flashes
    const effectivePhase: RoundPhase =
      state.room.phase === "finalizing" ? "input" : state.room.phase;
    const sessionMode = state.isSoloSession ? "solo" : "party";
    const viewKey = `room:${state.room.code}:${effectivePhase}:${state.room.round}:${state.role}:${sessionMode}`;

    if (state.mountedView?.key === viewKey) {
      screenMountGeneration += 1;
      patchActiveRoomView();
      return;
    }

    const isSeatClaimRemount =
      state.role === "player" &&
      state.mountedView?.key ===
        `room:${state.room.code}:${effectivePhase}:${state.room.round}:spectator:${sessionMode}`;

    const mountGen = ++screenMountGeneration;

    const toggleLocalPlayerReady = (
      expectedPhase: "lobby" | "podium",
      ready: boolean,
      patchView: (nextRoom: RoomState) => void,
    ): void => {
      if (state.room?.phase !== expectedPhase) return;
      if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
      const sent = state.clientTransport.setReady?.(ready);
      if (sent === false) {
        showToast(t("app.readySendFailed"));
        return;
      }
      const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
      if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
        selfPlayer.ready = ready;
        patchView(state.room);
      }
    };

    const finishRoomMount = (nextView: MountedRoomView, element: HTMLElement): void => {
      const hadPreviousView = state.mountedView !== null || home.hasMountedHomeView();
      unmountCurrentView();
      dom.screenMount.replaceChildren(element);
      syncSingleKeyShortcutsInTree(dom.screenMount, services.isSingleKeyShortcutsEnabled());
      state.mountedView = nextView;
      chrome.resetWindowScroll();
      chrome.focusMountedScreen(hadPreviousView);
      chrome.syncUpdateToastVisibility();
    };

    const isMountCurrent = (): boolean => {
      if (
        services.isDisposed() ||
        mountGen !== screenMountGeneration ||
        state.screen !== "room" ||
        !state.room
      ) {
        return false;
      }
      const currentEffective: RoundPhase =
        state.room.phase === "finalizing" ? "input" : state.room.phase;
      return currentEffective === effectivePhase;
    };

    const recoveryKey = `recovery:${viewKey}`;

    const handleScreenLoadError = (): void => {
      if (!isMountCurrent() || !state.room) return;
      if (notifyExistingScreenRecoveryError(recoveryKey)) {
        return;
      }
      const recoveryView = createScreenRecoveryCard({
        onRetry: () => {
          if (services.isDisposed() || state.screen !== "room" || !state.room) return;
          recoveryView.setBusy(true);
          syncScreenView();
        },
        onReturnHome: () => {
          services.sound.unlock();
          exitRoomToHome();
        },
        onReloadPage: () => {
          services.reloadPage();
        },
      });
      finishRoomMount(
        {
          key: recoveryKey,
          screen: "room",
          phase: effectivePhase,
          round: state.room.round,
          recovery: recoveryView,
        },
        recoveryView.element,
      );
      recoveryView.announceError();
      showToast(t("app.screenLoadErr"));
    };

    const ctx: PhaseMountContext = {
      viewKey,
      isSeatClaimRemount,
      isMountCurrent,
      finishRoomMount,
      handleScreenLoadError,
      toggleLocalPlayerReady,
    };

    switch (effectivePhase) {
      case "lobby":
        mountLobbyScreen(ctx);
        return;
      case "countdown":
        mountCountdownScreen(ctx);
        return;
      case "input":
        mountInputScreen(ctx);
        return;
      case "results":
        mountResultsScreen(ctx);
        return;
      case "podium":
        mountPodiumScreen(ctx);
        return;
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Room Header Chrome, Keyboard Shortcuts & Locale Rerender                 */
  /* ------------------------------------------------------------------------ */

  const syncRoomHeaderChrome = (): void => {
    const inRoom = state.screen === "room" && state.room !== null;
    const isLobbyPhase = inRoom && state.room !== null && state.room.phase === "lobby";
    const showHeaderRoomPill = inRoom && !state.isSoloSession && !isLobbyPhase;
    dom.headerRoomPill.hidden = !showHeaderRoomPill;
    const showHeaderLock = inRoom && state.role === "host" && !state.isSoloSession && !isLobbyPhase;
    dom.headerLockBtn.hidden = !showHeaderLock;
    chrome.syncShortcutsChrome();
    closeInviteModalIfInLobby(isLobbyPhase);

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
      const hideRoomCode = getHideRoomCode();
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
    syncBlockedPlayersChrome();
    syncHostStatusBanner();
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
      hasReconnectOverlay() ||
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
          togglePauseRound();
        }
        return;
      }
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (!state.room.isFinalizingRound && getRoundExtensionsUsed() < MAX_ROUND_EXTENSIONS) {
          ev.preventDefault();
          extendRoundTimer();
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
          getResultsRevealCompletedToken() === state.room.roundToken &&
          nextRoundBtn &&
          !nextRoundBtn.disabled
        ) {
          ev.preventDefault();
          advanceFromResults();
        }
        return;
      }

      if (!singleKeyEnabled) return;

      const isResultsAutoAdvanceActive =
        getResultsRevealCompletedToken() === state.room.roundToken &&
        canAutoAdvanceFromResults(state.room) &&
        (state.room.roundTotalDurationMs > 0 ||
          hasActivePhaseTimer() ||
          Boolean(state.room.isPaused));

      if (!ev.shiftKey && ev.code === "KeyP") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          togglePauseResultsAutoAdvance();
        }
        return;
      }

      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          extendResultsAutoAdvance();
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
      hostNickEl && (hostNickEl.value === "" || !relocalizeDefaultNickname(hostNickEl.value))
        ? hostNickEl.value
        : null;
    const guestNickEl = dom.root.querySelector<HTMLInputElement>("#inp-guest-nick");
    const draftGuestNick = guestNickEl ? guestNickEl.value : null;
    const specNickEl = dom.root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick");
    const draftSpecNick = specNickEl ? specNickEl.value : null;

    const nextDefaultHostNick = relocalizeDefaultNickname(state.hostNickname);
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
        const nextPlayerDefaultNick = relocalizeDefaultNickname(hostPlayer.nickname);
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
        relocalizeHostBots(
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
      if (roomPlayersChanged) syncStoredPlayerNicknames(state.room);
      if (roomPlayersChanged || roomTeamsChanged) broadcastHostRoom();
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

    rerenderReconnectOverlayForLocale();
  };

  return {
    bumpScreenMountGeneration,
    unmountCurrentView,
    showSessionLoadRecovery,
    applyActiveRoomViewPatch,
    patchActiveRoomView,
    patchInputRoomView,
    syncAmbientMusic,
    syncScreenView,
    syncRoomHeaderChrome,
    handleGlobalKeyDown,
    handlePwaInstallChange,
    handleLocaleChange,
  };
}
