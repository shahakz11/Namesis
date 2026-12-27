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
  CONSTRAINTS_BY_COUNTRY,
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getSpicyActiveConstraintIds,
  matchesConstraint,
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
  formatDailyCountdown,
  generateDailyConstraints,
  getDailyDateKey,
  getDailyPuzzleNumber,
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
export {
  foldLatinForMatching,
  hasInvalidHebrewChars,
  hasInvalidLatinChars,
  isValidHebrewName,
  isValidLatinName,
  latinLettersOnly,
  lettersOnly,
  MAX_NAME_LENGTH,
  MIN_NAME_LETTERS,
  normalizeHebrewName,
  normalizeLatinName,
  normalizeNameForCountry,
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
