/**
 * Host transport bridge context, deferred host transport startup,
 * relay host failover promotion, and manual host transfer.
 */

import type { NameDatabase } from "@/engine/database";
import { t } from "@/i18n";
import type { HostTransport } from "@/network/hostTransport";
import { type HostPromotionPayload, prefetchPeerConstructor } from "@/network/protocol";
import { clearPlayerSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  type GameCountry,
  getOwnRecordValue,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
} from "@/types";
import type { HostBannerAlertStatus } from "../components/hostStatusBanner";
import { hostStatusBannerLoader, reactionsLoader } from "../loaders/componentLoaders";
import { constraintsLoader, roomEngineLoader, scoringLoader } from "../loaders/engineLoaders";
import { hostTransportBridgeLoader, hostTransportLoader } from "../loaders/screenLoaders";
import { localizeJoinRejectCode } from "./errorMessages";
import {
  isRelayFailoverActive as checkRelayFailoverActive,
  clearJoinTimeout,
  clearSeatClaimTimeout,
  type LifecycleRuntimeState,
  resetHostSessionTransientState,
} from "./lifecycleRuntime";
import {
  getDefaultHostNickname,
  getDefaultSpectatorNickname,
  hostPlayerIdFor,
  type JoinExistingRoomOptions,
  MAX_ROUND_EXTENSIONS,
  ROUND_EXTENSION_MS,
  type SessionChromeBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface HostTransportFailoverDeps {
  state: SessionState;
  runtime: LifecycleRuntimeState;
  services: Pick<SessionServices, "toastController" | "isDisposed" | "getActiveUiLocale">;
  profile: Pick<SessionProfileBridge, "getPreferredNickname" | "getPreferredAvatar">;
  chrome: Pick<SessionChromeBridge, "syncHeaderChrome">;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  database: {
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
  };
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    isHostAlertStatus: (status: PeerStatus) => status is HostBannerAlertStatus;
    syncHostStatusBanner: () => void;
    dispatchHostReactionBurst: (senderId: string, emoji: ReactionEmoji) => void;
    setReconnectOverlayVisible: (visible: boolean) => void;
  };
  persistence: {
    persistHostSessionNow: () => void;
    scheduleHostStorageSave: () => void;
    clearHostSessionAndCancel: () => void;
    getHostBatchDepth: () => number;
    setHostBatchDepth: (depth: number) => void;
    consumeHostBatchFlags: () => {
      shouldPersistImmediately: boolean;
      shouldScheduleStorage: boolean;
      shouldPatchView: boolean;
    };
    broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  };
  bots: {
    isAllActiveSubmitted: (targetRoom: RoomState) => boolean;
    scheduleBotSubmissions: (expectedToken: number, overrideDurationSec?: number) => void;
  };
  timer: {
    setRoundExtensionsUsed: (count: number) => void;
    computeSyncedRemainingMs: (incoming: RoomState, serverNow?: number) => number;
    startSyncedPhaseTimer: (
      phase: "countdown" | "input" | "results",
      remainingMs: number,
      totalMs: number,
      expectedToken: number,
    ) => void;
  };
  moderation: {
    clearKickBlocklist: () => void;
    isPlayerBlockedFromRoom: (playerId: string, nickname: string, now?: number) => boolean;
  };
  rounds: {
    clearPodiumRecords: () => void;
    buildRankMap: (targetRoom: RoomState) => Map<string, number>;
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
  };
  leaveToHome: () => void;
  teardownTransports: () => void;
  joinExistingRoom: (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options?: JoinExistingRoomOptions,
  ) => void;
}

