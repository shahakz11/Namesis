/**
 * Game Engine barrel module for Namesis.
 *
 * Preserves every locked exported symbol and signature while delegating to
 * clean, focused submodules (`normalize`, `constraints`, `database`, `scoring`, `bots`, `room`).
 */

export {
  BOT_PERSONAS,
  classifyBucket,
  computeBotDelayMs,
  createBotPlayer,
  MAX_BOTS_PER_ROOM,
  pickBotGuess,
  relocalizeBotsForCountry,
} from "./bots";
export {
  BOT_PERSONAS_BY_LOCALE,
  BOT_SUFFIX_PATTERNS,
  type BotBucketThresholds,
  COUNTRY_CALIBRATIONS,
  type CountryCalibration,
  type CountryCalibrationInput,
  getBotPersonasForLocale,
  getBotSuffixPattern,
  getCountryCalibration,
  getNumberLocale,
  IL_CALIBRATION,
  type RarityTierThresholds,
  stripBotSuffix,
  US_CALIBRATION,
} from "./calibration";

export {
  ALL_ACTIVE_CONSTRAINT_IDS,
  CLASSIC_ACTIVE_CONSTRAINT_IDS,
  CONSTRAINTS_BY_COUNTRY,
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getLocalizedConstraint,
  getSpicyActiveConstraintIds,
  matchesConstraint,
  normalizeCustomConstraintPool,
  ROUND_CONSTRAINTS,
  SPICY_ACTIVE_CONSTRAINT_IDS,
  selectNextConstraint,
  US_ROUND_CONSTRAINTS,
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
export { DAILY_ARCHIVE_WINDOW_DAYS, getDailyArchiveDateKeys } from "./dailyArchive";
export {
  type DailyRoundOutcome,
  type FormatDailyRarityGridLabelOptions,
  formatDailyRarityGrid,
  formatDailyRarityGridLabel,
  RARITY_TIER_EMOJI,
  RARITY_TIER_LABEL,
} from "./dailyRarity";
export type { CreateNameDatabaseOptions, NameDatabase } from "./database";
export {
  createNameDatabase,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabaseForCountry,
} from "./database";
export type { CountryCode, CountryNormalizer } from "./normalize";
export {
  DEFAULT_COUNTRY_CODE,
  foldLatinForMatching,
  getCountryNormalizer,
  hasInvalidEnglishChars,
  hasInvalidHebrewChars,
  hasInvalidLatinChars,
  isValidEnglishName,
  isValidHebrewName,
  isValidLatinName,
  latinLettersOnly,
  lettersOnly,
  MAX_NAME_LENGTH,
  MIN_NAME_LETTERS,
  normalizeEnglishName,
  normalizeHebrewName,
  normalizeLatinName,
  normalizeNameForCountry,
  US_MAX_NAME_LETTERS,
  unifyFinalLetters,
} from "./normalize";
export {
  areAllActiveSubmitted,
  createRoomState,
  DEFAULT_PLAYER_NICKNAME,
  disambiguateNickname,
  generateRoomCode,
  getConnectedSpectatorCount,
  sanitizeRoomForPeer,
} from "./room";
export {
  computeMostConsistent,
  computePodium,
  computeRarityPct,
  extractDailyRoundOutcomes,
  getRarityTier,
  rankLeaderboard,
  scoreRound,
  ULTRA_RARE_BONUS_POINTS,
  ULTRA_RARE_THRESHOLD,
} from "./scoring";
export {
  type DailyShareSummaryInput,
  type FormatShareSummaryOptions,
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
} from "./shareSummary";
