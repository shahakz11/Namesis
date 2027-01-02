/**
 * 100% client-side stats backup, compact versioned transfer code (`NMS1-`),
 * JSON export/import, schema sanitization, and deterministic Merge / Replace
 * persistence across all supported countries (`IL` and `US`).
 *
 * Explicitly includes only persistent player data:
 * - Daily Challenge state (`DAILY_CHALLENGE_STORAGE_KEY:<country>`)
 * - Solo career stats (`SOLO_CAREER_STATS_STORAGE_KEY:<country>`)
 * - Player profile & avatar (`PLAYER_PROFILE_STORAGE_KEY`, `PLAYER_AVATAR_STORAGE_KEY`, `SOLO_NICKNAME_STORAGE_KEY`)
 * - Custom rule presets (`CUSTOM_RULE_PRESETS_STORAGE_KEY:<country>`)
 *
 * Explicitly excludes ephemeral room sessions (`PLAYER_SESSION_STORAGE_KEY`,
 * `HOST_SESSION_STORAGE_KEY`) and dismissal cooldown keys.
 */

import { getPreviousDateKey } from "@/engine/dailyDate";
import { getBrowserStorage, removeStorageItem, writeStorageItem } from "@/network/storage/core";
import {
  createEmptyDailyChallengeStorage,
  type DailyChallengeResult,
  type DailyChallengeStorage,
  loadDailyChallengeState,
  parseDailyChallengeStorage,
  pruneDailyHistory,
} from "@/network/storage/dailyHistory";
import {
  loadPlayerProfile,
  type PlayerProfile,
  parseAvatarObject,
  sanitizeProfileNickname,
  savePlayerProfileWithStatus,
} from "@/network/storage/profile";
import {
  loadSoloCareerStats,
  parseSoloCareerStats,
  type SoloCareerStats,
} from "@/network/storage/soloStats";
import { GAME_COUNTRIES, type GameCountry, type PlayerAvatar } from "@/types";
import { saveDailyChallengeState, saveSoloCareerStats } from "./matchRecorder";
import {
  loadRulePresets,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  parseStoredRulePresets,
  type SavedRulePreset,
} from "./rulePresets";
import {
  getCustomRulePresetsStorageKey,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
} from "./storageKeys";
import { mergeStreakFreezeInventory } from "./streakFreezeMerge";

export const STATS_BACKUP_FORMAT = "namesis-backup" as const;
export const STATS_BACKUP_VERSION = 1 as const;
export const BACKUP_TRANSFER_CODE_PREFIX = "NMS1-" as const;

/** Hard cap (512 KB) on decoded backup JSON bytes to prevent memory exhaustion or quota DoS. */
export const MAX_BACKUP_PAYLOAD_BYTES = 512 * 1024;

/** Maximum accepted raw base64url character count (generous upper bound for 512 KB raw payload). */
const MAX_TRANSFER_CODE_CHARS = Math.ceil((MAX_BACKUP_PAYLOAD_BYTES * 4) / 3) + 64;

const CODEC_RAW_UTF8 = 0x00;
const CODEC_DEFLATE_RAW = 0x01;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export type BackupRestoreMode = "merge" | "replace";

export type BackupErrorCode =
  | "empty_input"
  | "invalid_prefix"
  | "invalid_code"
  | "payload_too_large"
  | "invalid_json"
  | "unsupported_version"
  | "invalid_format";

interface CountryBackupData {
  daily: DailyChallengeStorage | null;
  solo: SoloCareerStats | null;
  presets: SavedRulePreset[];
}

export interface StatsBackupEnvelopeV1 {
  format: typeof STATS_BACKUP_FORMAT;
  version: typeof STATS_BACKUP_VERSION;
  exportedAt: number;
  profile: PlayerProfile | null;
  countries: Record<GameCountry, CountryBackupData>;
}

export interface StatsBackupSummary {
  dailyCompletedCount: number;
  bestDailyStreak: number;
  soloGamesPlayed: number;
  presetsCount: number;
  hasProfile: boolean;
  countriesWithData: GameCountry[];
}

type ParseBackupResult =
  | {
      ok: true;
      envelope: StatsBackupEnvelopeV1;
      summary: StatsBackupSummary;
    }
  | {
      ok: false;
      errorCode: BackupErrorCode;
    };