export function createHostTransportFailover(deps: HostTransportFailoverDeps) {
  const {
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
    leaveToHome,
    teardownTransports,
    joinExistingRoom,
  } = deps;
  const showToast = services.toastController.showToast;

  const isRelayFailoverActive = (): boolean => checkRelayFailoverActive(state);

  const handleHostSuperseded = (): void => {
    if (services.isDisposed() || state.role !== "host" || state.isSoloSession) return;
    persistence.clearHostSessionAndCancel();
    leaveToHome();
    showToast(t("app.hostSupersededToast"));
  };

  const createAppHostTransportContext =
    (): import("../hostTransportBridge").AppHostTransportContext => ({
      isDisposed: () => services.isDisposed(),
      getRoom: () => state.room,
      getRole: () => state.role,
      isSoloSession: () => state.isSoloSession,
      getHostBatchDepth: persistence.getHostBatchDepth,
      setHostBatchDepth: persistence.setHostBatchDepth,
      consumeHostBatchFlags: persistence.consumeHostBatchFlags,
      persistHostSessionNow: persistence.persistHostSessionNow,
      scheduleHostStorageSave: persistence.scheduleHostStorageSave,
      applyActiveRoomViewPatch: router.applyActiveRoomViewPatch,
      getPeerStatus: () => state.peerStatus,
      setPeerStatus: (status) => {
        state.peerStatus = status;
      },
      getHostHadConnectionDrop: () => state.hostHadConnectionDrop,
      setHostHadConnectionDrop: (dropped) => {
        state.hostHadConnectionDrop = dropped;
      },
      isHostAlertStatus: overlays.isHostAlertStatus,
      showToast,
      syncHeaderChrome: chrome.syncHeaderChrome,
      syncHostStatusBanner: overlays.syncHostStatusBanner,
      patchLobbyView: (activeRoom) => {
        state.mountedView?.lobby?.patch(
          activeRoom,
          overlays.getEffectiveRoomPeerStatus(),
          undefined,
          isRelayFailoverActive(),
        );
      },
      hostPlayerIdFor,
      setLocalPlayerId: (id) => {
        state.localPlayerId = id;
      },
      broadcastHostRoom: persistence.broadcastHostRoom,
      patchActiveRoomView: router.patchActiveRoomView,
      localizeJoinRejectCode,
      isPlayerBlockedFromRoom: moderation.isPlayerBlockedFromRoom,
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
      recordHostSubmission: rounds.recordHostSubmission,
      returnPlayerFromAfk: rounds.returnPlayerFromAfk,
      dispatchHostReactionBurst: overlays.dispatchHostReactionBurst,
      syncHostAfterPlayerDeparture: rounds.syncHostAfterPlayerDeparture,
      onHostSuperseded: () => {
        handleHostSuperseded();
      },
    });

  const startDeferredHostTransport = (startTransport: (transport: HostTransport) => void): void => {
    const transportGen = ++runtime.transportGeneration;
    const finishStart = (
      transportMod: typeof import("@/network/hostTransport"),
      bridgeMod: typeof import("../hostTransportBridge"),
      isAsync: boolean,
    ): void => {
      if (
        services.isDisposed() ||
        transportGen !== runtime.transportGeneration ||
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
        persistence.broadcastHostRoom({ immediateStorage: true });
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
        transportGen !== runtime.transportGeneration ||
        state.screen !== "room" ||
        state.role !== "host"
      ) {
        return;
      }
      state.peerStatus = "offline";
      overlays.syncHostStatusBanner();
      if (state.room) {
        state.mountedView?.lobby?.patch(state.room, overlays.getEffectiveRoomPeerStatus());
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

    clearJoinTimeout(runtime);
    clearSeatClaimTimeout(runtime);
    overlays.setReconnectOverlayVisible(false);

    if (state.clientTransport) {
      state.clientTransport.dispose();
      state.clientTransport = null;
    }
    clearPlayerSession();
    moderation.clearKickBlocklist();

    const promotedRoom = hydrated.room;
    state.role = "host";
    state.room = promotedRoom;
    state.localPlayerId = promotion.promotedPlayerId;
    state.hostNickname = hydrated.promotedNickname;
    state.isSoloSession = false;
    state.activeDailyChallenge = null;
    state.activeSoloChallenge = null;
    resetHostSessionTransientState(state, rounds.clearPodiumRecords);
    state.peerStatus = "connecting";
    state.previousRanks = rounds.buildRankMap(promotedRoom);

    void database.ensureHostDb(promotedRoom.settings.country).catch((err) => {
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
      transport.start(
        promotedRoom.code,
        promotion.hostToken,
        hydrated.relayPlayerSenders,
        hydrated.playerReconnectTokens,
      );
    });

    if (promotedRoom.phase === "finalizing") {
      promotedRoom.isFinalizingRound = false;
      promotedRoom.scoringError = null;
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = 0;
      timer.setRoundExtensionsUsed(0);
      state.pendingFlushBotsOnRetry = false;
      chrome.syncHeaderChrome();
      router.syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      void rounds.finalizeRound({ allowRetry: true });
      return;
    }

    if (promotedRoom.phase === "countdown") {
      const totalMs = Math.max(1, promotedRoom.settings.countdownSec) * 1000;
      const remainingMs = Math.min(totalMs, timer.computeSyncedRemainingMs(promotedRoom));
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      timer.setRoundExtensionsUsed(0);
      persistence.broadcastHostRoom({ immediateStorage: true });
      chrome.syncHeaderChrome();
      router.syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0) {
        rounds.beginInputPhase(promotedRoom.roundToken);
      } else {
        timer.startSyncedPhaseTimer("countdown", remainingMs, totalMs, promotedRoom.roundToken);
      }
      return;
    }

    if (promotedRoom.phase === "input") {
      const baseDurationMs = promotedRoom.settings.roundDurationSec * 1000;
      const totalMs =
        promotedRoom.roundTotalDurationMs > 0 ? promotedRoom.roundTotalDurationMs : baseDurationMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      timer.setRoundExtensionsUsed(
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
        persistence.broadcastHostRoom({ immediateStorage: true });
        chrome.syncHeaderChrome();
        router.syncScreenView();
        state.mountedView?.input?.updateTimer(remainingMs, totalMs);
        showToast(t("app.hostPromotedSelf"));
        const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
        bots.scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
        return;
      }
      const remainingMs = Math.max(
        0,
        Math.min(totalMs, timer.computeSyncedRemainingMs(promotedRoom)),
      );
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      persistence.broadcastHostRoom({ immediateStorage: true });
      chrome.syncHeaderChrome();
      router.syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0 || bots.isAllActiveSubmitted(promotedRoom)) {
        void rounds.finalizeRound({ allowRetry: true });
      } else {
        timer.startSyncedPhaseTimer("input", remainingMs, totalMs, promotedRoom.roundToken);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        bots.scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
      }
      return;
    }

    persistence.broadcastHostRoom({ immediateStorage: true });
    chrome.syncHeaderChrome();
    router.syncScreenView();
    showToast(t("app.hostPromotedSelf"));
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
    if (!target || target.isHost || target.isBot || !target.connected) return;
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

    void state.hostTransport.transferHost(targetPlayerId).then((result) => {
      if (services.isDisposed()) return;
      if (!result.ok) {
        showToast(t("app.hostTransferFailed"));
        return;
      }
      persistence.clearHostSessionAndCancel();
      showToast(t("app.hostTransferStarted", { nickname: target.nickname }));
      teardownTransports();
      state.room = null;
      joinExistingRoom(roomCode, rejoinNick, rejoinAvatar, {
        asSpectator: !wasPlaying,
        rejoinPlayerId: result.demotedPlayerId,
        rejoinReconnectToken: result.demotedReconnectToken,
      });
    });
  };

  return {
    createAppHostTransportContext,
    startDeferredHostTransport,
    handleHostPromotion,
    handleManualHostTransfer,
    isRelayFailoverActive,
  };
}
