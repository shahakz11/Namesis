/**
 * Bot submission scheduling, pause/resume, fast-forward flushing, and bot room additions.
 */

import type { NameDatabase } from "@/engine/database";
import { ensureRoomTeams, pickSmallestTeamId } from "@/engine/teams";
import { t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  type GameCountry,
  getOwnRecordValue,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type RoomState,
  resolveGameCountry,
} from "@/types";
import { botsLoader, roomEngineLoader } from "../loaders/engineLoaders";
import type { SessionServices, SessionState } from "./types";

interface ScheduledBotSubmission {
  botId: string;
  guess: string;
  targetRound: number;
  expectedToken: number;
  roomCode: string;
  remainingDelayMs: number;
  scheduledAtPerfMs: number;
  handle: number | null;
}

interface BotSchedulerDeps {
  state: Pick<SessionState, "room" | "role" | "isSoloSession" | "mountedView">;
  services: Pick<SessionServices, "toastController" | "isDisposed" | "getActiveUiLocale">;
  getSyncDb: (country?: GameCountry) => NameDatabase | null;
  ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
  getNamesDbLoadErrToast: () => string;
  getActiveNormalizer: (activeDb?: NameDatabase | null) => {
    country: GameCountry;
    normalize: (raw: string) => string;
    toDedupeKey: (raw: string) => string;
  };
  getEffectiveRoomPeerStatus: () => PeerStatus;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
  recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
}