export type ApplyBackupStatus = "restored" | "partial" | "failed";

type ApplyBackupFailureReason = "storage_unavailable" | "quota_exceeded" | null;

interface ApplyBackupResult {
  ok: boolean;
  status: ApplyBackupStatus;
  failureReason: ApplyBackupFailureReason;
  attemptedWrites: number;
  persistedWrites: number;
  quotaWarning: boolean;
  summary: StatsBackupSummary;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function hasAnyDailyData(daily: DailyChallengeStorage): boolean {
  return (
    Object.keys(daily.history).length > 0 ||
    daily.currentStreak > 0 ||
    daily.bestStreak > 0 ||
    daily.lastCompletedDateKey !== null ||
    daily.streakFreezes > 0 ||
    daily.streakFreezeProgress > 0 ||
    daily.frozenDateKeys.length > 0
  );
}

function sanitizeProfileRecord(raw: unknown): PlayerProfile | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const nickname = sanitizeProfileNickname(obj["nickname"]);
  const avatar: PlayerAvatar | null =
    obj["avatar"] === null || obj["avatar"] === undefined ? null : parseAvatarObject(obj["avatar"]);
  if (nickname === null && avatar === null) {
    return null;
  }
  return { nickname, avatar };
}

/**
 * Collects all persistent player stats, profile/avatar, and custom rule presets across
 * all supported countries (`IL` and `US`) into a versioned backup envelope.
 * Ephemeral session keys and dismissal cooldowns are intentionally omitted.
 */
export function collectLocalStatsBackup(now: number = Date.now()): StatsBackupEnvelopeV1 {
  const safeNow = Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  const profile = loadPlayerProfile();
  const normalizedProfile: PlayerProfile | null =
    profile.nickname !== null || profile.avatar !== null ? profile : null;

  const countries = {} as Record<GameCountry, CountryBackupData>;
  for (const country of GAME_COUNTRIES) {
    const daily = loadDailyChallengeState(safeNow, country);
    const solo = loadSoloCareerStats(country);
    const presets = loadRulePresets(country);
    countries[country] = {
      daily: hasAnyDailyData(daily) ? daily : null,
      solo: solo && solo.gamesPlayed > 0 ? solo : solo,
      presets,
    };
  }

  return {
    format: STATS_BACKUP_FORMAT,
    version: STATS_BACKUP_VERSION,
    exportedAt: safeNow,
    profile: normalizedProfile,
    countries,
  };
}

/**
 * Computes human-readable summary counts for the pre-import preview card.
 */
export function summarizeBackupEnvelope(envelope: StatsBackupEnvelopeV1): StatsBackupSummary {
  let dailyCompletedCount = 0;
  let bestDailyStreak = 0;
  let soloGamesPlayed = 0;
  let presetsCount = 0;
  const countriesWithData: GameCountry[] = [];

  for (const country of GAME_COUNTRIES) {
    const entry = envelope.countries[country];
    if (!entry) continue;
    const countryDailyCount = entry.daily ? Object.keys(entry.daily.history).length : 0;
    const countryBestStreak = entry.daily
      ? Math.max(entry.daily.bestStreak, entry.daily.currentStreak)
      : 0;
    const countrySoloGames = entry.solo ? entry.solo.gamesPlayed : 0;
    const countryPresetsCount = entry.presets.length;

    dailyCompletedCount += countryDailyCount;
    bestDailyStreak = Math.max(bestDailyStreak, countryBestStreak);
    soloGamesPlayed += countrySoloGames;
    presetsCount += countryPresetsCount;

    if (
      countryDailyCount > 0 ||
      countryBestStreak > 0 ||
      countrySoloGames > 0 ||
      countryPresetsCount > 0
    ) {
      countriesWithData.push(country);
    }
  }

  const hasProfile = Boolean(
    envelope.profile && (envelope.profile.nickname !== null || envelope.profile.avatar !== null),
  );

  return {
    dailyCompletedCount,
    bestDailyStreak,
    soloGamesPlayed,
    presetsCount,
    hasProfile,
    countriesWithData,
  };
}

/**
 * Validates and sanitizes an untrusted backup JSON string without mutating `localStorage`.
 * Reuses `parseDailyChallengeStorage`, `parseSoloCareerStats`, and `parseStoredRulePresets`.
 */
