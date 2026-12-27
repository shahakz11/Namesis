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
  getConstraintById,
  matchesConstraint,
  ROUND_CONSTRAINTS,
  selectNextConstraint,
  validateLiveInput,
} from "./constraints";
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
  hasInvalidHebrewChars,
  isValidHebrewName,
  lettersOnly,
  MAX_NAME_LENGTH,
  MIN_NAME_LETTERS,
  normalizeHebrewName,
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
  type FormatShareSummaryOptions,
  formatShareSummary,
  getRarityTier,
  rankLeaderboard,
  scoreRound,
  ULTRA_RARE_BONUS_POINTS,
  ULTRA_RARE_THRESHOLD,
} from "./scoring";
