/**
 * Host room settings (`version: 1`) persistence and country-aware constraint
 * sanitization.
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type ConstraintId,
  DEFAULT_GAME_SETTINGS,
  type GameCountry,
  type GameSettings,
  isValidGameCountry,
  isValidResultsAutoAdvanceSec,
} from "@/types";
import { HOST_SETTINGS_STORAGE_KEY } from "../storageKeys";
import { getBrowserStorage, readStorageItem, removeStorageItem, writeStorageItem } from "./core";

const HOST_SETTINGS_STORAGE_VERSION = 1 as const;

interface StoredHostSettingsV1 {
  version: typeof HOST_SETTINGS_STORAGE_VERSION;
  settings: GameSettings;
}

function sanitizeHostSettings(
  raw: Record<string, unknown>,
  base: GameSettings = DEFAULT_GAME_SETTINGS,
  countryOverride?: GameCountry,
): GameSettings {
  const country = countryOverride
    ? countryOverride
    : isValidGameCountry(raw["country"])
      ? raw["country"]
      : base.country;
  const active = getCountryBootMeta(country).constraintSet;
  const own = (k: string): boolean => Object.hasOwn(raw, k);
  const bool = (k: string, d: boolean): boolean => (typeof raw[k] === "boolean" ? raw[k] : d);
  const rc = raw["roundsCount"];
  const rd = raw["roundDurationSec"];
  const cm = raw["constraintMode"];
  const bd = raw["botDifficulty"];
  const cd = raw["countdownSec"];

  const rawPool = own("customConstraintPool")
    ? raw["customConstraintPool"]
    : base.customConstraintPool;
  const pool: ConstraintId[] = [];
  if (Array.isArray(rawPool)) {
    for (const id of rawPool) {
      if (typeof id === "string" && active.has(id) && !pool.includes(id)) pool.push(id);
    }
  }

  const cid = own("customConstraintId") ? raw["customConstraintId"] : base.customConstraintId;
  const customConstraintId: ConstraintId =
    cid === "none"
      ? "none"
      : typeof cid === "string" && active.has(cid)
        ? cid
        : (pool[0] ?? DEFAULT_GAME_SETTINGS.customConstraintId);
  const autoAdv = own("resultsAutoAdvanceSec")
    ? isValidResultsAutoAdvanceSec(raw["resultsAutoAdvanceSec"])
      ? raw["resultsAutoAdvanceSec"]
      : undefined
    : base.resultsAutoAdvanceSec;

  const out: GameSettings = {
    country,
    roundsCount: rc === 3 || rc === 5 || rc === 7 ? rc : base.roundsCount,
    roundDurationSec: rd === 0 || rd === 20 || rd === 30 || rd === 45 ? rd : base.roundDurationSec,
    constraintMode:
      cm === "classic" || cm === "spicy" || cm === "none" || cm === "custom"
        ? cm
        : base.constraintMode,
    customConstraintId,
    botDifficulty: bd === "easy" || bd === "medium" || bd === "hard" ? bd : base.botDifficulty,
    hostPlays: bool("hostPlays", base.hostPlays),
    allowSpectators: bool(
      "allowSpectators",
      base.allowSpectators ?? DEFAULT_GAME_SETTINGS.allowSpectators ?? true,
    ),
    friendlyNicknames: bool(
      "friendlyNicknames",
      base.friendlyNicknames ?? DEFAULT_GAME_SETTINGS.friendlyNicknames ?? false,
    ),
    finalRoundMultiplier: bool(
      "finalRoundMultiplier",
      base.finalRoundMultiplier ?? DEFAULT_GAME_SETTINGS.finalRoundMultiplier ?? true,
    ),
    countdownSec:
      typeof cd === "number" && Number.isInteger(cd) && cd >= 0 && cd <= 10
        ? cd
        : base.countdownSec,
  };
  if (pool.length > 0) out.customConstraintPool = pool;
  if (autoAdv !== undefined) out.resultsAutoAdvanceSec = autoAdv;
  return out;
}

/**
 * Removes any persisted host room settings from `localStorage`.
 */
export function clearHostSettings(): void {
  removeStorageItem(getBrowserStorage("localStorage"), HOST_SETTINGS_STORAGE_KEY);
}

/**
 * Loads and validates persisted host room settings (`version: 1`) from `localStorage`.
 * Returns `null` when absent or storage is blocked. Clears storage and returns `null`
 * when the stored payload is corrupt or has an unsupported schema version.
 */
export function loadHostSettings(countryOverride?: GameCountry): GameSettings | null {
  const raw = readStorageItem(getBrowserStorage("localStorage"), HOST_SETTINGS_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      clearHostSettings();
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const rawSettings = obj["settings"];
    if (
      obj["version"] !== HOST_SETTINGS_STORAGE_VERSION ||
      typeof rawSettings !== "object" ||
      rawSettings === null ||
      Array.isArray(rawSettings)
    ) {
      clearHostSettings();
      return null;
    }
    return sanitizeHostSettings(
      rawSettings as Record<string, unknown>,
      DEFAULT_GAME_SETTINGS,
      countryOverride,
    );
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_host_settings",
      errorKind: classifyErrorKind(err),
    });
    clearHostSettings();
    return null;
  }
}

/**
 * Merges `patch` with any previously persisted host settings (or `DEFAULT_GAME_SETTINGS`),
 * validates every field, normalizes country-specific constraints, and persists to `localStorage`.
 */
export function saveHostSettings(patch: Partial<GameSettings>): boolean {
  const sanitized = sanitizeHostSettings(
    patch as Record<string, unknown>,
    loadHostSettings() ?? DEFAULT_GAME_SETTINGS,
  );
  const payload: StoredHostSettingsV1 = {
    version: HOST_SETTINGS_STORAGE_VERSION,
    settings: sanitized,
  };
  return writeStorageItem(
    getBrowserStorage("localStorage"),
    HOST_SETTINGS_STORAGE_KEY,
    JSON.stringify(payload),
  );
}