export function parseBackupEnvelope(rawJson: string): ParseBackupResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, errorCode: "empty_input" };
  }

  const byteLength = textEncoder.encode(trimmed).byteLength;
  if (byteLength > MAX_BACKUP_PAYLOAD_BYTES) {
    return { ok: false, errorCode: "payload_too_large" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // benign-catch: untrusted user input may not be valid JSON
    return { ok: false, errorCode: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, errorCode: "invalid_format" };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj["format"] !== STATS_BACKUP_FORMAT) {
    return { ok: false, errorCode: "invalid_format" };
  }

  if (obj["version"] !== STATS_BACKUP_VERSION) {
    return { ok: false, errorCode: "unsupported_version" };
  }

  const rawCountries = obj["countries"];
  if (!rawCountries || typeof rawCountries !== "object" || Array.isArray(rawCountries)) {
    return { ok: false, errorCode: "invalid_format" };
  }

  const rawExportedAt = obj["exportedAt"];
  const exportedAt =
    typeof rawExportedAt === "number" &&
    Number.isFinite(rawExportedAt) &&
    Number.isInteger(rawExportedAt) &&
    rawExportedAt >= 0
      ? rawExportedAt
      : Date.now();

  const profile = sanitizeProfileRecord(obj["profile"]);
  const countriesObj = rawCountries as Record<string, unknown>;
  const countries = {} as Record<GameCountry, CountryBackupData>;

  for (const country of GAME_COUNTRIES) {
    const rawCountry = Object.hasOwn(countriesObj, country) ? countriesObj[country] : null;
    if (rawCountry === null || rawCountry === undefined) {
      countries[country] = { daily: null, solo: null, presets: [] };
      continue;
    }
    if (typeof rawCountry !== "object" || Array.isArray(rawCountry)) {
      return { ok: false, errorCode: "invalid_format" };
    }
    const cObj = rawCountry as Record<string, unknown>;

    let daily: DailyChallengeStorage | null = null;
    if (cObj["daily"] !== null && cObj["daily"] !== undefined) {
      const sanitizedDaily = parseDailyChallengeStorage(JSON.stringify(cObj["daily"]));
      if (!sanitizedDaily) {
        return { ok: false, errorCode: "invalid_format" };
      }
      daily = sanitizedDaily;
    }

    let solo: SoloCareerStats | null = null;
    if (cObj["solo"] !== null && cObj["solo"] !== undefined) {
      const sanitizedSolo = parseSoloCareerStats(JSON.stringify(cObj["solo"]));
      if (!sanitizedSolo) {
        return { ok: false, errorCode: "invalid_format" };
      }
      solo = sanitizedSolo;
    }

    let presets: SavedRulePreset[] = [];
    if (cObj["presets"] !== null && cObj["presets"] !== undefined) {
      if (!Array.isArray(cObj["presets"])) {
        return { ok: false, errorCode: "invalid_format" };
      }
      presets = parseStoredRulePresets(JSON.stringify(cObj["presets"]), country);
    }

    countries[country] = { daily, solo, presets };
  }

  const envelope: StatsBackupEnvelopeV1 = {
    format: STATS_BACKUP_FORMAT,
    version: STATS_BACKUP_VERSION,
    exportedAt,
    profile,
    countries,
  };

  return {
    ok: true,
    envelope,
    summary: summarizeBackupEnvelope(envelope),
  };
}

/**
 * Serializes a backup envelope as formatted JSON suitable for `.json` file download.
 */
export function serializeBackupJson(envelope: StatsBackupEnvelopeV1): string {
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

/**
 * Parses and validates an imported `.json` backup file string.
 */
export function parseBackupJson(rawText: string): ParseBackupResult {
  return parseBackupEnvelope(rawText);
}

/* -------------------------------------------------------------------------- */
/* URL-Safe Base64 & Stream Compression Helpers                               */
/* -------------------------------------------------------------------------- */

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!input || !BASE64URL_PATTERN.test(input)) {
    return null;
  }
  const remainder = input.length % 4;
  if (remainder === 1) {
    return null;
  }
  const padded = remainder === 0 ? input : `${input}${"=".repeat(4 - remainder)}`;
  const standard = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(standard);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    // benign-catch: malformed base64 input from user clipboard
    return null;
  }
}

