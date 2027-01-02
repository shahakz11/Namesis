/**
 * Thin session lifecycle facade composing five focused domain sub-modules:
 * - `roomExit.ts`: room exit, history guard, transport teardown, browser hooks
 * - `hostTransportFailover.ts`: host transport bridge, relay failover promotion, host transfer
 * - `clientSyncAndSeatClaim.ts`: client room sync, room joining, spectator seat claiming
 * - `hostSessionManager.ts`: host session creation and saved host session resume
 * - `soloDailySession.ts`: solo/daily checkpoint restore and challenge deep links
 */

import type { NameDatabase } from "@/engine/database";
import type { ClientReconnectState } from "@/network/clientTransport";
import type { loadPlayerSession } from "@/network/storage/sessions";
import type {
  AudioCue,
  GameCountry,
  PeerStatus,
  ReactionBurst,
  ReactionEmoji,
  RoomState,
} from "@/types";
import type { HostBannerAlertStatus } from "../components/hostStatusBanner";
import { createClientSyncAndSeatClaim } from "./clientSyncAndSeatClaim";
import { createHostSessionManager } from "./hostSessionManager";
import { createHostTransportFailover } from "./hostTransportFailover";
import { createLifecycleRuntimeState } from "./lifecycleRuntime";
import { createRoomExitController } from "./roomExit";
import { createSoloDailySession } from "./soloDailySession";
import type {
  SessionChromeBridge,
  SessionDomRefs,
  SessionHomeBridge,
  SessionModalBridge,
  SessionProfileBridge,
  SessionServices,
  SessionState,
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
  database: {
    getSyncDb: (country?: GameCountry) => NameDatabase | null;
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
    getNamesDbLoadErrToast: () => string;
  };
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    isHostAlertStatus: (status: PeerStatus) => status is HostBannerAlertStatus;
    syncHostStatusBanner: () => void;
    pushReactionBurst: (burst: ReactionBurst) => void;
    dispatchHostReactionBurst: (senderId: string, emoji: ReactionEmoji) => void;
    setReconnectOverlayVisible: (visible: boolean, state?: ClientReconnectState) => void;
    syncReconnectOverlay: (state: ClientReconnectState) => void;
  };
  persistence: {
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
  };
  bots: {
    clearBotTimeouts: () => void;
    clearPendingBotGuesses: () => void;
    isAllActiveSubmitted: (targetRoom: RoomState) => boolean;
    scheduleBotSubmissions: (expectedToken: number, overrideDurationSec?: number) => void;
  };
  timer: {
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
  };
  moderation: {
    clearKickBlocklist: () => void;
    isPlayerBlockedFromRoom: (playerId: string, nickname: string, now?: number) => boolean;
    getHideRoomCode: () => boolean;
    clearModalRefs: () => void;
  };
  rounds: {
    clearPodiumRecords: () => void;
    buildRankMap: (targetRoom: RoomState) => Map<string, number>;
    ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
    startRound: (targetRound?: number) => void;
    beginInputPhase: (expectedToken: number) => void;
    recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
    returnPlayerFromAfk?: (playerId: string) => boolean;
    finalizeRound: (options?: {
      flushPendingBots?: boolean;
      allowRetry?: boolean;
    }) => Promise<void>;
    syncHostAfterPlayerDeparture: () => void;
  };
  router: {
    syncScreenView: () => void;
    applyActiveRoomViewPatch: () => void;
    patchActiveRoomView: () => void;
    showSessionLoadRecovery: (recoveryKey: string, onRetry: () => void) => void;
  };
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
    database,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
  } = deps;
  const runtime = createLifecycleRuntimeState();

  const roomExit = createRoomExitController({
    state,
    runtime,
    dom,
    services,
    profile,
    home,
    modals,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
  });

  const hostFailover = createHostTransportFailover({
    state,
    runtime,
    services,
    profile,
    chrome,
    playCue,
    database,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
    leaveToHome: roomExit.leaveToHome,
    teardownTransports: roomExit.teardownTransports,
    joinExistingRoom: (...args) => clientSync.joinExistingRoom(...args),
  });

  const clientSync = createClientSyncAndSeatClaim({
    state,
    runtime,
    services,
    profile,
    home,
    chrome,
    playCue,
    overlays,
    persistence,
    timer,
    moderation,
    rounds,
    router,
    teardownTransports: roomExit.teardownTransports,
    leaveToHome: roomExit.leaveToHome,
    handleHostPromotion: hostFailover.handleHostPromotion,
  });

  const hostSessions = createHostSessionManager({
    state,
    runtime,
    services,
    profile,
    home,
    database,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
    teardownTransports: roomExit.teardownTransports,
    leaveToHome: roomExit.leaveToHome,
    startDeferredHostTransport: hostFailover.startDeferredHostTransport,
  });

  const soloDaily = createSoloDailySession({
    state,
    runtime,
    dom,
    services,
    profile,
    modals,
    database,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    router,
    teardownTransports: roomExit.teardownTransports,
    leaveToHome: roomExit.leaveToHome,
    createHostSession: hostSessions.createHostSession,
  });

  return {
    clearSeatClaimTimeout: clientSync.clearSeatClaimTimeout,
    pushRoomHistoryGuard: roomExit.pushRoomHistoryGuard,
    isRelayFailoverActive: hostFailover.isRelayFailoverActive,
    teardownTransports: roomExit.teardownTransports,
    leaveToHome: roomExit.leaveToHome,
    exitRoomToHome: roomExit.exitRoomToHome,
    requestRoomExit: roomExit.requestRoomExit,
    handleManualHostTransfer: hostFailover.handleManualHostTransfer,
    claimOpenSeat: clientSync.claimOpenSeat,
    createHostSession: hostSessions.createHostSession,
    resumeHostSession: hostSessions.resumeHostSession,
    resumeSoloDailyCheckpoint: soloDaily.resumeSoloDailyCheckpoint,
    joinExistingRoom: clientSync.joinExistingRoom,
    acceptDailyChallenge: soloDaily.acceptDailyChallenge,
    acceptSoloChallenge: soloDaily.acceptSoloChallenge,
    startDailyChallengeSession: soloDaily.startDailyChallengeSession,
    handleBeforeUnload: roomExit.handleBeforeUnload,
    handlePageHide: roomExit.handlePageHide,
    handlePopState: roomExit.handlePopState,
    handleConnectivityChange: roomExit.handleConnectivityChange,
  };
}
