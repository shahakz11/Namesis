/**
 * Client room sync, room joining, reconnect bridge wiring, and spectator seat claiming.
 */

import { getLocale, isDeferredEnglishCatalogLoaded, t } from "@/i18n";
import type { ClientReconnectState } from "@/network/clientTransport";
import { type HostPromotionPayload, prefetchPeerConstructor } from "@/network/protocol";
import { loadPlayerAvatar, savePlayerAvatar, savePlayerProfile } from "@/network/storage/profile";
import { loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionBurst,
  type RoomState,
} from "@/types";
import { isValidRoomCode, sanitizeRoomCode } from "@/typesValidators";
import { reactionsLoader } from "../loaders/componentLoaders";
import { roomEngineLoader, scoringLoader } from "../loaders/engineLoaders";
import {
  clientTransportLoader,
  hostTransportBridgeLoader,
  lobbyScreenLoader,
} from "../loaders/screenLoaders";
import { SEAT_CLAIM_TIMEOUT_MS } from "../shell/urlAndTitle";
import {
  isInvalidReconnectTokenReason,
  localizeKickReason,
  localizeWireError,
  resolveHomeErrorMessage,
} from "./errorMessages";
import {
  clearJoinTimeout,
  clearSeatClaimTimeout as clearRuntimeSeatClaimTimeout,
  type LifecycleRuntimeState,
  setHomeJoinError,
} from "./lifecycleRuntime";
import {
  CLAIMABLE_SEAT_PHASES,
  didCoreMatchRulesChange,
  getDefaultSpectatorNickname,
  type HomeErrorDescriptor,
  isReactionPhase,
  JOIN_TIMEOUT_MS,
  type JoinExistingRoomOptions,
  resolveJoinCredentials,
  type SessionChromeBridge,
  type SessionHomeBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface ClientSyncAndSeatClaimDeps {
  state: SessionState;
  runtime: LifecycleRuntimeState;
  services: Pick<
    SessionServices,
    "connectivity" | "sound" | "toastController" | "isDisposed" | "getActiveUiLocale"
  >;
  profile: Pick<
    SessionProfileBridge,
    | "getPreferredAvatar"
    | "setPreferredAvatar"
    | "getPreferredNickname"
    | "setPreferredNickname"
    | "prefetchDeferredEnglishIfNeeded"
    | "updateUrlRoomParam"
  >;
  home: Pick<
    SessionHomeBridge,
    | "clearDeepLinkState"
    | "clearHomeDeepLink"
    | "clearHomeResumeSession"
    | "setHomeOffline"
    | "getIsJoining"
    | "setHomeJoinState"
    | "updateHomeJoinStatus"
  >;
  chrome: Pick<SessionChromeBridge, "syncHeaderChrome">;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    pushReactionBurst: (burst: ReactionBurst) => void;
    setReconnectOverlayVisible: (visible: boolean, state?: ClientReconnectState) => void;
    syncReconnectOverlay: (state: ClientReconnectState) => void;
  };
  persistence: {
    patchCurrentPlayerSession: (
      patch: Partial<
        Pick<
          NonNullable<ReturnType<typeof loadPlayerSession>>,
          "avatarEmoji" | "avatarColor" | "nickname"
        >
      >,
    ) => void;
  };
  timer: {
    stopPhaseTimer: () => void;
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
    getHideRoomCode: () => boolean;
  };
  rounds: {
    buildRankMap: (targetRoom: RoomState) => Map<string, number>;
  };
  router: {
    syncScreenView: () => void;
    patchActiveRoomView: () => void;
  };
  teardownTransports: () => void;
  leaveToHome: () => void;
  handleHostPromotion: (promotion: HostPromotionPayload) => void;
}