async function compressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") {
    return null;
  }
  try {
    const stream = new CompressionStream("deflate-raw");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    const writePromise = (async () => {
      await writer.write(bytes as unknown as BufferSource);
      await writer.close();
    })();

    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    const readPromise = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalLength += value.byteLength;
        }
      }
    })();

    await Promise.all([writePromise, readPromise]);

    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } catch {
    // benign-catch: fall back to raw UTF-8 encoding if CompressionStream fails
    return null;
  }
}

async function decompressDeflateRawBounded(
  bytes: Uint8Array,
  maxBytes: number,
): Promise<
  { ok: true; bytes: Uint8Array } | { ok: false; errorCode: "payload_too_large" | "invalid_code" }
> {
  if (typeof DecompressionStream === "undefined") {
    return { ok: false, errorCode: "invalid_code" };
  }
  try {
    const stream = new DecompressionStream("deflate-raw");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    let tooLarge = false;
    const chunks: Uint8Array[] = [];
    let totalLength = 0;

    const writePromise = (async () => {
      try {
        await writer.write(bytes as unknown as BufferSource);
        await writer.close();
      } catch {
        // benign-catch: stream may be aborted when size limit is exceeded or data is corrupt
      }
    })();

    const readPromise = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalLength += value.byteLength;
          if (totalLength > maxBytes) {
            tooLarge = true;
            await reader.cancel().catch(() => {
              // benign-catch: ignore cancel errors on aborted decompression stream
            });
            return;
          }
          chunks.push(value);
        }
      }
    })();

    await Promise.all([writePromise, readPromise]);

    if (tooLarge) {
      return { ok: false, errorCode: "payload_too_large" };
    }

    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: result };
  } catch {
    // benign-catch: truncated or corrupted deflate-raw payload
    return { ok: false, errorCode: "invalid_code" };
  }
}

/**
 * Encodes a backup envelope into a compact, copyable versioned transfer code (`NMS1-...`).
 */
export async function encodeTransferCode(envelope: StatsBackupEnvelopeV1): Promise<string> {
  const jsonBytes = textEncoder.encode(JSON.stringify(envelope));
  if (jsonBytes.byteLength > MAX_BACKUP_PAYLOAD_BYTES) {
    throw new Error("Backup payload exceeds maximum size");
  }

  const compressed = await compressDeflateRaw(jsonBytes);
  const useCompressed = compressed !== null && compressed.byteLength < jsonBytes.byteLength;
  const body = useCompressed ? compressed : jsonBytes;
  const framed = new Uint8Array(1 + body.byteLength);
  framed[0] = useCompressed ? CODEC_DEFLATE_RAW : CODEC_RAW_UTF8;
  framed.set(body, 1);

  return `${BACKUP_TRANSFER_CODE_PREFIX}${bytesToBase64Url(framed)}`;
}

/**
 * Decodes, decompresses (with a hard 512 KB cap), and validates a versioned transfer code.
 */
export async function decodeTransferCode(rawCode: string): Promise<ParseBackupResult> {
  const normalized = rawCode.replace(/\s+/g, "");
  if (!normalized) {
    return { ok: false, errorCode: "empty_input" };
  }

  if (!normalized.startsWith(BACKUP_TRANSFER_CODE_PREFIX)) {
    const versionPrefixMatch = /^NMS(\d+)-/.exec(normalized);
    if (versionPrefixMatch) {
      return { ok: false, errorCode: "unsupported_version" };
    }
    return { ok: false, errorCode: "invalid_prefix" };
  }

  if (normalized.length > MAX_TRANSFER_CODE_CHARS) {
    return { ok: false, errorCode: "payload_too_large" };
  }

  const payloadPart = normalized.slice(BACKUP_TRANSFER_CODE_PREFIX.length);
  const framed = base64UrlToBytes(payloadPart);
  if (!framed || framed.byteLength < 2) {
    return { ok: false, errorCode: "invalid_code" };
  }

  const codec = framed[0];
  const body = framed.subarray(1);

  let jsonBytes: Uint8Array;
  if (codec === CODEC_DEFLATE_RAW) {
    const decompressed = await decompressDeflateRawBounded(body, MAX_BACKUP_PAYLOAD_BYTES);
    if (!decompressed.ok) {
      return { ok: false, errorCode: decompressed.errorCode };
    }
    jsonBytes = decompressed.bytes;
  } else if (codec === CODEC_RAW_UTF8) {
    if (body.byteLength > MAX_BACKUP_PAYLOAD_BYTES) {
      return { ok: false, errorCode: "payload_too_large" };
    }
    jsonBytes = body;
  } else {
    return { ok: false, errorCode: "unsupported_version" };
  }

  let jsonText: string;
  try {
    jsonText = textDecoder.decode(jsonBytes);
  } catch {
    // benign-catch: invalid UTF-8 bytes in tampered transfer code
    return { ok: false, errorCode: "invalid_code" };
  }

  return parseBackupEnvelope(jsonText);
}

