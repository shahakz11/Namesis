/**
 * Host session creation (`createHostSession`) and saved host session resume (`resumeHostSession`).
 */

import { DAILY_ROUNDS_COUNT } from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import { generateSoloSeed, isValidSoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import { ensureRoomTeams } from "@/engine/teams";
import { t } from "@/i18n";
import type { HostTransport } from "@/network/hostTransport";
import { prefetchPeerConstructor } from "@/network/protocol";
import { loadHostSettings } from "@/network/storage/hostSettings";
import { loadPlayerProfile, savePlayerProfile } from "@/network/storage/profile";
import type { SavedHostSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type GameSettings,
  getOwnRecordValue,
  type PeerStatus,
  type RoomState,
  resolveGameCountry,
  resolveRoundDurationSec,
} from "@/types";
import { announcePolite } from "../announcer";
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
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
} from "../loaders/screenLoaders";
import {
  blockOfflinePartyAction,
  type LifecycleRuntimeState,
  resetHostSessionTransientState,
} from "./lifecycleRuntime";
import { buildSoloChallengeGameSettings } from "./soloChallengeHelpers";
import {
  type CreateHostSessionOptions,
  getDefaultHostNickname,
  hostPlayerIdFor,
  MAX_ROUND_EXTENSIONS,
  ROUND_EXTENSION_MS,
  type SessionHomeBridge,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface HostSessionManagerDeps {
  state: SessionState;
  runtime: LifecycleRuntimeState;
  services: Pick<
    SessionServices,
    "connectivity" | "sound" | "toastController" | "isDisposed" | "getActiveUiLocale"
  >;
  profile: Pick<
    SessionProfileBridge,
    | "getSelectedHomeCountry"
    | "getPreferredNickname"
    | "setPreferredNickname"
    | "getPendingRulePreset"
    | "clearPendingRulePreset"
    | "prefetchDeferredEnglishIfNeeded"
  >;
  home: Pick<SessionHomeBridge, "setHomeOffline">;
  database: {
    getSyncDb: (country?: GameCountry) => NameDatabase | null;
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
    getNamesDbLoadErrToast: () => string;
  };
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
  };
  persistence: {
    broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  };
  bots: {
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
  };
  rounds: {
    clearPodiumRecords: () => void;
    buildRankMap: (targetRoom: RoomState) => Map<string, number>;
    ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
    startRound: (targetRound?: number) => void;
    beginInputPhase: (expectedToken: number) => void;
    finalizeRound: (options?: {
      flushPendingBots?: boolean;
      allowRetry?: boolean;
    }) => Promise<void>;
  };
  router: {
    syncScreenView: () => void;
    showSessionLoadRecovery: (recoveryKey: string, onRetry: () => void) => void;
  };
  teardownTransports: () => void;
  leaveToHome: () => void;
  startDeferredHostTransport: (startTransport: (transport: HostTransport) => void) => void;
}

