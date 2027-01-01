/**
 * Country name database caching, normalizer lookup, and nickname/bot relocalization.
 */

import { loadCountryNamesDataset } from "@/data/namesLoader";
import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesMeta";
import type { NameDatabase } from "@/engine/database";
import { t, tLocale } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  type RoomState,
  resolveGameCountry,
} from "@/types";
import { botsLoader, databaseLoader } from "../loaders/engineLoaders";
import { getDefaultHostNickname, type SessionServices, type SessionState } from "./types";

const DEFAULT_MAX_CACHED_DATABASES = 3;

interface DatabaseCacheDeps {
  state: Pick<SessionState, "room" | "role">;
  services: Pick<
    SessionServices,
    "connectivity" | "toastController" | "isDisposed" | "getActiveUiLocale"
  >;
  broadcastHostRoom: () => void;
  getSelectedHomeCountry?: () => GameCountry;
  maxCachedDatabases?: number;
}

export function createDatabaseCache(deps: DatabaseCacheDeps) {
  const { state, services, broadcastHostRoom, getSelectedHomeCountry } = deps;
  const maxCachedDatabases = Math.max(1, deps.maxCachedDatabases ?? DEFAULT_MAX_CACHED_DATABASES);
  const dbByCountry = new Map<GameCountry, NameDatabase>();
  const dbLoadPromises = new Map<GameCountry, Promise<NameDatabase>>();

  const getProtectedCountries = (incomingCountry?: GameCountry): Set<GameCountry> => {
    const protectedSet = new Set<GameCountry>();
    if (incomingCountry) {
      protectedSet.add(incomingCountry);
    }
    if (state.room?.settings.country) {
      protectedSet.add(resolveGameCountry(state.room.settings.country));
    }
    if (getSelectedHomeCountry) {
      protectedSet.add(getSelectedHomeCountry());
    }
    return protectedSet;
  };

  const evictLruIfNeeded = (incomingCountry?: GameCountry): void => {
    if (dbByCountry.size <= maxCachedDatabases) return;
    const protectedCountries = getProtectedCountries(incomingCountry);
    for (const candidateCountry of dbByCountry.keys()) {
      if (dbByCountry.size <= maxCachedDatabases) break;
      if (protectedCountries.has(candidateCountry)) continue;
      dbByCountry.delete(candidateCountry);
      dbLoadPromises.delete(candidateCountry);
    }
  };

  const cacheDb = (country: GameCountry, db: NameDatabase): void => {
    dbByCountry.delete(country);
    dbByCountry.set(country, db);
    evictLruIfNeeded(country);
  };

  const getSyncDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): NameDatabase | null => {
    const existing = dbByCountry.get(country);
    if (existing) {
      dbByCountry.delete(country);
      dbByCountry.set(country, existing);
      return existing;
    }
    const dbMod = databaseLoader.get();
    const cachedLoadedDb = dbMod?.getLoadedNameDatabase(country) ?? null;
    if (cachedLoadedDb) {
      cacheDb(country, cachedLoadedDb);
      return cachedLoadedDb;
    }
    const loadedRaw = getLoadedNamesDb(country) ?? getLoadedNamesTable(country);
    if (loadedRaw && dbMod) {
      const created = dbMod.createNameDatabase(loadedRaw, { preNormalized: true, country });
      cacheDb(country, created);
      return created;
    }
    return null;
  };

  const ensureHostDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): Promise<NameDatabase> => {
    const syncDb = getSyncDb(country);
    if (syncDb) {
      return Promise.resolve(syncDb);
    }
    const existingPromise = dbLoadPromises.get(country);
    if (existingPromise) {
      return existingPromise;
    }
    const loadForCountry = (dbMod: Awaited<ReturnType<typeof databaseLoader.load>>) =>
      dbMod.loadNameDatabaseForCountry(country);
    const cachedDbMod = databaseLoader.get();
    const loaderPromise = cachedDbMod
      ? loadForCountry(cachedDbMod)
      : Promise.all([databaseLoader.load(), loadCountryNamesDataset(country)]).then(([dbMod]) =>
          loadForCountry(dbMod),
        );
    const pending = loaderPromise
      .then((loaded) => {
        cacheDb(country, loaded);
        if (dbLoadPromises.get(country) === pending) {
          dbLoadPromises.delete(country);
        }
        return loaded;
      })
      .catch((err) => {
        if (dbLoadPromises.get(country) === pending) {
          dbLoadPromises.delete(country);
        }
        throw err;
      });
    dbLoadPromises.set(country, pending);
    return pending;
  };

  const getNamesDbLoadErrToast = (): string =>
    t(services.connectivity.isOffline() ? "app.namesDbOfflineErr" : "app.namesDbLoadErr");

  const getActiveCountry = (activeDb?: NameDatabase | null): GameCountry =>
    state.room?.settings.country ?? activeDb?.country ?? DEFAULT_COUNTRY_CODE;

  const getActiveNormalizer = (activeDb?: NameDatabase | null) => {
    const country = getActiveCountry(activeDb);
    const dbMod = databaseLoader.get();
    if (dbMod) {
      return dbMod.getCountryNormalizer(country);
    }
    return {
      country,
      normalize: (raw: string) => raw.trim(),
      toDedupeKey: (raw: string) => raw.trim().toLowerCase(),
    };
  };

  const relocalizeDefaultNickname = (value: string): string | null => {
    const trimmed = value.trim();
    if (
      trimmed === tLocale("he", "role.host") ||
      trimmed === tLocale("en", "role.host") ||
      trimmed === "Host"
    ) {
      return getDefaultHostNickname();
    }
    if (
      trimmed === tLocale("he", "app.defaultPlayerNick") ||
      trimmed === tLocale("en", "app.defaultPlayerNick") ||
      trimmed === "Player"
    ) {
      return t("app.defaultPlayerNick");
    }
    return null;
  };

  const syncStoredPlayerNicknames = (targetRoom: RoomState): void => {
    for (const results of Object.values(targetRoom.roundResults)) {
      if (!Array.isArray(results)) continue;
      for (const res of results) {
        const currentPlayer = getOwnRecordValue(targetRoom.players, res.playerId);
        if (currentPlayer && res.nickname !== currentPlayer.nickname) {
          res.nickname = currentPlayer.nickname;
        }
      }
    }

    const syncHighlight = (record: { playerId: string; nickname: string } | null): void => {
      if (!record) return;
      const currentPlayer = getOwnRecordValue(targetRoom.players, record.playerId);
      if (currentPlayer && record.nickname !== currentPlayer.nickname) {
        record.nickname = currentPlayer.nickname;
      }
    };

    syncHighlight(targetRoom.rarestOverall);
    syncHighlight(targetRoom.mostCommonOverall);
    syncHighlight(targetRoom.mostConsistentPlayer);
  };

  const relocalizeHostBots = (
    country: GameCountry,
    onAsyncApplied: () => void,
    failureStage: "country_relocalize" | "locale_relocalize",
  ): boolean => {
    if (!state.room) return false;
    const syncBots = botsLoader.get();
    if (syncBots) {
      state.room.players = syncBots.relocalizeBotsForCountry(
        state.room.players,
        country,
        services.getActiveUiLocale(),
      );
      return true;
    }
    if (Object.values(state.room.players).some((p) => p.isBot)) {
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
          if (!Object.values(state.room.players).some((p) => p.isBot)) {
            return;
          }
          state.room.players = botsMod.relocalizeBotsForCountry(
            state.room.players,
            state.room.settings.country,
            services.getActiveUiLocale(),
          );
          if (failureStage === "locale_relocalize") {
            syncStoredPlayerNicknames(state.room);
          }
          broadcastHostRoom();
          onAsyncApplied();
        })
        .catch((err) => {
          reportDiagnostic("ui.bots_load", err, {
            failureStage,
            ...(failureStage === "country_relocalize" ? { country } : {}),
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
          services.toastController.showToast(t("app.botsLoadErr"));
        });
    }
    return false;
  };

  const getDefaultDbCount = (): number | null =>
    dbByCountry.get(DEFAULT_COUNTRY_CODE)?.getCount() ?? null;

  const getCachedCountries = (): GameCountry[] => [...dbByCountry.keys()];

  return {
    getSyncDb,
    ensureHostDb,
    getNamesDbLoadErrToast,
    getActiveCountry,
    getActiveNormalizer,
    relocalizeDefaultNickname,
    syncStoredPlayerNicknames,
    relocalizeHostBots,
    getDefaultDbCount,
    getCachedCountries,
  };
}