/* -------------------------------------------------------------------------- */
/* Deterministic Merge Logic                                                  */
/* -------------------------------------------------------------------------- */

function pickBetterDailyResult(
  a: DailyChallengeResult,
  b: DailyChallengeResult,
): DailyChallengeResult {
  if (b.score !== a.score) {
    return b.score > a.score ? b : a;
  }
  const aHasDetails = Boolean(a.roundDetails && a.roundDetails.length > 0);
  const bHasDetails = Boolean(b.roundDetails && b.roundDetails.length > 0);
  if (aHasDetails !== bHasDetails) {
    return bHasDetails ? b : a;
  }
  if (b.rank !== a.rank) {
    return b.rank < a.rank ? b : a;
  }
  return b.completedAt > a.completedAt ? b : a;
}

/**
 * Recalculates `currentStreak`, `bestStreak`, and `lastCompletedDateKey` from completed `history`
 * date keys, treating any date in `frozenDateKeys` as a valid 1-day bridge without adding +1.
 */
export function recalculateDailyStreaksFromHistory(
  history: Record<string, DailyChallengeResult>,
  frozenDateKeys: readonly string[] = [],
): {
  currentStreak: number;
  bestStreak: number;
  lastCompletedDateKey: string | null;
} {
  const dateKeys = Object.keys(history).sort();
  if (dateKeys.length === 0) {
    return { currentStreak: 0, bestStreak: 0, lastCompletedDateKey: null };
  }
  const frozenSet = frozenDateKeys.length > 0 ? new Set(frozenDateKeys) : null;
  let run = 1;
  let bestStreak = 1;
  for (let i = 1; i < dateKeys.length; i += 1) {
    const prevKey = dateKeys[i - 1];
    const currKey = dateKeys[i];
    const prevOfCurr = currKey ? getPreviousDateKey(currKey) : null;
    const isBridged =
      prevKey !== undefined &&
      prevOfCurr !== null &&
      (prevOfCurr === prevKey ||
        Boolean(frozenSet?.has(prevOfCurr) && getPreviousDateKey(prevOfCurr) === prevKey));
    run = isBridged ? run + 1 : 1;
    if (run > bestStreak) bestStreak = run;
  }
  return {
    currentStreak: run,
    bestStreak,
    lastCompletedDateKey: dateKeys[dateKeys.length - 1] ?? null,
  };
}

/**
 * Deterministically merges two Daily Challenge storage records (history union, frozenDateKeys union,
 * recalculated streaks with freeze bridges, and higher valid freeze balance capped at 2).
 */
export function mergeDailyChallengeStates(
  local: DailyChallengeStorage | null,
  incoming: DailyChallengeStorage | null,
  now: number = Date.now(),
): DailyChallengeStorage {
  const safeNow = Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  if (!local && !incoming) return createEmptyDailyChallengeStorage(safeNow);
  if (!incoming) return local ?? createEmptyDailyChallengeStorage(safeNow);
  if (!local) {
    const freezes = mergeStreakFreezeInventory(incoming);
    const streaks = recalculateDailyStreaksFromHistory(incoming.history, freezes.frozenDateKeys);
    return {
      version: 1,
      currentStreak: streaks.currentStreak,
      bestStreak: Math.max(streaks.bestStreak, incoming.bestStreak),
      lastCompletedDateKey: streaks.lastCompletedDateKey ?? incoming.lastCompletedDateKey,
      ...freezes,
      history: pruneDailyHistory(incoming.history),
      updatedAt: Math.max(incoming.updatedAt, safeNow),
    };
  }

  const mergedHistory: Record<string, DailyChallengeResult> = { ...local.history };
  for (const [dateKey, incomingEntry] of Object.entries(incoming.history)) {
    const existing = Object.hasOwn(mergedHistory, dateKey) ? mergedHistory[dateKey] : undefined;
    mergedHistory[dateKey] = existing
      ? pickBetterDailyResult(existing, incomingEntry)
      : incomingEntry;
  }

  const prunedHistory = pruneDailyHistory(mergedHistory);
  const freezes = mergeStreakFreezeInventory(local, incoming);
  const streaks = recalculateDailyStreaksFromHistory(prunedHistory, freezes.frozenDateKeys);

  return {
    version: 1,
    currentStreak: streaks.currentStreak,
    bestStreak: Math.max(streaks.bestStreak, local.bestStreak, incoming.bestStreak),
    lastCompletedDateKey: streaks.lastCompletedDateKey,
    ...freezes,
    history: prunedHistory,
    updatedAt: Math.max(local.updatedAt, incoming.updatedAt, safeNow),
  };
}

