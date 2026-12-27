/**
 * Game Engine barrel module for Namesis.
 *
 * Preserves every locked exported symbol and signature while delegating to
 * clean, focused submodules (`normalize`, `constraints`, `database`, `scoring`, `bots`, `room`).
 */

export {
  BOT_PERSONAS,
  computeBotDelayMs,
  createBotPlayer,
  MAX_BOTS_PER_ROOM,
  pickBotGuess,
} from "./bots";

export {
  ALL_ACTIVE_CONSTRAINT_IDS,
  CLASSIC_ACTIVE_CONSTRAINT_IDS,
  getConstraintById,
  matchesConstraint,
  ROUND_CONSTRAINTS,
  SPICY_ACTIVE_CONSTRAINT_IDS,
  selectNextConstraint,
  validateLiveInput,
} from "./constraints";
export {
  createDailyRng,
  createMulberry32,
  DAILY_LAUNCH_DATE_KEY,
  DAILY_ROUNDS_COUNT,
  DAILY_TIMEZONE,
  DAILY_TIMEZONE_LABELS,
  DAILY_TIMEZONES,
  formatDailyCountdown,
  generateDailyConstraints,
  getDailyDateKey,
  getDailyPuzzleNumber,
  getDailyTimezone,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
  getNextDateKey,
  getPreviousDateKey,
  hashDailySeed,
  isValidDailyDateKey,
} from "./daily";
export type { CreateNameDatabaseOptions, NameDatabase } from "./database";
export {
  createNameDatabase,
  DATA_GOV_ENDPOINT,
  DATA_GOV_RESOURCE_ID,
  DEFAULT_LOOKUP_TIMEOUT_MS,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabase,
} from "./database";
export type { CountryCode, CountryNormalizer } from "./normalize";
export {
  DEFAULT_COUNTRY_CODE,
  getCountryNormalizer,
  hasInvalidEnglishChars,
  hasInvalidHebrewChars,
  isValidEnglishName,
  isValidHebrewName,
  lettersOnly,
  MAX_NAME_LENGTH,
  MIN_NAME_LETTERS,
  normalizeEnglishName,
  normalizeHebrewName,
  US_MAX_NAME_LETTERS,
  unifyFinalLetters,
} from "./normalize";
export {
  areAllActiveSubmitted,
  createRoomState,
  disambiguateNickname,
  generateRoomCode,
  getConnectedSpectatorCount,
  sanitizeRoomForPeer,
} from "./room";
export {
  computeMostConsistent,
  computePodium,
  computeRarityPct,
  type DailyRoundOutcome,
  type DailyShareSummaryInput,
  extractDailyRoundOutcomes,
  type FormatShareSummaryOptions,
  formatDailyRarityGrid,
  formatDailyShareSummary,
  formatShareSummary,
  getRarityTier,
  RARITY_TIER_EMOJI,
  rankLeaderboard,
  scoreRound,
  ULTRA_RARE_BONUS_POINTS,
  ULTRA_RARE_THRESHOLD,
} from "./scoring";