export function createBotScheduler(deps: BotSchedulerDeps) {
  const {
    state,
    services,
    getSyncDb,
    ensureHostDb,
    getNamesDbLoadErrToast,
    getActiveNormalizer,
    getEffectiveRoomPeerStatus,
    playCue,
    broadcastHostRoom,
    recordHostSubmission,
  } = deps;
  const showToast = services.toastController.showToast;

  let scheduledBotSubmissions: ScheduledBotSubmission[] = [];
  const pendingBotGuesses = new Map<string, string>();
  let pendingBotGuessesRound = -1;
  let pendingBotGuessesToken = -1;
  let botsFastForwarding = false;

  const clearBotTimeouts = (): void => {
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
      }
    }
    scheduledBotSubmissions = [];
  };

  const pauseBotTimeouts = (): void => {
    const now = performance.now();
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
        const elapsed = Math.max(0, now - entry.scheduledAtPerfMs);
        entry.remainingDelayMs = Math.max(0, entry.remainingDelayMs - elapsed);
      }
    }
  };

  const clearPendingBotGuesses = (): void => {
    pendingBotGuesses.clear();
    pendingBotGuessesRound = -1;
    pendingBotGuessesToken = -1;
    botsFastForwarding = false;
  };

  const deletePendingBotGuess = (playerId: string): void => {
    pendingBotGuesses.delete(playerId);
  };

  const isBotsFastForwarding = (): boolean => botsFastForwarding;

  const scheduleBotEntry = (entry: ScheduledBotSubmission): void => {
    entry.scheduledAtPerfMs = performance.now();
    entry.handle = window.setTimeout(
      () => {
        entry.handle = null;
        scheduledBotSubmissions = scheduledBotSubmissions.filter((item) => item !== entry);
        if (
          services.isDisposed() ||
          !state.room ||
          state.role !== "host" ||
          state.room.code !== entry.roomCode ||
          state.room.phase !== "input" ||
          state.room.isPaused ||
          state.room.round !== entry.targetRound ||
          state.room.roundToken !== entry.expectedToken ||
          state.room.isFinalizingRound
        ) {
          return;
        }
        recordHostSubmission(entry.botId, entry.targetRound, entry.guess);
      },
      Math.max(0, entry.remainingDelayMs),
    );
  };

  const enqueueBotSubmission = (
    botId: string,
    guess: string,
    targetRound: number,
    expectedToken: number,
    roomCode: string,
    remainingDelayMs: number,
  ): void => {
    const entry: ScheduledBotSubmission = {
      botId,
      guess,
      targetRound,
      expectedToken,
      roomCode,
      remainingDelayMs,
      scheduledAtPerfMs: performance.now(),
      handle: null,
    };
    scheduledBotSubmissions.push(entry);
    if (state.room && !state.room.isPaused) {
      scheduleBotEntry(entry);
    }
  };

  const resumeBotTimeouts = (): void => {
    if (!state.room || state.role !== "host" || state.room.phase !== "input" || state.room.isPaused)
      return;
    const remainingEntries: ScheduledBotSubmission[] = [];
    for (const entry of scheduledBotSubmissions) {
      if (
        entry.roomCode !== state.room.code ||
        entry.targetRound !== state.room.round ||
        entry.expectedToken !== state.room.roundToken ||
        !state.room.players[entry.botId] ||
        state.room.submissions[entry.targetRound]?.[entry.botId]
      ) {
        continue;
      }
      remainingEntries.push(entry);
    }
    scheduledBotSubmissions = remainingEntries;
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle === null) {
        scheduleBotEntry(entry);
      }
    }
  };

  const isAllActiveSubmitted = (targetRoom: RoomState): boolean => {
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      return roomEngine.areAllActiveSubmitted(targetRoom);
    }
    const connected = Object.values(targetRoom.players).filter(
      (p) => !p.joinedMidRound && p.connected,
    );
    const connectedHumans = connected.filter((p) => !p.isBot);
    if (connectedHumans.length > 0 && connectedHumans.every((p) => p.isAfkBenched === true)) {
      return false;
    }
    const active = connected.filter((p) => !p.isAfkBenched);
    if (active.length === 0) return false;
    const subs = targetRoom.submissions[targetRoom.round] ?? {};
    return active.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
  };

  const areAllActiveHumansSubmitted = (targetRoom: RoomState): boolean => {
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      return roomEngine.areAllActiveHumansSubmitted(targetRoom);
    }
    const activeHumans = Object.values(targetRoom.players).filter(
      (p) => !p.isBot && !p.joinedMidRound && p.connected && !p.isAfkBenched,
    );
    if (activeHumans.length === 0) return false;
    const subs = targetRoom.submissions[targetRoom.round] ?? {};
    return activeHumans.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
  };

  const fastForwardPendingBots = (): void => {
    if (
      services.isDisposed() ||
      !state.room ||
      state.role !== "host" ||
      state.room.phase !== "input" ||
      state.room.isPaused ||
      state.room.isFinalizingRound ||
      botsFastForwarding
    ) {
      return;
    }
    if (
      state.room.round !== pendingBotGuessesRound ||
      state.room.roundToken !== pendingBotGuessesToken
    ) {
      return;
    }
    if (!areAllActiveHumansSubmitted(state.room)) return;

    const roomCode = state.room.code;
    const targetRound = state.room.round;
    const expectedToken = state.room.roundToken;
    const roundSubs = state.room.submissions[targetRound] ?? {};
    const pendingBots = Object.values(state.room.players).filter(
      (p) =>
        p.isBot &&
        !p.joinedMidRound &&
        !getOwnRecordValue(roundSubs, p.id) &&
        pendingBotGuesses.has(p.id),
    );
    if (pendingBots.length === 0) return;

    botsFastForwarding = true;
    clearBotTimeouts();

    const stepMs =
      pendingBots.length > 1 ? Math.min(90, Math.floor(260 / (pendingBots.length - 1))) : 0;

    pendingBots.forEach((bot, idx) => {
      const guess = pendingBotGuesses.get(bot.id);
      if (!guess) return;
      const delayMs = 80 + idx * stepMs;
      enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
    });
  };

  const scheduleBotSubmissions = (expectedToken: number, overrideDurationSec?: number): void => {
    clearBotTimeouts();
    clearPendingBotGuesses();
    if (!state.room || state.role !== "host") return;

    const roomCode = state.room.code;
    const targetRound = state.room.round;
    pendingBotGuessesRound = targetRound;
    pendingBotGuessesToken = expectedToken;
    botsFastForwarding = false;

    const existingRoundSubs = state.room.submissions[targetRound] ?? {};
    const bots = Object.values(state.room.players).filter(
      (p) => p.isBot && !p.joinedMidRound && !getOwnRecordValue(existingRoundSubs, p.id),
    );
    if (bots.length === 0) return;
    const rawDurationSec = overrideDurationSec ?? state.room.settings.roundDurationSec;
    const effectiveDurationSec = rawDurationSec > 0 ? rawDurationSec : 20;

    const scheduleWithDb = (
      activeDb: NameDatabase,
      botsMod: typeof import("@/engine/bots"),
    ): void => {
      if (
        services.isDisposed() ||
        !state.room ||
        state.role !== "host" ||
        state.room.code !== roomCode ||
        state.room.phase !== "input" ||
        state.room.round !== targetRound ||
        state.room.roundToken !== expectedToken ||
        state.room.isFinalizingRound
      ) {
        return;
      }

      const normalizer = getActiveNormalizer(activeDb);
      const currentRoundSubs = state.room.submissions[targetRound] ?? {};
      const alreadyPicked = new Set<string>(
        Object.values(currentRoundSubs).map((s) => normalizer.toDedupeKey(s.normalizedName)),
      );
      bots.forEach((bot, idx) => {
        if (!state.room || getOwnRecordValue(currentRoundSubs, bot.id)) return;
        const guess = botsMod.pickBotGuess(
          state.room.constraint,
          bot.botDifficulty ?? state.room.settings.botDifficulty,
          activeDb,
          alreadyPicked,
          undefined,
          normalizer.country,
        );
        alreadyPicked.add(normalizer.toDedupeKey(guess));
        pendingBotGuesses.set(bot.id, guess);

        const delayMs = botsMod.computeBotDelayMs(effectiveDurationSec, idx, bots.length);
        enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
      });

      if (state.room && !state.room.isPaused && areAllActiveHumansSubmitted(state.room)) {
        fastForwardPendingBots();
      }
    };

    const activeCountry = resolveGameCountry(state.room.settings.country);
    const syncDb = getSyncDb(activeCountry);
    const syncBots = botsLoader.get();
    if (syncDb && syncBots) {
      scheduleWithDb(syncDb, syncBots);
      return;
    }

    void Promise.all([ensureHostDb(activeCountry), botsLoader.load()])
      .then(([loadedDb, botsMod]) => {
        scheduleWithDb(loadedDb, botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "country_preload",
          country: resolveGameCountry(state.room?.settings.country),
          errorKind: classifyErrorKind(err),
        });
        if (
          !services.isDisposed() &&
          state.room &&
          state.role === "host" &&
          state.room.code === roomCode
        ) {
          showToast(getNamesDbLoadErrToast());
        }
      });
  };

  const flushPendingBotGuesses = (
    activeDb?: NameDatabase | null,
    allowDuringFinalizing = false,
  ): void => {
    if (!state.room || state.role !== "host") return;
    if (!allowDuringFinalizing && (state.room.phase !== "input" || state.room.isFinalizingRound)) {
      return;
    }
    const botsMod = botsLoader.get();
    if (!botsMod) return;
    const resolvedDb = activeDb ?? getSyncDb(resolveGameCountry(state.room.settings.country));
    botsMod.flushPendingBotGuessesForRoom(
      state.room,
      pendingBotGuesses,
      state.room.round === pendingBotGuessesRound &&
        state.room.roundToken === pendingBotGuessesToken,
      resolvedDb,
      getActiveNormalizer(resolvedDb),
    );
  };

  const addBotsToRoom = (count: number): void => {
    if (!state.room || state.role !== "host") return;
    const applyAddBots = (botsMod: typeof import("@/engine/bots")): void => {
      if (!state.room || state.role !== "host") return;
      if (state.room.settings.teamMode === true) {
        ensureRoomTeams(state.room, services.getActiveUiLocale());
      }
      let added = 0;
      let hitRoomCap = false;
      for (let i = 0; i < count; i += 1) {
        const botCount = Object.values(state.room.players).filter((p) => p.isBot).length;
        if (botCount >= 6) break;
        if (Object.keys(state.room.players).length >= MAX_PLAYERS_PER_ROOM) {
          hitRoomCap = true;
          break;
        }
        const bot = botsMod.createBotPlayer(
          state.room.players,
          state.room.settings.botDifficulty,
          false,
          state.room.settings.country,
          services.getActiveUiLocale(),
        );
        if (!bot) break;
        if (state.room.settings.teamMode === true) {
          bot.teamId = pickSmallestTeamId(state.room);
        }
        state.room.players[bot.id] = bot;
        added += 1;
      }
      if (added > 0) {
        playCue("join");
        broadcastHostRoom();
        state.mountedView?.lobby?.patch(state.room, getEffectiveRoomPeerStatus());
      } else if (hitRoomCap) {
        showToast(t("app.roomFullMax", { max: MAX_PLAYERS_PER_ROOM }));
      } else {
        showToast(state.isSoloSession ? t("app.maxBotsSolo") : t("app.maxBotsParty"));
      }
    };
    const syncBots = botsLoader.get();
    if (syncBots) {
      applyAddBots(syncBots);
      return;
    }
    const targetRoomCode = state.room.code;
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
        applyAddBots(botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.bots_load", err, {
          failureStage: "bots_load",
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
        showToast(t("app.botsLoadErr"));
      });
  };

  return {
    clearBotTimeouts,
    pauseBotTimeouts,
    resumeBotTimeouts,
    clearPendingBotGuesses,
    deletePendingBotGuess,
    isBotsFastForwarding,
    isAllActiveSubmitted,
    areAllActiveHumansSubmitted,
    scheduleBotSubmissions,
    fastForwardPendingBots,
    flushPendingBotGuesses,
    addBotsToRoom,
  };
}