/**
 * Deterministically merges two SoloCareerStats records using monotonic maxima while
 * preserving all schema invariants (`wins <= gamesPlayed`, `currentStreak <= bestStreak <= wins`).
 */
export function mergeSoloCareerStats(
  local: SoloCareerStats | null,
  incoming: SoloCareerStats | null,
  now: number = Date.now(),
): SoloCareerStats | null {
  if (!local && !incoming) return null;
  if (!incoming) return local;
  if (!local) return incoming;

  const safeNow = Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  const gamesPlayed = Math.max(local.gamesPlayed, incoming.gamesPlayed);
  const wins = Math.min(gamesPlayed, Math.max(local.wins, incoming.wins));
  const bestStreak = Math.min(wins, Math.max(local.bestStreak, incoming.bestStreak));
  const currentStreak = Math.min(bestStreak, Math.max(local.currentStreak, incoming.currentStreak));
  const bestScore = Math.max(local.bestScore, incoming.bestScore);

  let rarestName = local.rarestName;
  if (incoming.rarestName) {
    if (!rarestName || incoming.rarestName.count < rarestName.count) {
      rarestName = incoming.rarestName;
    }
  }

  return {
    version: 1,
    gamesPlayed,
    wins,
    currentStreak,
    bestStreak,
    bestScore,
    rarestName,
    updatedAt: Math.max(local.updatedAt, incoming.updatedAt, safeNow),
  };
}

/**
 * Deterministically merges custom rule presets for a single country:
 * deduplicates by `id` and case-insensitive `name`, preferring the newer `updatedAt`,
 * and caps the result at `MAX_SAVED_RULE_PRESETS_PER_COUNTRY`.
 */
export function mergeRulePresets(
  local: readonly SavedRulePreset[],
  incoming: readonly SavedRulePreset[],
): SavedRulePreset[] {
  const byId = new Map<string, SavedRulePreset>();
  const combined = [...local, ...incoming];

  for (const preset of combined) {
    const existing = byId.get(preset.id);
    if (!existing || preset.updatedAt > existing.updatedAt) {
      byId.set(preset.id, preset);
    }
  }

  // Deduplicate by case-insensitive name, keeping newer updatedAt
  const byName = new Map<string, SavedRulePreset>();
  for (const preset of byId.values()) {
    const key = preset.name.toLocaleLowerCase();
    const existing = byName.get(key);
    if (!existing || preset.updatedAt > existing.updatedAt) {
      byName.set(key, preset);
    }
  }

  return Array.from(byName.values())
    .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
    .slice(0, MAX_SAVED_RULE_PRESETS_PER_COUNTRY);
}

/**
 * Applies a previously validated backup envelope to `localStorage` in `"merge"` or `"replace"` mode,
 * using quota-safe writers (`saveDailyChallengeState`, `saveSoloCareerStats`, `savePlayerProfile`,
 * and quota-safe preset persistence).
 */