export function createClientSyncAndSeatClaim(deps: ClientSyncAndSeatClaimDeps) {
  const {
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
    teardownTransports,
    leaveToHome,
    handleHostPromotion,
  } = deps;
  const showToast = services.toastController.showToast;

  const clearSeatClaimTimeout = (): void => {
    clearRuntimeSeatClaimTimeout(runtime);
  };

  const resetActiveClaimPending = (): void => {
    state.mountedView?.lobby?.resetClaimPending?.();
    state.mountedView?.input?.resetClaimPending?.();
    state.mountedView?.results?.resetClaimPending?.();
    state.mountedView?.podium?.resetClaimPending?.();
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
      state.previousRanks = incoming.round <= 1 ? new Map() : rounds.buildRankMap(state.room);
    }

    state.room = incoming;
    state.screen = "room";

    if (state.role === "player" && state.localPlayerId) {
      const prevSelfNick = prevRoom
        ? getOwnRecordValue(prevRoom.players, state.localPlayerId)?.nickname
        : undefined;
      const syncedSelf = getOwnRecordValue(incoming.players, state.localPlayerId);
      if (syncedSelf && prevSelfNick && syncedSelf.nickname !== prevSelfNick) {
        persistence.patchCurrentPlayerSession({ nickname: syncedSelf.nickname });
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
      router.syncScreenView();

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
        const remainingMs = Math.min(totalMs, timer.computeSyncedRemainingMs(incoming, serverNow));
        timer.startSyncedPhaseTimer("countdown", remainingMs, totalMs, incoming.roundToken);
      } else if (incoming.phase === "input") {
        const totalMs = timer.getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          timer.freezePausedInputTimer(incoming, totalMs);
        } else {
          playCue("round_start");
          const remainingMs = Math.min(
            totalMs,
            timer.computeSyncedRemainingMs(incoming, serverNow),
          );
          timer.startSyncedPhaseTimer("input", remainingMs, totalMs, incoming.roundToken);
          state.mountedView?.input?.focusInput();
        }
      } else if (incoming.phase === "results") {
        timer.syncIncomingResultsTimer(incoming, serverNow);
      } else {
        timer.stopPhaseTimer();
      }
    } else {
      // Same screen & phase -> patch ONLY dynamic sub-regions (ZERO input focus loss!)
      router.patchActiveRoomView();
      if (incoming.phase === "countdown") {
        timer.syncIncomingCountdownDrift(incoming, serverNow);
      } else if (incoming.phase === "input") {
        timer.syncIncomingInputDrift(incoming, serverNow);
      } else if (incoming.phase === "results") {
        timer.syncIncomingResultsTimer(incoming, serverNow);
      }
    }
  };

  const joinExistingRoom = (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options: JoinExistingRoomOptions = {},
  ): void => {
    if (services.connectivity.isOffline()) {
      services.sound.unlock();
      home.setHomeOffline(true);
      showToast(setHomeJoinError(home, { kind: "i18n", key: "offJ" }, null));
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
      setHomeJoinError(home, { kind: "i18n", key: "app.invalidRoomCode" }, "room");
      return;
    }
    if (!asSpectator && (nickname.length < 2 || nickname.length > 18)) {
      setHomeJoinError(home, { kind: "i18n", key: "app.invalidNickname" }, "nick");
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

    const { isRejoin, playerId, savedReconnectToken, latestSession } = resolveJoinCredentials(
      code,
      asSpectator,
      options,
      loadPlayerSession,
    );
    state.localPlayerId = playerId;
    state.role = asSpectator ? "spectator" : "player";
    state.peerStatus = "connecting";

    clearJoinTimeout(runtime);
    runtime.joinTimeoutHandle = window.setTimeout(() => {
      if (home.getIsJoining() && state.screen === "home") {
        home.setHomeJoinState({ isJoining: false });
        teardownTransports();
        const nextError: HomeErrorDescriptor = { kind: "i18n", key: "app.joinFailedHelp" };
        home.setHomeJoinState({ error: nextError, errorField: "form" });
        home.updateHomeJoinStatus(false, resolveHomeErrorMessage(nextError), "form");
      }
    }, JOIN_TIMEOUT_MS);

    const transportGen = ++runtime.transportGeneration;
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
      if (
        services.isDisposed() ||
        transportGen !== runtime.transportGeneration ||
        !home.getIsJoining()
      ) {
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
          setReconnectOverlayVisible: overlays.setReconnectOverlayVisible,
          syncReconnectOverlay: overlays.syncReconnectOverlay,
          clearJoinTimeout: () => clearJoinTimeout(runtime),
          clearSeatClaimTimeout,
          patchLobbyView: (activeRoom) => {
            state.mountedView?.lobby?.patch(activeRoom, overlays.getEffectiveRoomPeerStatus());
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
          shouldHideRoomCode: () => moderation.getHideRoomCode(),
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
            setHomeJoinError(home, { kind: "wireError", code: errCode, message }, "form");
          },
          syncHeaderChrome: chrome.syncHeaderChrome,
          showToast,
          applyIncomingRoomSync,
          syncScreenView: router.syncScreenView,
          leaveToHome,
          localizeKickReason,
          isReactionPhase,
          pushReactionBurst: overlays.pushReactionBurst,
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
          if (services.isDisposed() || transportGen !== runtime.transportGeneration) return;
          clearJoinTimeout(runtime);
          home.setHomeJoinState({ isJoining: false });
          showToast(setHomeJoinError(home, { kind: "i18n", key: "app.clientLoadErr" }, "form"));
        });
    }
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
    runtime.seatClaimTimeoutHandle = window.setTimeout(() => {
      runtime.seatClaimTimeoutHandle = null;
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

  return {
    applyIncomingRoomSync,
    joinExistingRoom,
    claimOpenSeat,
    clearSeatClaimTimeout,
    resetActiveClaimPending,
  };
}