export function createHostSessionManager(deps: HostSessionManagerDeps) {
  const {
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
    teardownTransports,
    leaveToHome,
    startDeferredHostTransport,
  } = deps;
  const showToast = services.toastController.showToast;

  const createHostSession = (options: CreateHostSessionOptions): void => {
    if (!options.soloMode && blockOfflinePartyAction(services, home)) return;
    services.sound.unlock();
    teardownTransports();
    moderation.clearKickBlocklist();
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
      void database.ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_start",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(database.getNamesDbLoadErrToast());
        }
      });

      const savedHostSettings =
        !options.dailyChallenge && !options.soloChallenge && !preserved
          ? loadHostSettings(sessionCountry)
          : null;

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
          ? buildSoloChallengeGameSettings(options.soloChallenge, sessionCountry)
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
      resetHostSessionTransientState(state, rounds.clearPodiumRecords);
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
        rounds.ensureHostPlayer(newRoom, true, nick);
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
            rounds.startRound();
          } else {
            router.syncScreenView();
          }
        } else {
          const targetRoomCode = newRoom.code;
          if (!shouldAutoStartRound) {
            router.syncScreenView();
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
                rounds.startRound();
              } else {
                state.mountedView?.lobby?.patch(state.room, overlays.getEffectiveRoomPeerStatus());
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
        rounds.ensureHostPlayer(newRoom, true, preservedNick);
      } else if (newRoom.settings.hostPlays) {
        const persistedHostNick =
          profile.getPreferredNickname().trim().slice(0, 18) || getDefaultHostNickname();
        rounds.ensureHostPlayer(newRoom, true, persistedHostNick);
      } else {
        state.localPlayerId = null;
        state.hostNickname = getDefaultHostNickname();
      }

      lobbyScreenLoader.prefetch();
      startDeferredHostTransport((transport) => {
        transport.start(newRoom.code);
      });

      persistence.broadcastHostRoom({ immediateStorage: true });
      router.syncScreenView();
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

      const sessionGen = ++runtime.hostSessionGeneration;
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
      void database.ensureHostDb(initialSessionCountry).catch(() => {
        // benign-catch: best-effort Hop 1 DB preload; finishCreateHostSession attaches diagnostics & toast
      });
      void Promise.all([
        roomEngineLoader.load(),
        constraintsLoader.load(),
        needsDailyEngine ? dailyEngineLoader.load() : Promise.resolve(null),
      ]).then(
        ([roomEngineMod, _constraintsMod, dailyEngineMod]) => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          finishCreateHostSession(roomEngineMod, dailyEngineMod);
        },
        () => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          router.showSessionLoadRecovery("recovery:session:create", () => {
            createHostSession(options);
          });
        },
      );
    };

    const initialSessionCountry = resolveInitialSessionCountry();
    if (
      options.soloMode &&
      services.connectivity.isOffline() &&
      database.getSyncDb(initialSessionCountry) === null
    ) {
      const sessionGen = ++runtime.hostSessionGeneration;
      void database.ensureHostDb(initialSessionCountry).then(
        () => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          proceedCreateHostSession();
        },
        (err) => {
          if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: initialSessionCountry,
            errorKind: classifyErrorKind(err),
          });
          if (state.screen !== "home" || state.room !== null) {
            leaveToHome();
          }
          const msg = database.getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedCreateHostSession();
  };

  const resumeHostSession = (saved: SavedHostSession): void => {
    if (blockOfflinePartyAction(services, home)) return;
    services.sound.unlock();
    teardownTransports();

    const finishResumeHostSession = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      // Begin loading the restored room's country dataset in parallel
      void database.ensureHostDb(restoredRoom.settings.country).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: restoredRoom.settings.country,
          errorKind: classifyErrorKind(err),
        });
        if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
          showToast(database.getNamesDbLoadErrToast());
        }
      });
      moderation.clearKickBlocklist();

      state.role = "host";
      state.room = restoredRoom;
      state.screen = "room";
      state.isSoloSession = false;
      state.activeDailyChallenge = null;
      state.activeSoloChallenge = null;
      state.hasPersistedSoloDailyCheckpoint = false;
      state.restoredCheckpointOutcomes = [];
      resetHostSessionTransientState(state, rounds.clearPodiumRecords);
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
      state.previousRanks = rounds.buildRankMap(restoredRoom);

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
        timer.setRoundExtensionsUsed(0);
        state.pendingFlushBotsOnRetry = false;
        router.syncScreenView();
        void rounds.finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, timer.computeSyncedRemainingMs(restoredRoom));
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        timer.setRoundExtensionsUsed(0);
        persistence.broadcastHostRoom({ immediateStorage: true });
        router.syncScreenView();
        if (remainingMs <= 0) {
          rounds.beginInputPhase(restoredRoom.roundToken);
        } else {
          timer.startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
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
        timer.setRoundExtensionsUsed(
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
          persistence.broadcastHostRoom({ immediateStorage: true });
          router.syncScreenView();
          state.mountedView?.input?.updateTimer(remainingMs, totalMs);
          const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
          bots.scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
          return;
        }
        const remainingMs = Math.min(totalMs, timer.computeSyncedRemainingMs(restoredRoom));
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        persistence.broadcastHostRoom({ immediateStorage: true });
        router.syncScreenView();
        state.mountedView?.input?.focusInput();
        if (remainingMs <= 0) {
          void rounds.finalizeRound();
        } else {
          timer.startSyncedPhaseTimer("input", remainingMs, totalMs, restoredRoom.roundToken);
          const botWindowSec = Math.min(
            Math.ceil(totalMs / 1000),
            Math.max(2, Math.ceil(remainingMs / 1000)),
          );
          bots.scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        }
        return;
      }

      timer.setRoundExtensionsUsed(0);
      persistence.broadcastHostRoom({ immediateStorage: true });
      router.syncScreenView();
    };

    matchRecorderLoader.prefetch();
    if (roomEngineLoader.get() && constraintsLoader.get()) {
      finishResumeHostSession();
      return;
    }

    const sessionGen = ++runtime.hostSessionGeneration;
    hostTransportLoader.prefetch();
    hostTransportBridgeLoader.prefetch();
    prefetchPeerConstructor();
    void database.ensureHostDb(resolveGameCountry(saved.room.settings.country)).catch(() => {
      // benign-catch: best-effort Hop 1 DB preload; finishResumeHostSession attaches diagnostics & toast
    });
    void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
      () => {
        if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
        finishResumeHostSession();
      },
      () => {
        if (services.isDisposed() || sessionGen !== runtime.hostSessionGeneration) return;
        router.showSessionLoadRecovery("recovery:session:resume", () => {
          resumeHostSession(saved);
        });
      },
    );
  };

  return {
    createHostSession,
    resumeHostSession,
  };
}
