/**
 * Session lifecycle & transport failover:
 * host creation/resume, solo/daily checkpoint restore, client join/sync,
 * seat claiming, host promotion & transfer, room exit, and browser lifecycle hooks.
 */

import {
  DAILY_ROUNDS_COUNT,
  getDailyDateKey,
  getDailyPuzzleNumber,
  isValidDailyDateKey,
  validateDailyDateKey,
} from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import {
  generateSoloSeed,
  isValidSoloChallengeConstraintMode,
  normalizeSoloSeed,
} from "@/engine/soloSeedFormat";
import { ensureRoomTeams } from "@/engine/teams";
import { getLocale, isDeferredEnglishCatalogLoaded, t } from "@/i18n";
import type { ClientReconnectState } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import { type HostPromotionPayload, prefetchPeerConstructor } from "@/network/protocol";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import { getDailyResultForDate, loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { loadHostSettings } from "@/network/storage/hostSettings";
import {
  loadPlayerAvatar,
  loadPlayerProfile,
  savePlayerAvatar,
  savePlayerProfile,
} from "@/network/storage/profile";
import {
  clearPlayerSession,
  loadPlayerSession,
  type SavedHostSession,
  savePlayerSession,
} from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  type DailyChallengeDeepLink,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type GameSettings,
  getOwnRecordValue,
  isUntimedRound,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionBurst,
  type ReactionEmoji,
  type RoomState,
  resolveGameCountry,
  resolveRoundDurationSec,
  type SoloChallengeDeepLink,
  sanitizeRoomCode,
} from "@/types";
import { announcePolite } from "../announcer";
import type { HostBannerAlertStatus } from "../components/hostStatusBanner";
import { openExitConfirmModal } from "../exitConfirmDialog";
import { hostStatusBannerLoader, reactionsLoader } from "../loaders/componentLoaders";
import {
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  matchRecorderLoader,
  roomEngineLoader,
  scoringLoader,
} from "../loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
} from "../loaders/screenLoaders";
import { openDailyOverwriteConfirmModal } from "../modals/dailyOverwriteConfirm";
import type { HomeJoinErrorField } from "../sessionTypes";
import { SEAT_CLAIM_TIMEOUT_MS } from "../shell/urlAndTitle";
import {
  isInvalidReconnectTokenReason,
  localizeJoinRejectCode,
  localizeKickReason,
  localizeWireError,
  resolveHomeErrorMessage,
} from "./errorMessages";
import {
  CLAIMABLE_SEAT_PHASES,
  type CreateHostSessionOptions,
  didCoreMatchRulesChange,
  generatePlayerId,
  getDefaultHostNickname,
  getDefaultSpectatorNickname,
  type HomeErrorDescriptor,
  hostPlayerIdFor,
  isReactionPhase,
  JOIN_TIMEOUT_MS,
  MAX_ROUND_EXTENSIONS,
  ROUND_EXTENSION_MS,
  type SessionChromeBridge,
  type SessionDomRefs,
  type SessionHomeBridge,
  type SessionModalBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface SessionLifecycleDeps {
  state: SessionState;
  dom: Pick<SessionDomRefs, "modalRoot">;
  services: Pick<
    SessionServices,
    "connectivity" | "sound" | "toastController" | "isDisposed" | "getActiveUiLocale"
  >;
  profile: SessionProfileBridge;
  home: SessionHomeBridge;
  chrome: Pick<SessionChromeBridge, "syncHeaderChrome">;
  modals: Pick<
    SessionModalBridge,
    | "closeActiveModal"
    | "setActiveModal"
    | "clearActiveModalState"
    | "bumpModalGeneration"
    | "openTodayDailySummaryModal"
  >;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  getSyncDb: (country?: GameCountry) => NameDatabase | null;
  ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
  getNamesDbLoadErrToast: () => string;
  getEffectiveRoomPeerStatus: () => PeerStatus;
  isHostAlertStatus: (status: PeerStatus) => status is HostBannerAlertStatus;
  syncHostStatusBanner: () => void;
  pushReactionBurst: (burst: ReactionBurst) => void;
  dispatchHostReactionBurst: (senderId: string, emoji: ReactionEmoji) => void;
  setReconnectOverlayVisible: (visible: boolean, state?: ClientReconnectState) => void;
  syncReconnectOverlay: (state: ClientReconnectState) => void;
  cancelPendingHostStorageSave: () => void;
  persistHostSessionNow: () => void;
  scheduleHostStorageSave: () => void;
  flushPendingHostStorageSave: () => void;
  clearHostSessionAndCancel: () => void;
  persistSoloDailyCheckpointNow: () => boolean;
  clearActiveSoloDailyCheckpoint: () => void;
  resetHostBatchPending: () => void;
  getHostBatchDepth: () => number;
  setHostBatchDepth: (depth: number) => void;
  consumeHostBatchFlags: () => {
    shouldPersistImmediately: boolean;
    shouldScheduleStorage: boolean;
    shouldPatchView: boolean;
  };
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  patchCurrentPlayerSession: (
    patch: Partial<
      Pick<
        NonNullable<ReturnType<typeof loadPlayerSession>>,
        "avatarEmoji" | "avatarColor" | "nickname"
      >
    >,
  ) => void;
  clearBotTimeouts: () => void;
  clearPendingBotGuesses: () => void;
  isAllActiveSubmitted: (targetRoom: RoomState) => boolean;
  scheduleBotSubmissions: (expectedToken: number, overrideDurationSec?: number) => void;
  stopPhaseTimer: () => void;
  setRoundExtensionsUsed: (count: number) => void;
  setResultsRevealCompletedToken: (token: number) => void;
  getInputTotalDurationMs: (target: RoomState) => number;
  computeSyncedRemainingMs: (incoming: RoomState, serverNow?: number) => number;
  startSyncedPhaseTimer: (
    phase: "countdown" | "input" | "results",
    remainingMs: number,
    totalMs: number,
    expectedToken: number,
  ) => void;
  freezePausedInputTimer: (incoming: RoomState, totalMs: number) => void;
  syncIncomingResultsTimer: (incoming: RoomState, serverNow?: number) => void;
  syncIncomingCountdownDrift: (incoming: RoomState, serverNow?: number) => void;
  syncIncomingInputDrift: (incoming: RoomState, serverNow?: number) => void;
  clearKickBlocklist: () => void;
  isPlayerBlockedFromRoom: (playerId: string, nickname: string, now?: number) => boolean;
  getHideRoomCode: () => boolean;
  clearModerationModalRefs: () => void;
  clearPodiumRecords: () => void;
  buildRankMap: (targetRoom: RoomState) => Map<string, number>;
  ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
  startRound: (targetRound?: number) => void;
  beginInputPhase: (expectedToken: number) => void;
  recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
  returnPlayerFromAfk?: (playerId: string) => boolean;
  finalizeRound: (options?: { flushPendingBots?: boolean; allowRetry?: boolean }) => Promise<void>;
  syncHostAfterPlayerDeparture: () => void;
  syncScreenView: () => void;
  applyActiveRoomViewPatch: () => void;
  patchActiveRoomView: () => void;
  showSessionLoadRecovery: (recoveryKey: string, onRetry: () => void) => void;
}

export function createSessionLifecycle(deps: SessionLifecycleDeps) {
  const {
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    getSyncDb,
    ensureHostDb,
    getNamesDbLoadErrToast,
    getEffectiveRoomPeerStatus,
    isHostAlertStatus,
    syncHostStatusBanner,
    pushReactionBurst,
    dispatchHostReactionBurst,
    setReconnectOverlayVisible,
    syncReconnectOverlay,
    cancelPendingHostStorageSave,
    persistHostSessionNow,
    scheduleHostStorageSave,
    flushPendingHostStorageSave,
    clearHostSessionAndCancel,
    persistSoloDailyCheckpointNow,
    clearActiveSoloDailyCheckpoint,
    resetHostBatchPending,
    getHostBatchDepth,
    setHostBatchDepth,
    consumeHostBatchFlags,
    broadcastHostRoom,
    patchCurrentPlayerSession,
    clearBotTimeouts,
    clearPendingBotGuesses,
    isAllActiveSubmitted,
    scheduleBotSubmissions,
    stopPhaseTimer,
    setRoundExtensionsUsed,
    setResultsRevealCompletedToken,
    getInputTotalDurationMs,
    computeSyncedRemainingMs,
    startSyncedPhaseTimer,
    freezePausedInputTimer,
    syncIncomingResultsTimer,
    syncIncomingCountdownDrift,
    syncIncomingInputDrift,
    clearKickBlocklist,
    isPlayerBlockedFromRoom,
    getHideRoomCode,
    clearModerationModalRefs,
    clearPodiumRecords,
    buildRankMap,
    ensureHostPlayer,
    startRound,
    beginInputPhase,
    recordHostSubmission,
    returnPlayerFromAfk,
    finalizeRound,
    syncHostAfterPlayerDeparture,
    syncScreenView,
    applyActiveRoomViewPatch,
    patchActiveRoomView,
    showSessionLoadRecovery,
  } = deps;
  const showToast = services.toastController.showToast;

  let joinTimeoutHandle: number | null = null;
  let seatClaimTimeoutHandle: number | null = null;
  let transportGeneration = 0;
  let hostSessionGeneration = 0;

  const clearJoinTimeout = (): void => {
    if (joinTimeoutHandle !== null) {
      window.clearTimeout(joinTimeoutHandle);
      joinTimeoutHandle = null;
    }
  };

  const clearSeatClaimTimeout = (): void => {
    if (seatClaimTimeoutHandle !== null) {
      window.clearTimeout(seatClaimTimeoutHandle);
      seatClaimTimeoutHandle = null;
    }
  };

  const resetActiveClaimPending = (): void => {
    state.mountedView?.lobby?.resetClaimPending?.();
    state.mountedView?.input?.resetClaimPending?.();
    state.mountedView?.results?.resetClaimPending?.();
    state.mountedView?.podium?.resetClaimPending?.();
  };

  const pushRoomHistoryGuard = (): void => {
    try {
      const currentState =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState(
        { ...currentState, __namesisRoomGuard: true },
        "",
        window.location.href,
      );
      state.hasRoomHistoryGuard = true;
    } catch {
      // benign-catch: ignore history API restrictions
    }
  };

  const resetHostSessionTransientState = (): void => {
    clearPodiumRecords();
    state.hostDisconnected = false;
    state.hostHadConnectionDrop = false;
    state.pendingPlayerSubmitRound = null;
    state.submittedSoundRound = -1;
  };

  const setHomeJoinError = (error: HomeErrorDescriptor, field: HomeJoinErrorField): string => {
    home.setHomeJoinState({
      isJoining: false,
      error,
      errorField: field,
      canSpectate: false,
      spectatorCount: 0,
    });
    const errorMessage = resolveHomeErrorMessage(error);
    home.updateHomeJoinStatus(false, errorMessage, field);
    return errorMessage;
  };

  const blockOfflinePartyAction = (): boolean => {
    if (!services.connectivity.isOffline()) return false;
    services.sound.unlock();
    home.setHomeOffline(true);
    showToast(t("offP"));
    return true;
  };

  const isRelayFailoverActive = (): boolean =>
    Boolean(state.role === "host" && !state.isSoloSession && state.hostTransport?.isRelayActive);

  const hasConnectedHumanGuests = (): boolean => {
    if (!state.room) return false;
    return Object.values(state.room.players).some((p) => !p.isHost && !p.isBot && p.connected);
  };

  const teardownTransports = (): void => {
    transportGeneration += 1;
    hostSessionGeneration += 1;
    state.roundStartGuardGeneration += 1;
    clearBotTimeouts();
    clearPendingBotGuesses();
    state.guestUiLocales.clear();
    stopPhaseTimer();
    clearJoinTimeout();
    clearSeatClaimTimeout();
    cancelPendingHostStorageSave();
    resetHostBatchPending();
    setReconnectOverlayVisible(false);

    if (state.hostTransport) {
      state.hostTransport.dispose();
      state.hostTransport = null;
    }
    if (state.clientTransport) {
      state.clientTransport.dispose();
      state.clientTransport = null;
    }
  };

  const leaveToHome = (): void => {
    modals.bumpModalGeneration();
    modals.closeActiveModal();
    clearModerationModalRefs();
    clearKickBlocklist();
    if ((state.role === "player" || state.role === "spectator") && state.clientTransport) {
      state.clientTransport.leave();
    }
    teardownTransports();
    state.room = null;
    setRoundExtensionsUsed(0);
    setResultsRevealCompletedToken(-1);
    state.screen = "home";
    state.hasRoomHistoryGuard = false;
    state.isSoloSession = false;
    state.activeDailyChallenge = null;
    state.activeSoloChallenge = null;
    state.hasPersistedSoloDailyCheckpoint = false;
    state.restoredCheckpointOutcomes = [];
    clearPodiumRecords();
    state.peerStatus = "idle";
    state.hostHadConnectionDrop = false;
    home.setHomeJoinState({
      isJoining: false,
      error: null,
      errorField: null,
      canSpectate: false,
      spectatorCount: 0,
    });
    state.localPlayerId = null;
    state.previousRanks = new Map();
    syncScreenView();
  };

  const exitRoomToHome = (): void => {
    if (state.role === "player" || state.role === "spectator") {
      clearPlayerSession();
    }
    if (state.role === "host" && state.isSoloSession) {
      clearActiveSoloDailyCheckpoint();
    } else if (state.role === "host" && !state.isSoloSession) {
      if (isRelayFailoverActive() && hasConnectedHumanGuests()) {
        const leavePromise = state.hostTransport?.leaveRoom?.({ handoff: true });
        if (leavePromise) {
          void leavePromise
            .then((ok) => {
              if (!ok) {
                reportDiagnostic("ui.host_failover", new Error("Host handoff leave failed"), {
                  level: "warn",
                  failureStage: "host_leave",
                  transportMode: "relay",
                  action: "host_leave",
                  recoverable: true,
                });
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.host_failover", err, {
                level: "warn",
                failureStage: "host_leave",
                transportMode: "relay",
                action: "host_leave",
                errorKind: classifyErrorKind(err),
                recoverable: true,
              });
            });
        }
      }
      clearHostSessionAndCancel();
    }
    profile.updateUrlRoomParam(null);
    home.clearDeepLinkState();
    leaveToHome();
  };

  const requestRoomExit = (): void => {
    if (
      !state.room ||
      (state.isSoloSession && (state.room.phase === "lobby" || state.room.phase === "podium"))
    ) {
      exitRoomToHome();
      return;
    }
    if (
      services.isDisposed() ||
      state.screen !== "room" ||
      dom.modalRoot.querySelector("#modal-exit-confirm")
    ) {
      return;
    }
    const willTransferHost = isRelayFailoverActive() && hasConnectedHumanGuests();
    modals.bumpModalGeneration();
    modals.closeActiveModal();
    const modal = openExitConfirmModal(dom.modalRoot, {
      isHost: state.role === "host",
      soloMode: state.isSoloSession,
      willTransferHost,
      onConfirm: () => {
        modals.setActiveModal(null, null);
        exitRoomToHome();
      },
      onCancel: modals.clearActiveModalState,
    });
    modals.setActiveModal(modal, () => requestRoomExit());
  };

  const handleHostSuperseded = (): void => {
    if (services.isDisposed() || state.role !== "host" || state.isSoloSession) return;
    clearHostSessionAndCancel();
    leaveToHome();
    showToast(t("app.hostSupersededToast"));
  };

  const createAppHostTransportContext =
    (): import("../hostTransportBridge").AppHostTransportContext => ({
      isDisposed: () => services.isDisposed(),
      getRoom: () => state.room,
      getRole: () => state.role,
      isSoloSession: () => state.isSoloSession,
      getHostBatchDepth,
      setHostBatchDepth,
      consumeHostBatchFlags,
      persistHostSessionNow,
      scheduleHostStorageSave,
      applyActiveRoomViewPatch,
      getPeerStatus: () => state.peerStatus,
      setPeerStatus: (status) => {
        state.peerStatus = status;
      },
      getHostHadConnectionDrop: () => state.hostHadConnectionDrop,
      setHostHadConnectionDrop: (dropped) => {
        state.hostHadConnectionDrop = dropped;
      },
      isHostAlertStatus,
      showToast,
      syncHeaderChrome: chrome.syncHeaderChrome,
      syncHostStatusBanner,
      patchLobbyView: (activeRoom) => {
        state.mountedView?.lobby?.patch(
          activeRoom,
          getEffectiveRoomPeerStatus(),
          undefined,
          isRelayFailoverActive(),
        );
      },
      hostPlayerIdFor,
      setLocalPlayerId: (id) => {
        state.localPlayerId = id;
      },
      broadcastHostRoom,
      patchActiveRoomView,
      localizeJoinRejectCode,
      isPlayerBlockedFromRoom,
      getDefaultSpectatorNickname,
      getActiveUiLocale: services.getActiveUiLocale,
      getGuestLocale: (playerId) => state.guestUiLocales.get(playerId),
      setGuestLocale: (playerId, locale) => {
        state.guestUiLocales.set(playerId, locale);
      },
      deleteGuestLocale: (playerId) => {
        state.guestUiLocales.delete(playerId);
      },
      playCue,
      recordHostSubmission,
      returnPlayerFromAfk,
      dispatchHostReactionBurst,
      syncHostAfterPlayerDeparture,
      onHostSuperseded: () => {
        handleHostSuperseded();
      },
    });

  const startDeferredHostTransport = (startTransport: (transport: HostTransport) => void): void => {
    const transportGen = ++transportGeneration;
    const finishStart = (
      transportMod: typeof import("@/network/hostTransport"),
      bridgeMod: typeof import("../hostTransportBridge"),
      isAsync: boolean,
    ): void => {
      if (
        services.isDisposed() ||
        transportGen !== transportGeneration ||
        state.screen !== "room" ||
        state.role !== "host" ||
        !state.room ||
        state.isSoloSession
      ) {
        return;
      }
      const transport = bridgeMod.createAppHostTransportWithBridge(
        transportMod.createHostTransport,
        createAppHostTransportContext(),
      );
      state.hostTransport = transport;
      startTransport(transport);
      if (isAsync) {
        broadcastHostRoom({ immediateStorage: true });
      }
    };

    const handleLoadError = (err: unknown): void => {
      reportDiagnostic("ui.transport_import", err, {
        level: "error",
        failureStage: "host_transport_import",
        transportMode: "host",
        errorKind: classifyErrorKind(err),
      });
      if (
        services.isDisposed() ||
        transportGen !== transportGeneration ||
        state.screen !== "room" ||
        state.role !== "host"
      ) {
        return;
      }
      state.peerStatus = "offline";
      syncHostStatusBanner();
      if (state.room) {
        state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
      }
      showToast(t("app.transportLoadErr"));
    };

    const cachedTransport = hostTransportLoader.get();
    const cachedBridge = hostTransportBridgeLoader.get();
    if (cachedTransport && cachedBridge) {
      finishStart(cachedTransport, cachedBridge, false);
      return;
    }

    prefetchPeerConstructor();
    void Promise.all([hostTransportLoader.load(), hostTransportBridgeLoader.load()])
      .then(([transportMod, bridgeMod]) => {
        finishStart(transportMod, bridgeMod, true);
      })
      .catch(handleLoadError);
  };

  const handleHostPromotion = (promotion: HostPromotionPayload): void => {
    if (
      services.isDisposed() ||
      state.screen !== "room" ||
      (state.role !== "player" && state.role !== "spectator")
    ) {
      return;
    }
    const bridgeMod = hostTransportBridgeLoader.get();
    if (!bridgeMod) return;
    const hydrated = bridgeMod.hydratePromotedRoomState(promotion, state.room);
    if (!hydrated) return;

    clearJoinTimeout();
    clearSeatClaimTimeout();
    setReconnectOverlayVisible(false);

    if (state.clientTransport) {
      state.clientTransport.dispose();
      state.clientTransport = null;
    }
    clearPlayerSession();
    clearKickBlocklist();

    const promotedRoom = hydrated.room;
    state.role = "host";
    state.room = promotedRoom;
    state.localPlayerId = promotion.promotedPlayerId;
    state.hostNickname = hydrated.promotedNickname;
    state.isSoloSession = false;
    state.activeDailyChallenge = null;
    state.activeSoloChallenge = null;
    resetHostSessionTransientState();
    state.peerStatus = "connecting";
    state.previousRanks = buildRankMap(promotedRoom);

    void ensureHostDb(promotedRoom.settings.country).catch((err) => {
      reportDiagnostic("ui.db_preload", err, {
        failureStage: "host_promotion",
        country: promotedRoom.settings.country,
        action: "host_promotion",
        errorKind: classifyErrorKind(err),
      });
    });

    roomEngineLoader.prefetch();
    constraintsLoader.prefetch();
    scoringLoader.prefetch();
    hostStatusBannerLoader.prefetch();
    reactionsLoader.prefetch();

    startDeferredHostTransport((transport) => {
      transport.start(promotedRoom.code, promotion.hostToken, hydrated.relayPlayerSenders);
    });

    if (promotedRoom.phase === "finalizing") {
      promotedRoom.isFinalizingRound = false;
      promotedRoom.scoringError = null;
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = 0;
      setRoundExtensionsUsed(0);
      state.pendingFlushBotsOnRetry = false;
      chrome.syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      void finalizeRound({ allowRetry: true });
      return;
    }

    if (promotedRoom.phase === "countdown") {
      const totalMs = Math.max(1, promotedRoom.settings.countdownSec) * 1000;
      const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(promotedRoom));
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      setRoundExtensionsUsed(0);
      broadcastHostRoom({ immediateStorage: true });
      chrome.syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0) {
        beginInputPhase(promotedRoom.roundToken);
      } else {
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, promotedRoom.roundToken);
      }
      return;
    }

    if (promotedRoom.phase === "input") {
      const baseDurationMs = promotedRoom.settings.roundDurationSec * 1000;
      const totalMs =
        promotedRoom.roundTotalDurationMs > 0 ? promotedRoom.roundTotalDurationMs : baseDurationMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      setRoundExtensionsUsed(
        Math.max(
          0,
          Math.min(
            MAX_ROUND_EXTENSIONS,
            Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
          ),
        ),
      );
      if (promotedRoom.isPaused) {
        const remainingMs = Math.max(0, Math.min(totalMs, promotedRoom.roundRemainingMs));
        promotedRoom.roundRemainingMs = remainingMs;
        promotedRoom.roundEndsAt = null;
        broadcastHostRoom({ immediateStorage: true });
        chrome.syncHeaderChrome();
        syncScreenView();
        state.mountedView?.input?.updateTimer(remainingMs, totalMs);
        showToast(t("app.hostPromotedSelf"));
        const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
        scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
        return;
      }
      const remainingMs = Math.max(0, Math.min(totalMs, computeSyncedRemainingMs(promotedRoom)));
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      broadcastHostRoom({ immediateStorage: true });
      chrome.syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0 || isAllActiveSubmitted(promotedRoom)) {
        void finalizeRound({ allowRetry: true });
      } else {
        startSyncedPhaseTimer("input", remainingMs, totalMs, promotedRoom.roundToken);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
      }
      return;
    }

    broadcastHostRoom({ immediateStorage: true });
    chrome.syncHeaderChrome();
    syncScreenView();
    showToast(t("app.hostPromotedSelf"));
  };

  const applyIncomingRoomSync = (incoming: RoomState, serverNow?: number): void => {
    if (state.room && state.room.code === incoming.code) {
      // Reject out-of-order stale versions for the same room
      if (incoming.version < state.room.version) {
        return;
      }
      // Drop duplicate equal-version snapshots once mounted on the same phase, round & role
      if (
        incoming.version === state.room.version &&
        incoming.updatedAt === state.room.updatedAt &&
        state.room.phase === incoming.phase &&
        state.room.round === incoming.round &&
        state.mountedView?.screen === "room" &&
        state.mountedView.key.includes(`:${state.role}:`)
      ) {
        return;
      }
    }

    const prevRoom = state.room;
    const prevPhase = prevRoom?.phase ?? null;
    const prevRound = prevRoom?.round ?? 0;

    if (prevRoom && prevRoom.code === incoming.code && state.role !== "host") {
      const prevHostPlayer = Object.values(prevRoom.players).find((p) => p.isHost);
      const nextHostPlayer = Object.values(incoming.players).find((p) => p.isHost);
      if (
        prevHostPlayer &&
        nextHostPlayer &&
        prevHostPlayer.id !== nextHostPlayer.id &&
        nextHostPlayer.id !== state.localPlayerId
      ) {
        showToast(t("app.hostChangedToast", { nickname: nextHostPlayer.nickname }));
      }
    }

    const shouldNotifyGuestRulesReset =
      state.role === "player" &&
      Boolean(state.localPlayerId) &&
      prevRoom !== null &&
      prevRoom.code === incoming.code &&
      prevRoom.phase === "lobby" &&
      incoming.phase === "lobby" &&
      getOwnRecordValue(prevRoom.players, state.localPlayerId ?? "")?.ready === true &&
      getOwnRecordValue(incoming.players, state.localPlayerId ?? "")?.ready !== true &&
      didCoreMatchRulesChange(prevRoom.settings, incoming.settings);

    scoringLoader.prefetch();
    reactionsLoader.prefetch();
    if (state.room && prevPhase !== "results" && incoming.phase === "results") {
      state.previousRanks = incoming.round <= 1 ? new Map() : buildRankMap(state.room);
    }

    state.room = incoming;
    state.screen = "room";

    if (state.role === "player" && state.localPlayerId) {
      const prevSelfNick = prevRoom
        ? getOwnRecordValue(prevRoom.players, state.localPlayerId)?.nickname
        : undefined;
      const syncedSelf = getOwnRecordValue(incoming.players, state.localPlayerId);
      if (syncedSelf && prevSelfNick && syncedSelf.nickname !== prevSelfNick) {
        patchCurrentPlayerSession({ nickname: syncedSelf.nickname });
      }
    }

    let promotedInSync = false;
    if (state.role === "spectator" && state.localPlayerId) {
      const promotedSelf = getOwnRecordValue(incoming.players, state.localPlayerId);
      const stillSpectator = Boolean(getOwnRecordValue(incoming.spectators, state.localPlayerId));
      if (promotedSelf && !stillSpectator) {
        clearSeatClaimTimeout();
        state.role = "player";
        promotedInSync = true;
        const currentSession = loadPlayerSession();
        const preferredAvatar = profile.getPreferredAvatar();
        savePlayerSession({
          playerId: state.localPlayerId,
          roomCode: incoming.code,
          nickname: promotedSelf.nickname,
          role: "player",
          avatarEmoji:
            promotedSelf.avatarEmoji ?? currentSession?.avatarEmoji ?? preferredAvatar.emoji,
          avatarColor:
            promotedSelf.avatarColor ?? currentSession?.avatarColor ?? preferredAvatar.color,
          reconnectToken:
            currentSession &&
            sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
            currentSession.playerId === state.localPlayerId
              ? currentSession.reconnectToken
              : undefined,
          savedAt: Date.now(),
        });
        chrome.syncHeaderChrome();
        showToast(
          incoming.phase === "input" || promotedSelf.joinedMidRound
            ? t("app.seatClaimedNextRound")
            : t("app.seatClaimed"),
        );
      }
    }

    if (state.role === "player" && state.localPlayerId && !promotedInSync) {
      if (shouldNotifyGuestRulesReset) {
        showToast(t("app.rulesChangedReadyResetGuest"));
      }
      const syncedSelf = getOwnRecordValue(incoming.players, state.localPlayerId);
      if (syncedSelf?.nickname) {
        const currentSession = loadPlayerSession();
        if (
          currentSession &&
          sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
          currentSession.playerId === state.localPlayerId &&
          (currentSession.nickname !== syncedSelf.nickname || currentSession.role !== "player")
        ) {
          savePlayerSession({
            ...currentSession,
            nickname: syncedSelf.nickname,
            role: "player",
            savedAt: Date.now(),
          });
        }
      }
    }

    if (
      state.role === "player" &&
      state.localPlayerId &&
      state.pendingPlayerSubmitRound === incoming.round &&
      (incoming.submittedPlayerIds.includes(state.localPlayerId) ||
        Boolean(getOwnRecordValue(incoming.submissions[incoming.round], state.localPlayerId)))
    ) {
      state.pendingPlayerSubmitRound = null;
      if (state.submittedSoundRound !== incoming.round) {
        state.submittedSoundRound = incoming.round;
        playCue("submit");
      }
    }

    if (
      state.role === "spectator" &&
      (!CLAIMABLE_SEAT_PHASES.has(incoming.phase) ||
        Boolean(incoming.isLocked) ||
        Object.keys(incoming.players).length >= MAX_PLAYERS_PER_ROOM)
    ) {
      clearSeatClaimTimeout();
      resetActiveClaimPending();
    }

    const phaseChanged = prevPhase !== incoming.phase || prevRound !== incoming.round;
    const roleViewMismatch = Boolean(
      state.mountedView?.screen === "room" && !state.mountedView.key.includes(`:${state.role}:`),
    );

    if (
      phaseChanged ||
      promotedInSync ||
      roleViewMismatch ||
      !state.mountedView ||
      state.mountedView.screen !== "room"
    ) {
      syncScreenView();

      if (
        state.role === "spectator" &&
        prevPhase === "podium" &&
        incoming.phase === "lobby" &&
        !incoming.isLocked &&
        Object.keys(incoming.players).length < MAX_PLAYERS_PER_ROOM
      ) {
        showToast(t("app.newGameSeatsAvailable"));
      }

      if (incoming.phase === "countdown") {
        const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, incoming.roundToken);
      } else if (incoming.phase === "input") {
        const totalMs = getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          freezePausedInputTimer(incoming, totalMs);
        } else {
          playCue("round_start");
          const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
          startSyncedPhaseTimer("input", remainingMs, totalMs, incoming.roundToken);
          state.mountedView?.input?.focusInput();
        }
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      } else {
        stopPhaseTimer();
      }
    } else {
      // Same screen & phase -> patch ONLY dynamic sub-regions (ZERO input focus loss!)
      patchActiveRoomView();
      if (incoming.phase === "countdown") {
        syncIncomingCountdownDrift(incoming, serverNow);
      } else if (incoming.phase === "input") {
        syncIncomingInputDrift(incoming, serverNow);
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      }
    }
  };

  const joinExistingRoom = (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options: { allowFreshFallback?: boolean; asSpectator?: boolean } = {},
  ): void => {
    if (services.connectivity.isOffline()) {
      services.sound.unlock();
      home.setHomeOffline(true);
      showToast(setHomeJoinError({ kind: "i18n", key: "offJ" }, null));
      return;
    }
    const allowFreshFallback = options.allowFreshFallback ?? true;
    const asSpectator = Boolean(options.asSpectator);
    services.sound.unlock();
    const code = sanitizeRoomCode(rawCode);
    const trimmedNickname = rawNickname.trim();
    const nickname =
      asSpectator && trimmedNickname.length < 2 ? getDefaultSpectatorNickname() : trimmedNickname;
    const validChosenAvatar: PlayerAvatar | null =
      chosenAvatar &&
      isValidAvatarEmoji(chosenAvatar.emoji) &&
      isValidAvatarColor(chosenAvatar.color)
        ? { emoji: chosenAvatar.emoji, color: chosenAvatar.color }
        : null;
    const hasExplicitAvatar = validChosenAvatar !== null;
    const activeAvatar: PlayerAvatar = validChosenAvatar ?? { ...profile.getPreferredAvatar() };
    if (hasExplicitAvatar) {
      profile.setPreferredAvatar({ ...activeAvatar });
      savePlayerAvatar(profile.getPreferredAvatar());
    }

    if (!isValidRoomCode(code)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidRoomCode" }, "room");
      return;
    }
    if (!asSpectator && (nickname.length < 2 || nickname.length > 18)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidNickname" }, "nick");
      return;
    }

    const persistableJoinNick =
      !asSpectator || trimmedNickname.length >= 2 ? trimmedNickname.slice(0, 18) : "";
    if (persistableJoinNick) {
      profile.setPreferredNickname(persistableJoinNick);
      savePlayerProfile({ nickname: persistableJoinNick });
    }

    teardownTransports();
    home.setHomeJoinState({
      isJoining: true,
      error: null,
      errorField: null,
      canSpectate: false,
      spectatorCount: 0,
    });
    home.updateHomeJoinStatus(true, "", null);

    const latestSession = loadPlayerSession();
    const savedSessionRoleMatches = asSpectator
      ? latestSession?.role === "spectator"
      : latestSession?.role !== "spectator";
    const isRejoin = Boolean(
      latestSession &&
        savedSessionRoleMatches &&
        sanitizeRoomCode(latestSession.roomCode) === code &&
        isValidReconnectToken(latestSession.reconnectToken),
    );
    const playerId = isRejoin && latestSession ? latestSession.playerId : generatePlayerId();
    const savedReconnectToken =
      isRejoin && latestSession ? latestSession.reconnectToken : undefined;
    state.localPlayerId = playerId;
    state.role = asSpectator ? "spectator" : "player";
    state.peerStatus = "connecting";

    clearJoinTimeout();
    joinTimeoutHandle = window.setTimeout(() => {
      if (home.getIsJoining() && state.screen === "home") {
        home.setHomeJoinState({ isJoining: false });
        teardownTransports();
        const nextError: HomeErrorDescriptor = { kind: "i18n", key: "app.joinFailedHelp" };
        home.setHomeJoinState({ error: nextError, errorField: "form" });
        home.updateHomeJoinStatus(false, resolveHomeErrorMessage(nextError), "form");
      }
    }, JOIN_TIMEOUT_MS);

    const transportGen = ++transportGeneration;
    profile.prefetchDeferredEnglishIfNeeded();
    lobbyScreenLoader.prefetch();
    roomEngineLoader.prefetch();
    prefetchPeerConstructor();

    const shouldSendAvatar =
      hasExplicitAvatar ||
      Boolean(loadPlayerAvatar()) ||
      Boolean(
        latestSession &&
          isValidAvatarEmoji(latestSession.avatarEmoji) &&
          isValidAvatarColor(latestSession.avatarColor),
      );

    const startClientWithModules = (
      mod: typeof import("@/network/clientTransport"),
      bridgeMod: typeof import("../hostTransportBridge"),
    ): void => {
      if (services.isDisposed() || transportGen !== transportGeneration || !home.getIsJoining()) {
        return;
      }
      state.clientTransport = bridgeMod.createAppClientTransportWithBridge(
        mod.createClientTransport,
        {
          code,
          nickname,
          isRejoin,
          allowFreshFallback,
          asSpectator,
          hasExplicitAvatar,
          activeAvatar,
          savedReconnectToken,
          isDisposed: () => services.isDisposed(),
          getScreen: () => state.screen,
          setScreen: (next) => {
            state.screen = next;
          },
          getRoom: () => state.room,
          getRole: () => state.role,
          setRole: (next) => {
            state.role = next;
          },
          getPreferredAvatar: () => profile.getPreferredAvatar(),
          getClientTransport: () => state.clientTransport,
          setPeerStatus: (status) => {
            state.peerStatus = status;
          },
          setIsJoining: (joining) => {
            home.setHomeJoinState({ isJoining: joining });
          },
          setLocalPlayerId: (id) => {
            state.localPlayerId = id;
          },
          setReconnectOverlayVisible,
          syncReconnectOverlay,
          clearJoinTimeout,
          clearSeatClaimTimeout,
          patchLobbyView: (activeRoom) => {
            state.mountedView?.lobby?.patch(activeRoom, getEffectiveRoomPeerStatus());
          },
          resetLobbyClaimPending: () => {
            resetActiveClaimPending();
          },
          clearHomeResumeSession: () => {
            home.clearHomeResumeSession();
          },
          clearHomeDeepLink: () => {
            home.clearHomeDeepLink({ preserveRoomCode: true });
          },
          isInvalidReconnectTokenReason,
          teardownTransports,
          retryFreshJoin: () => {
            joinExistingRoom(code, nickname, hasExplicitAvatar ? activeAvatar : undefined, {
              allowFreshFallback: false,
              asSpectator,
            });
          },
          updateUrlRoomParam: profile.updateUrlRoomParam,
          shouldHideRoomCode: () => getHideRoomCode(),
          clearDeepLinkState: () => {
            home.clearDeepLinkState();
          },
          setJoinRejectError: (ack) => {
            const nextError: HomeErrorDescriptor = {
              kind: "joinReject",
              ack: {
                reasonCode: ack.reasonCode,
                reason: ack.reason,
                canSpectate: ack.canSpectate,
              },
            };
            const canSpectate = Boolean(ack.canSpectate);
            const spectatorCount =
              typeof ack.spectatorCount === "number" && ack.spectatorCount > 0
                ? ack.spectatorCount
                : 0;
            home.setHomeJoinState({
              error: nextError,
              errorField: "form",
              canSpectate,
              spectatorCount,
            });
            home.updateHomeJoinStatus(false, resolveHomeErrorMessage(nextError), "form", {
              canSpectate,
              spectatorCount,
            });
          },
          setWireErrorOnHome: (errCode, message) => {
            setHomeJoinError({ kind: "wireError", code: errCode, message }, "form");
          },
          syncHeaderChrome: chrome.syncHeaderChrome,
          showToast,
          applyIncomingRoomSync,
          syncScreenView,
          leaveToHome,
          localizeKickReason,
          isReactionPhase,
          pushReactionBurst,
          localizeWireError,
          getActiveUiLocale: services.getActiveUiLocale,
          onHostPromotion: (promotion) => {
            handleHostPromotion(promotion);
          },
        },
      );

      if (asSpectator) {
        state.clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          shouldSendAvatar ? activeAvatar : undefined,
          true,
        );
      } else if (shouldSendAvatar) {
        state.clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          activeAvatar,
        );
      } else {
        state.clientTransport.connect(code, playerId, nickname, isRejoin, savedReconnectToken);
      }
    };

    const loadedClientTransport = clientTransportLoader.get();
    const loadedBridge = hostTransportBridgeLoader.get();
    if (
      loadedClientTransport &&
      loadedBridge &&
      (getLocale() !== "en" || isDeferredEnglishCatalogLoaded())
    ) {
      startClientWithModules(loadedClientTransport, loadedBridge);
    } else {
      void Promise.all([clientTransportLoader.load(), hostTransportBridgeLoader.load()])
        .then(([mod, bridgeMod]) => {
          startClientWithModules(mod, bridgeMod);
        })
        .catch((err) => {
          reportDiagnostic("ui.transport_import", err, {
            level: "error",
            failureStage: "client_transport_import",
            transportMode: "client",
            errorKind: classifyErrorKind(err),
          });
          if (services.isDisposed() || transportGen !== transportGeneration) return;
          clearJoinTimeout();
          home.setHomeJoinState({ isJoining: false });
          showToast(setHomeJoinError({ kind: "i18n", key: "app.clientLoadErr" }, "form"));
        });
    }
  };

  const handleManualHostTransfer = (targetPlayerId: string): void => {
    if (
      services.isDisposed() ||
      state.role !== "host" ||
      state.isSoloSession ||
      !state.room ||
      !state.hostTransport?.transferHost
    ) {
      return;
    }
    const target = getOwnRecordValue(state.room.players, targetPlayerId);
    if (!target || target.isHost || target.isBot || !target.connected) {
      return;
    }
    const roomCode = state.room.code;
    const wasPlaying = Boolean(state.room.settings.hostPlays);
    const rejoinNick = (
      state.hostNickname ||
      profile.getPreferredNickname() ||
      getDefaultHostNickname()
    )
      .trim()
      .slice(0, 18);
    const rejoinAvatar: PlayerAvatar = { ...profile.getPreferredAvatar() };

    void state.hostTransport.transferHost(targetPlayerId).then((ok) => {
      if (services.isDisposed()) return;
      if (!ok) {
        showToast(t("app.hostTransferFailed"));
        return;
      }
      clearHostSessionAndCancel();
      showToast(t("app.hostTransferStarted", { nickname: target.nickname }));
      teardownTransports();
      state.room = null;
      joinExistingRoom(roomCode, rejoinNick, rejoinAvatar, {
        asSpectator: !wasPlaying,
      });
    });
  };

  const claimOpenSeat = (nextNickname?: string, nextAvatar?: PlayerAvatar): boolean => {
    if (!state.room || !CLAIMABLE_SEAT_PHASES.has(state.room.phase)) return false;
    if (state.role !== "spectator" || !state.localPlayerId || !state.clientTransport?.claimSeat) {
      return false;
    }
    if (state.room.isLocked || Object.keys(state.room.players).length >= MAX_PLAYERS_PER_ROOM) {
      return false;
    }
    const friendlyMode = state.room.settings.friendlyNicknames === true;
    const hasExplicitNickname = nextNickname !== undefined;
    const candidateNickname = hasExplicitNickname
      ? nextNickname
      : (getOwnRecordValue(state.room.spectators, state.localPlayerId)?.nickname ??
        profile.getPreferredNickname());
    const trimmed = friendlyMode ? "" : candidateNickname.trim().slice(0, 18);
    if (!friendlyMode && hasExplicitNickname && trimmed.length < 2) {
      return false;
    }
    const chosenAvatar: PlayerAvatar =
      nextAvatar && isValidAvatarEmoji(nextAvatar.emoji) && isValidAvatarColor(nextAvatar.color)
        ? { ...nextAvatar }
        : { ...profile.getPreferredAvatar() };
    if (!friendlyMode && hasExplicitNickname) {
      profile.setPreferredNickname(trimmed);
      savePlayerProfile({ nickname: trimmed });
    }
    profile.setPreferredAvatar({ ...chosenAvatar });
    savePlayerAvatar(profile.getPreferredAvatar());
    clearSeatClaimTimeout();
    const sent = state.clientTransport.claimSeat(
      friendlyMode || trimmed.length < 2 ? undefined : trimmed,
      chosenAvatar,
    );
    if (!sent) {
      showToast(t("app.seatClaimRetry"));
      return false;
    }
    seatClaimTimeoutHandle = window.setTimeout(() => {
      seatClaimTimeoutHandle = null;
      if (
        services.isDisposed() ||
        state.screen !== "room" ||
        state.role !== "spectator" ||
        !state.room ||
        !CLAIMABLE_SEAT_PHASES.has(state.room.phase)
      ) {
        return;
      }
      resetActiveClaimPending();
      showToast(t("app.seatClaimRetry"));
    }, SEAT_CLAIM_TIMEOUT_MS);
    return true;
  };

  const createHostSession = (options: CreateHostSessionOptions): void => {
    if (!options.soloMode && blockOfflinePartyAction()) return;
    services.sound.unlock();
    teardownTransports();
    clearKickBlocklist();
    profile.prefetchDeferredEnglishIfNeeded();

    const finishCreateHostSession = (
      roomEngineMod: typeof import("@/engine/room"),
      dailyEngineMod: typeof import("@/engine/daily") | null,
    ): void => {
      const code = roomEngineMod.generateRoomCode();
      const preserved = !options.soloMode ? options.preserveFromSolo : undefined;
      const currentPendingPreset = profile.getPendingRulePreset();
      const presetToApply =
        options.initialCustomPreset ??
        (!options.soloMode &&
        !options.dailyChallenge &&
        !preserved &&
        currentPendingPreset &&
        currentPendingPreset.country === profile.getSelectedHomeCountry()
          ? currentPendingPreset
          : null);
      const sessionCountry: GameCountry = preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(
            options.dailyChallenge?.country ??
              options.soloChallenge?.country ??
              presetToApply?.country ??
              profile.getSelectedHomeCountry(),
          );

      // Begin loading the active country's names dataset in parallel
      void ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_start",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });

      const savedHostSettings =
        !options.dailyChallenge && !preserved ? loadHostSettings(sessionCountry) : null;

      if (presetToApply) {
        state.activeLobbyPresetName = presetToApply.name ?? "";
        profile.clearPendingRulePreset();
      } else {
        state.activeLobbyPresetName = "";
      }

      const initialSettings: Partial<GameSettings> = options.dailyChallenge
        ? {
            country: sessionCountry,
            hostPlays: true,
            roundsCount: DAILY_ROUNDS_COUNT,
            roundDurationSec: 30,
            constraintMode: "classic",
            botDifficulty: "medium",
            finalRoundMultiplier: false,
            teamMode: false,
          }
        : options.soloChallenge
          ? {
              ...savedHostSettings,
              country: sessionCountry,
              hostPlays: true,
              roundsCount: options.soloChallenge.roundsCount,
              roundDurationSec: resolveRoundDurationSec(savedHostSettings?.roundDurationSec, {
                soloMode: true,
                dailyChallenge: false,
              }),
              constraintMode: options.soloChallenge.constraintMode,
              botDifficulty: savedHostSettings?.botDifficulty ?? "medium",
              teamMode: false,
            }
          : preserved
            ? {
                ...preserved.settings,
                country: sessionCountry,
                roundDurationSec: resolveRoundDurationSec(preserved.settings.roundDurationSec, {
                  soloMode: options.soloMode,
                  dailyChallenge: false,
                }),
                customConstraintPool: preserved.settings.customConstraintPool
                  ? [...preserved.settings.customConstraintPool]
                  : undefined,
                hostPlays: true,
                ...(options.soloMode ? { teamMode: false } : {}),
              }
            : {
                ...savedHostSettings,
                country: sessionCountry,
                roundDurationSec: resolveRoundDurationSec(savedHostSettings?.roundDurationSec, {
                  soloMode: options.soloMode,
                  dailyChallenge: false,
                }),
                hostPlays: options.soloMode ? true : (savedHostSettings?.hostPlays ?? false),
                botDifficulty: savedHostSettings?.botDifficulty ?? "medium",
                ...(options.soloMode ? { teamMode: false } : {}),
                ...(presetToApply
                  ? {
                      constraintMode: "custom" as const,
                      customConstraintPool: [...presetToApply.ruleIds],
                      customConstraintId: presetToApply.ruleIds[0] ?? "none",
                    }
                  : {}),
              };
      const newRoom = roomEngineMod.createRoomState(code, initialSettings);
      if (!options.soloMode && !options.dailyChallenge && newRoom.settings.teamMode === true) {
        ensureRoomTeams(newRoom, services.getActiveUiLocale());
      }

      state.role = "host";
      state.room = newRoom;
      state.screen = "room";
      state.isSoloSession = options.soloMode;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      if (!options.soloMode) {
        hostStatusBannerLoader.prefetch();
        reactionsLoader.prefetch();
      }
      const newRoomCountry = newRoom.settings.country ?? DEFAULT_COUNTRY_CODE;
      state.activeDailyChallenge =
        options.dailyChallenge && dailyEngineMod
          ? {
              dateKey: options.dailyChallenge.dateKey,
              puzzleNumber: options.dailyChallenge.puzzleNumber,
              constraints: dailyEngineMod.generateDailyConstraints(
                options.dailyChallenge.dateKey,
                newRoomCountry,
              ),
              challenger: options.dailyChallenge.challenger ?? null,
            }
          : null;
      if (
        options.soloMode &&
        !options.dailyChallenge &&
        dailyEngineMod &&
        isValidSoloChallengeConstraintMode(newRoom.settings.constraintMode)
      ) {
        const soloSeed = options.soloChallenge?.seed ?? generateSoloSeed();
        const soloModeConstraints = dailyEngineMod.generateSoloConstraints(soloSeed, {
          country: newRoomCountry,
          roundsCount: newRoom.settings.roundsCount,
          constraintMode: newRoom.settings.constraintMode,
        });
        state.activeSoloChallenge = {
          seed: soloSeed,
          country: newRoomCountry,
          roundsCount: newRoom.settings.roundsCount,
          constraintMode: newRoom.settings.constraintMode,
          constraints: soloModeConstraints,
          challenger: options.soloChallenge ?? null,
        };
      } else {
        state.activeSoloChallenge = null;
      }
      state.hasPersistedSoloDailyCheckpoint = false;
      state.restoredCheckpointOutcomes = [];
      resetHostSessionTransientState();
      state.peerStatus = options.soloMode ? "offline" : "connecting";
      state.previousRanks = new Map();

      if (options.soloMode) {
        const providedNick =
          typeof options.initialNickname === "string"
            ? options.initialNickname.trim().slice(0, 18)
            : "";
        const savedProfileNick = loadPlayerProfile().nickname;
        const effectiveSavedNick = providedNick || savedProfileNick || "";
        if (providedNick) {
          profile.setPreferredNickname(providedNick);
          savePlayerProfile({ nickname: providedNick });
        }
        state.soloNicknameInputValue = effectiveSavedNick;
        const nick = effectiveSavedNick || t("app.defaultPlayerNick");
        ensureHostPlayer(newRoom, true, nick);
        const populateSoloBots = (botsMod: typeof import("@/engine/bots")): void => {
          for (let i = 0; i < 3; i += 1) {
            const bot = botsMod.createBotPlayer(
              newRoom.players,
              newRoom.settings.botDifficulty,
              false,
              newRoom.settings.country,
              services.getActiveUiLocale(),
            );
            if (bot) {
              newRoom.players[bot.id] = bot;
            }
          }
        };
        const shouldAutoStartRound = Boolean(state.activeDailyChallenge || options.soloChallenge);
        const syncBots = botsLoader.get();
        if (syncBots) {
          populateSoloBots(syncBots);
          if (shouldAutoStartRound) {
            startRound();
          } else {
            syncScreenView();
          }
        } else {
          const targetRoomCode = newRoom.code;
          if (!shouldAutoStartRound) {
            syncScreenView();
          }
          void botsLoader
            .load()
            .then((botsMod) => {
              if (
                services.isDisposed() ||
                !state.room ||
                state.role !== "host" ||
                state.room.code !== targetRoomCode
              ) {
                return;
              }
              populateSoloBots(botsMod);
              if (shouldAutoStartRound) {
                startRound();
              } else {
                state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.bots_load", err, {
                failureStage: "solo_bots_load",
                errorKind: classifyErrorKind(err),
              });
              if (
                services.isDisposed() ||
                !state.room ||
                state.role !== "host" ||
                state.room.code !== targetRoomCode
              ) {
                return;
              }
              if (shouldAutoStartRound) {
                leaveToHome();
              }
              showToast(t("app.botsLoadErr"));
            });
        }
        return;
      }

      if (preserved) {
        const preservedNick = preserved.nickname.trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, preservedNick);
      } else if (newRoom.settings.hostPlays) {
        const persistedHostNick =
          profile.getPreferredNickname().trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, persistedHostNick);
      } else {
        state.localPlayerId = null;
        state.hostNickname = getDefaultHostNickname();
      }

      lobbyScreenLoader.prefetch();
      startDeferredHostTransport((transport) => {
        transport.start(newRoom.code);
      });

      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      if (preserved) {
        showToast(t("app.partyOpened"));
      }
    };

    const resolveInitialSessionCountry = (): GameCountry => {
      const preserved = !options.soloMode ? options.preserveFromSolo : undefined;
      const currentPendingPreset = profile.getPendingRulePreset();
      const presetToApply =
        options.initialCustomPreset ??
        (!options.soloMode &&
        !options.dailyChallenge &&
        !preserved &&
        currentPendingPreset &&
        currentPendingPreset.country === profile.getSelectedHomeCountry()
          ? currentPendingPreset
          : null);
      return preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(
            options.dailyChallenge?.country ??
              options.soloChallenge?.country ??
              presetToApply?.country ??
              profile.getSelectedHomeCountry(),
          );
    };

    const proceedCreateHostSession = (): void => {
      const needsDailyEngine = Boolean(options.dailyChallenge || options.soloChallenge);
      const shouldAutoStart = Boolean(options.dailyChallenge || options.soloChallenge);
      if (shouldAutoStart) {
        countdownScreenLoader.prefetch();
        inputScreenLoader.prefetch();
      } else if (options.soloMode) {
        dailyEngineLoader.prefetch();
      }
      const syncRoomEngine = roomEngineLoader.get();
      const syncConstraints = constraintsLoader.get();
      const syncDailyEngine = options.soloMode ? dailyEngineLoader.get() : null;
      matchRecorderLoader.prefetch();
      if (syncRoomEngine && syncConstraints && (!needsDailyEngine || syncDailyEngine)) {
        finishCreateHostSession(syncRoomEngine, syncDailyEngine);
        return;
      }

      const sessionGen = ++hostSessionGeneration;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      if (!shouldAutoStart) {
        lobbyScreenLoader.prefetch();
      }
      if (!options.soloMode) {
        hostTransportLoader.prefetch();
        hostTransportBridgeLoader.prefetch();
        prefetchPeerConstructor();
      }
      void ensureHostDb(initialSessionCountry).catch(() => {
        // benign-catch: best-effort Hop 1 DB preload; finishCreateHostSession attaches diagnostics & toast
      });
      void Promise.all([
        roomEngineLoader.load(),
        constraintsLoader.load(),
        needsDailyEngine ? dailyEngineLoader.load() : Promise.resolve(null),
      ]).then(
        ([roomEngineMod, _constraintsMod, dailyEngineMod]) => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          finishCreateHostSession(roomEngineMod, dailyEngineMod);
        },
        () => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          showSessionLoadRecovery("recovery:session:create", () => {
            createHostSession(options);
          });
        },
      );
    };

    const initialSessionCountry = resolveInitialSessionCountry();
    if (
      options.soloMode &&
      services.connectivity.isOffline() &&
      getSyncDb(initialSessionCountry) === null
    ) {
      const sessionGen = ++hostSessionGeneration;
      void ensureHostDb(initialSessionCountry).then(
        () => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          proceedCreateHostSession();
        },
        (err) => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: initialSessionCountry,
            errorKind: classifyErrorKind(err),
          });
          if (state.screen !== "home" || state.room !== null) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedCreateHostSession();
  };

  const resumeHostSession = (saved: SavedHostSession): void => {
    if (blockOfflinePartyAction()) return;
    services.sound.unlock();
    teardownTransports();

    const finishResumeHostSession = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      // Begin loading the restored room's country dataset in parallel
      void ensureHostDb(restoredRoom.settings.country).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: restoredRoom.settings.country,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });
      clearKickBlocklist();

      state.role = "host";
      state.room = restoredRoom;
      state.screen = "room";
      state.isSoloSession = false;
      state.activeDailyChallenge = null;
      state.activeSoloChallenge = null;
      state.hasPersistedSoloDailyCheckpoint = false;
      state.restoredCheckpointOutcomes = [];
      resetHostSessionTransientState();
      state.peerStatus = "connecting";
      state.hostNickname = saved.hostNickname || getDefaultHostNickname();
      if (restoredRoom.settings.hostPlays) {
        const defaultHostId = hostPlayerIdFor(restoredRoom.code);
        if (saved.localPlayerId && getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
          state.localPlayerId = saved.localPlayerId;
        } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
          state.localPlayerId = defaultHostId;
        } else {
          state.localPlayerId = saved.localPlayerId;
        }
      } else {
        state.localPlayerId = null;
      }

      scoringLoader.prefetch();
      hostStatusBannerLoader.prefetch();
      reactionsLoader.prefetch();
      state.previousRanks = buildRankMap(restoredRoom);

      startDeferredHostTransport((transport) => {
        transport.start(
          restoredRoom.code,
          saved.relayHostToken,
          saved.relayPlayerSenders,
          saved.playerReconnectTokens,
        );
      });

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        setRoundExtensionsUsed(0);
        state.pendingFlushBotsOnRetry = false;
        syncScreenView();
        void finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        setRoundExtensionsUsed(0);
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        if (remainingMs <= 0) {
          beginInputPhase(restoredRoom.roundToken);
        } else {
          startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        }
        return;
      }

      if (restoredRoom.phase === "input") {
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs =
          restoredRoom.roundTotalDurationMs > 0
            ? restoredRoom.roundTotalDurationMs
            : baseDurationMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        setRoundExtensionsUsed(
          Math.max(
            0,
            Math.min(
              MAX_ROUND_EXTENSIONS,
              Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
            ),
          ),
        );
        if (restoredRoom.isPaused) {
          const remainingMs = Math.max(0, Math.min(totalMs, restoredRoom.roundRemainingMs));
          restoredRoom.roundRemainingMs = remainingMs;
          restoredRoom.roundEndsAt = null;
          broadcastHostRoom({ immediateStorage: true });
          syncScreenView();
          state.mountedView?.input?.updateTimer(remainingMs, totalMs);
          const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
          return;
        }
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        state.mountedView?.input?.focusInput();
        if (remainingMs <= 0) {
          void finalizeRound();
        } else {
          startSyncedPhaseTimer("input", remainingMs, totalMs, restoredRoom.roundToken);
          const botWindowSec = Math.min(
            Math.ceil(totalMs / 1000),
            Math.max(2, Math.ceil(remainingMs / 1000)),
          );
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        }
        return;
      }

      setRoundExtensionsUsed(0);
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
    };

    matchRecorderLoader.prefetch();
    if (roomEngineLoader.get() && constraintsLoader.get()) {
      finishResumeHostSession();
      return;
    }

    const sessionGen = ++hostSessionGeneration;
    hostTransportLoader.prefetch();
    hostTransportBridgeLoader.prefetch();
    prefetchPeerConstructor();
    void ensureHostDb(resolveGameCountry(saved.room.settings.country)).catch(() => {
      // benign-catch: best-effort Hop 1 DB preload; finishResumeHostSession attaches diagnostics & toast
    });
    void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
      () => {
        if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
        finishResumeHostSession();
      },
      () => {
        if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
        showSessionLoadRecovery("recovery:session:resume", () => {
          resumeHostSession(saved);
        });
      },
    );
  };

  const resumeSoloDailyCheckpoint = (saved: SavedSoloDailyCheckpoint): void => {
    services.sound.unlock();
    teardownTransports();
    clearKickBlocklist();
    profile.prefetchDeferredEnglishIfNeeded();

    const finishResumeSoloDaily = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;

      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      const sessionCountry = resolveGameCountry(restoredRoom.settings.country);
      void ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });

      state.role = "host";
      state.room = restoredRoom;
      state.screen = "room";
      state.isSoloSession = true;
      state.activeDailyChallenge =
        saved.kind === "daily" && saved.dailyChallenge
          ? {
              dateKey: saved.dailyChallenge.dateKey,
              puzzleNumber: saved.dailyChallenge.puzzleNumber,
              constraints: [...saved.dailyChallenge.constraints],
              challenger: saved.dailyChallenge.challenger ?? null,
            }
          : null;
      const rawSoloMeta = saved.kind === "solo" ? saved.soloChallenge : null;
      const validSoloSeed = rawSoloMeta ? normalizeSoloSeed(rawSoloMeta.seed) : null;
      state.activeSoloChallenge =
        rawSoloMeta &&
        validSoloSeed &&
        rawSoloMeta.country === restoredRoom.settings.country &&
        rawSoloMeta.roundsCount === restoredRoom.settings.roundsCount &&
        isValidSoloChallengeConstraintMode(rawSoloMeta.constraintMode) &&
        Array.isArray(rawSoloMeta.constraints) &&
        rawSoloMeta.constraints.length === restoredRoom.settings.roundsCount &&
        rawSoloMeta.constraints.every((c) => typeof c === "string" && c.trim().length > 0)
          ? {
              seed: validSoloSeed,
              country: rawSoloMeta.country,
              roundsCount: rawSoloMeta.roundsCount,
              constraintMode: rawSoloMeta.constraintMode,
              constraints: [...rawSoloMeta.constraints],
              challenger:
                rawSoloMeta.challenger &&
                normalizeSoloSeed(rawSoloMeta.challenger.seed) === validSoloSeed &&
                rawSoloMeta.challenger.country === rawSoloMeta.country &&
                rawSoloMeta.challenger.roundsCount === rawSoloMeta.roundsCount &&
                rawSoloMeta.challenger.constraintMode === rawSoloMeta.constraintMode &&
                Number.isSafeInteger(rawSoloMeta.challenger.targetScore) &&
                rawSoloMeta.challenger.targetScore >= 0 &&
                rawSoloMeta.challenger.targetScore <= 100_000
                  ? {
                      seed: validSoloSeed,
                      country: rawSoloMeta.country,
                      roundsCount: rawSoloMeta.roundsCount,
                      constraintMode: rawSoloMeta.constraintMode,
                      targetScore: rawSoloMeta.challenger.targetScore,
                      ...(typeof rawSoloMeta.challenger.challengerName === "string" &&
                      rawSoloMeta.challenger.challengerName.trim()
                        ? {
                            challengerName: rawSoloMeta.challenger.challengerName
                              .trim()
                              .slice(0, 18),
                          }
                        : {}),
                    }
                  : null,
            }
          : null;
      state.restoredCheckpointOutcomes = [...saved.completedRoundOutcomes];
      state.hasPersistedSoloDailyCheckpoint = true;
      resetHostSessionTransientState();
      state.peerStatus = "offline";
      state.hostNickname = saved.hostNickname || t("app.defaultPlayerNick");
      const defaultHostId = hostPlayerIdFor(restoredRoom.code);
      if (getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
        state.localPlayerId = saved.localPlayerId;
      } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
        state.localPlayerId = defaultHostId;
      } else {
        state.localPlayerId = Object.values(restoredRoom.players).find((p) => !p.isBot)?.id ?? null;
      }

      scoringLoader.prefetch();
      botsLoader.prefetch();
      state.previousRanks = restoredRoom.round <= 1 ? new Map() : buildRankMap(restoredRoom);

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        setRoundExtensionsUsed(0);
        state.pendingFlushBotsOnRetry = false;
        persistSoloDailyCheckpointNow();
        syncScreenView();
        void finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.max(
          1000,
          Math.min(totalMs, saved.roundRemainingMs > 0 ? saved.roundRemainingMs : totalMs),
        );
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        setRoundExtensionsUsed(0);
        persistSoloDailyCheckpointNow();
        syncScreenView();
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        return;
      }

      if (restoredRoom.phase === "input") {
        if (
          isUntimedRound(restoredRoom.settings, {
            soloMode: state.isSoloSession,
            dailyChallenge: Boolean(state.activeDailyChallenge),
          })
        ) {
          restoredRoom.isPaused = false;
          restoredRoom.roundRemainingMs = 0;
          restoredRoom.roundTotalDurationMs = 0;
          restoredRoom.roundEndsAt = null;
          setRoundExtensionsUsed(0);
          persistSoloDailyCheckpointNow();
          syncScreenView();
          state.mountedView?.input?.focusInput();
          scheduleBotSubmissions(restoredRoom.roundToken, 20);
          return;
        }
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs = Math.max(baseDurationMs, restoredRoom.roundTotalDurationMs);
        restoredRoom.roundTotalDurationMs = totalMs;
        setRoundExtensionsUsed(
          Math.max(
            0,
            Math.min(
              MAX_ROUND_EXTENSIONS,
              Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
            ),
          ),
        );
        const savedRemaining =
          saved.roundRemainingMs > 0
            ? saved.roundRemainingMs
            : restoredRoom.roundRemainingMs > 0
              ? restoredRoom.roundRemainingMs
              : totalMs;
        const remainingMs = Math.max(1000, Math.min(totalMs, savedRemaining));
        // Freeze the round timer on checkpoint restore so background/eviction time never expires the round
        restoredRoom.isPaused = true;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = null;
        persistSoloDailyCheckpointNow();
        syncScreenView();
        state.mountedView?.input?.updateTimer(remainingMs, totalMs);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        return;
      }

      // results phase
      restoredRoom.isPaused = false;
      restoredRoom.roundRemainingMs = 0;
      restoredRoom.roundEndsAt = null;
      setRoundExtensionsUsed(0);
      persistSoloDailyCheckpointNow();
      syncScreenView();
    };

    const proceedResumeSoloDaily = (): void => {
      matchRecorderLoader.prefetch();
      if (roomEngineLoader.get() && constraintsLoader.get()) {
        finishResumeSoloDaily();
        return;
      }
      const sessionGen = ++hostSessionGeneration;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      void ensureHostDb(saved.country).catch(() => {
        // benign-catch: best-effort DB preload; finishResumeSoloDaily attaches diagnostics & toast
      });
      void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
        () => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          finishResumeSoloDaily();
        },
        () => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          showSessionLoadRecovery("recovery:session:resume", () => {
            resumeSoloDailyCheckpoint(saved);
          });
        },
      );
    };

    if (services.connectivity.isOffline() && getSyncDb(saved.country) === null) {
      const sessionGen = ++hostSessionGeneration;
      void ensureHostDb(saved.country).then(
        () => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          proceedResumeSoloDaily();
        },
        (err) => {
          if (services.isDisposed() || sessionGen !== hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: saved.country,
            errorKind: classifyErrorKind(err),
          });
          if (state.screen !== "home" || state.room !== null) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedResumeSoloDaily();
  };

  const acceptDailyChallenge = (challenge: DailyChallengeDeepLink): void => {
    const dateStatus = validateDailyDateKey(challenge.dateKey, undefined, challenge.country);
    if (dateStatus !== "valid") {
      profile.clearPendingDailyChallenge();
      profile.clearUrlDailyParams();
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    profile.setSelectedHomeCountry(challenge.country);
    const dailyStorage = loadDailyChallengeState(undefined, challenge.country);
    if (getDailyResultForDate(dailyStorage, challenge.dateKey)) {
      modals.openTodayDailySummaryModal(challenge.country, {
        dateKey: challenge.dateKey,
        challenger: challenge,
      });
      return;
    }
    profile.clearPendingDailyChallenge();
    profile.clearUrlDailyParams();
    const savedDaily = loadDailyCheckpoint(challenge.country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === challenge.dateKey) {
      resumeSoloDailyCheckpoint({
        ...savedDaily,
        dailyChallenge: {
          ...savedDaily.dailyChallenge,
          challenger: savedDaily.dailyChallenge.challenger ?? challenge,
        },
      });
      return;
    }
    const launchAcceptedDaily = (): void => {
      createHostSession({
        soloMode: true,
        dailyChallenge: {
          dateKey: challenge.dateKey,
          puzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
          country: challenge.country,
          challenger: challenge,
        },
      });
    };
    if (savedDaily?.dailyChallenge && savedDaily.dailyChallenge.dateKey !== challenge.dateKey) {
      openDailyOverwriteConfirmModal(dom.modalRoot, {
        savedPuzzleNumber: savedDaily.dailyChallenge.puzzleNumber,
        savedRound: Math.max(1, savedDaily.room.round),
        savedRoundsCount: savedDaily.room.settings.roundsCount,
        targetPuzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
        onResumeSaved: () => resumeSoloDailyCheckpoint(savedDaily),
        onConfirmReplace: () => {
          clearDailyCheckpoint(challenge.country);
          launchAcceptedDaily();
        },
      });
      return;
    }
    launchAcceptedDaily();
  };

  const acceptSoloChallenge = (challenge: SoloChallengeDeepLink): void => {
    profile.setSelectedHomeCountry(challenge.country);
    profile.clearPendingSoloChallenge();
    clearSoloCheckpoint(challenge.country);
    createHostSession({
      soloMode: true,
      soloChallenge: challenge,
    });
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dateKey =
      targetDateKey && isValidDailyDateKey(targetDateKey) ? targetDateKey : todayDateKey;
    const dateStatus = validateDailyDateKey(dateKey, undefined, country);
    if (dateStatus !== "valid") {
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    const dailyStorage = loadDailyChallengeState(undefined, country);
    if (getDailyResultForDate(dailyStorage, dateKey)) {
      modals.openTodayDailySummaryModal(country, dateKey);
      return;
    }
    const savedDaily = loadDailyCheckpoint(country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === dateKey) {
      resumeSoloDailyCheckpoint(savedDaily);
      return;
    }
    const launchFreshDaily = (): void => {
      createHostSession({
        soloMode: true,
        dailyChallenge: {
          dateKey,
          puzzleNumber: getDailyPuzzleNumber(dateKey),
          country,
        },
      });
    };
    if (savedDaily?.dailyChallenge && savedDaily.dailyChallenge.dateKey !== dateKey) {
      openDailyOverwriteConfirmModal(dom.modalRoot, {
        savedPuzzleNumber: savedDaily.dailyChallenge.puzzleNumber,
        savedRound: Math.max(1, savedDaily.room.round),
        savedRoundsCount: savedDaily.room.settings.roundsCount,
        targetPuzzleNumber: getDailyPuzzleNumber(dateKey),
        onResumeSaved: () => resumeSoloDailyCheckpoint(savedDaily),
        onConfirmReplace: () => {
          clearDailyCheckpoint(country);
          launchFreshDaily();
        },
      });
      return;
    }
    launchFreshDaily();
  };

  const handleBeforeUnload = (ev: BeforeUnloadEvent): void => {
    flushPendingHostStorageSave();
    if (state.isSoloSession) {
      persistSoloDailyCheckpointNow();
    }
    if (
      state.screen === "room" &&
      state.room !== null &&
      state.room.phase !== "lobby" &&
      state.room.phase !== "podium"
    ) {
      ev.preventDefault();
    }
  };

  const handlePageHide = (): void => {
    flushPendingHostStorageSave();
    if (state.isSoloSession) {
      persistSoloDailyCheckpointNow();
    }
  };

  const handlePopState = (): void => {
    if (services.isDisposed() || state.screen !== "room" || !state.hasRoomHistoryGuard) {
      return;
    }
    if (
      !state.room ||
      (state.isSoloSession && (state.room.phase === "lobby" || state.room.phase === "podium"))
    ) {
      state.hasRoomHistoryGuard = false;
      exitRoomToHome();
      return;
    }
    pushRoomHistoryGuard();
    if (!dom.modalRoot.querySelector("#modal-exit-confirm")) {
      requestRoomExit();
    }
  };

  const handleConnectivityChange = (online: boolean): void => {
    if (state.screen === "room" && state.room !== null && !state.isSoloSession) {
      if (!online && state.role === "host") {
        state.hostHadConnectionDrop = true;
      } else if (online && state.role === "host" && state.hostTransport) {
        state.hostHadConnectionDrop = true;
        state.hostTransport.reconnect();
      } else if (
        online &&
        (state.role === "player" || state.role === "spectator") &&
        state.clientTransport
      ) {
        const { state: reconnectState, reason } = state.clientTransport.reconnectState;
        if (
          reconnectState === "reconnecting" ||
          (reconnectState === "offline" && reason !== "room_closed")
        ) {
          state.clientTransport.reconnect();
        }
      }
      state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
      syncHostStatusBanner();
    }
  };

  return {
    clearSeatClaimTimeout,
    pushRoomHistoryGuard,
    isRelayFailoverActive,
    teardownTransports,
    leaveToHome,
    exitRoomToHome,
    requestRoomExit,
    handleManualHostTransfer,
    claimOpenSeat,
    createHostSession,
    resumeHostSession,
    resumeSoloDailyCheckpoint,
    joinExistingRoom,
    acceptDailyChallenge,
    acceptSoloChallenge,
    startDailyChallengeSession,
    handleBeforeUnload,
    handlePageHide,
    handlePopState,
    handleConnectivityChange,
  };
}