export function applyStatsBackup(
  envelope: StatsBackupEnvelopeV1,
  mode: BackupRestoreMode,
  now: number = Date.now(),
): ApplyBackupResult {
  const safeNow = Number.isFinite(now) && now >= 0 ? Math.floor(now) : Date.now();
  const local = getBrowserStorage("localStorage");
  if (!local) {
    return {
      ok: false,
      status: "failed",
      failureReason: "storage_unavailable",
      attemptedWrites: 0,
      persistedWrites: 0,
      quotaWarning: false,
      summary: summarizeBackupEnvelope(collectLocalStatsBackup(safeNow)),
    };
  }

  let attemptedWrites = 0;
  let persistedWrites = 0;

  const recordWrite = (ok: boolean): void => {
    attemptedWrites += 1;
    if (ok) {
      persistedWrites += 1;
    }
  };

  // 1. Player profile (nickname + avatar)
  const currentProfile = loadPlayerProfile();
  if (mode === "replace") {
    const hasIncomingProfile = Boolean(
      envelope.profile && (envelope.profile.nickname !== null || envelope.profile.avatar !== null),
    );
    const { persisted } = savePlayerProfileWithStatus({
      nickname: envelope.profile?.nickname ?? null,
      avatar: envelope.profile?.avatar ?? null,
    });
    if (hasIncomingProfile) {
      recordWrite(persisted);
    } else if (!persisted) {
      recordWrite(false);
    }
  } else if (envelope.profile) {
    const nextNickname = currentProfile.nickname ?? envelope.profile.nickname;
    const nextAvatar = currentProfile.avatar ?? envelope.profile.avatar;
    if (nextNickname !== currentProfile.nickname || nextAvatar !== currentProfile.avatar) {
      const { persisted } = savePlayerProfileWithStatus({
        nickname: nextNickname,
        avatar: nextAvatar,
      });
      recordWrite(persisted);
    }
  }

  // 2. Per-country persistent keys (IL & US)
  for (const country of GAME_COUNTRIES) {
    const incoming = envelope.countries[country];
    if (!incoming) continue;

    // Daily Challenge state
    if (mode === "replace") {
      if (incoming.daily && hasAnyDailyData(incoming.daily)) {
        recordWrite(saveDailyChallengeState(incoming.daily, country));
      } else if (!removeStorageItem(local, getDailyChallengeStorageKey(country))) {
        recordWrite(false);
      }
    } else if (incoming.daily && hasAnyDailyData(incoming.daily)) {
      const currentDaily = loadDailyChallengeState(safeNow, country);
      const mergedDaily = mergeDailyChallengeStates(
        hasAnyDailyData(currentDaily) ? currentDaily : null,
        incoming.daily,
        safeNow,
      );
      recordWrite(saveDailyChallengeState(mergedDaily, country));
    }

    // Solo Career stats
    if (mode === "replace") {
      if (incoming.solo) {
        recordWrite(saveSoloCareerStats(incoming.solo, country));
      } else if (!removeStorageItem(local, getSoloCareerStatsStorageKey(country))) {
        recordWrite(false);
      }
    } else if (incoming.solo) {
      const currentSolo = loadSoloCareerStats(country);
      const mergedSolo = mergeSoloCareerStats(currentSolo, incoming.solo, safeNow);
      if (mergedSolo) {
        recordWrite(saveSoloCareerStats(mergedSolo, country));
      }
    }

    // Custom rule presets
    const presetKey = getCustomRulePresetsStorageKey(country);
    if (mode === "replace") {
      if (incoming.presets.length > 0) {
        recordWrite(writeStorageItem(local, presetKey, JSON.stringify(incoming.presets)));
      } else if (!removeStorageItem(local, presetKey)) {
        recordWrite(false);
      }
    } else if (incoming.presets.length > 0) {
      const currentPresets = loadRulePresets(country);
      const mergedPresets = mergeRulePresets(currentPresets, incoming.presets);
      if (mergedPresets.length > 0) {
        recordWrite(writeStorageItem(local, presetKey, JSON.stringify(mergedPresets)));
      }
    }
  }

  const allSucceeded = attemptedWrites === persistedWrites;
  const status: ApplyBackupStatus = allSucceeded
    ? "restored"
    : persistedWrites > 0
      ? "partial"
      : "failed";
  const failureReason: ApplyBackupFailureReason = allSucceeded ? null : "quota_exceeded";

  return {
    ok: allSucceeded,
    status,
    failureReason,
    attemptedWrites,
    persistedWrites,
    quotaWarning: !allSucceeded,
    summary: summarizeBackupEnvelope(collectLocalStatsBackup(safeNow)),
  };
}
