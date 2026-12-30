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
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getLocalizedConstraint,
  getSpicyActiveConstraintIds,
  matchesConstraint,
  normalizeCustomConstraintPool,
  ROUND_CONSTRAINTS,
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
export {
  buildDailyArchiveMonthGrid,
  clampArchiveMonthKey,
  DAILY_ARCHIVE_WINDOW_DAYS,
  type DailyArchiveCalendarDay,
  type DailyArchiveMonthBounds,
  type DailyArchiveMonthGrid,
  formatArchiveMonthKey,
  getDailyArchiveDateKeys,
  getDailyArchiveMonthBounds,
  getDailyArchiveMonthKeys,
  getMonthKeyFromDateKey,
  parseArchiveMonthKey,
  shiftArchiveMonthKey,
} from "./dailyArchive";
export {
  type DailyRoundOutcome,
  type FormatDailyRarityGridLabelOptions,
  formatDailyRarityGrid,
  formatDailyRarityGridLabel,
  RARITY_TIER_EMOJI,
  RARITY_TIER_LABEL,
  RARITY_TIER_LABELS,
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
  isValidEnglishName,
  isValidHebrewName,
  latinLettersOnly,
  lettersOnly,
  normalizeEnglishName,
  normalizeHebrewName,
  normalizeLatinName,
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
  type ScoreRoundOptions,
  scoreRound,
} from "./scoring";
export {
  type EvaluateShadowGuessOptions,
  evaluateShadowGuess,
  type ShadowGuessEvaluation,
  type ShadowGuessStatus,
} from "./shadowGuess";
export {
  formatDailyShareSummary,
  formatShareSummary,
  formatStreakLabel,
} from "./shareSummary";
