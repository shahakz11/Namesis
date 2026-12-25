/**
 * Game Engine barrel module for Namesis.
 *
 * Preserves every locked exported symbol and signature while delegating to
 * clean, focused submodules (`normalize`, `constraints`, `database`, `scoring`, `bots`, `room`).
 */

export const ENGINE_MODULE_READY = true;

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
export type { CreateNameDatabaseOptions, CustomDbParseResult, NameDatabase } from "./database";
export {
  createNameDatabase,
  DATA_GOV_ENDPOINT,
  DATA_GOV_RESOURCE_ID,
  DEFAULT_LOOKUP_TIMEOUT_MS,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabase,
  MAX_CUSTOM_DB_BYTES,
  MAX_CUSTOM_DB_ROWS,
  parseCsvLine,
  parseCustomDbFile,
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
  sanitizeRoomForPeer,
} from "./room";
export {
  computeMostConsistent,
  computePodium,
  computeRarityPct,
  formatShareSummary,
  getRarityTier,
  rankLeaderboard,
  scoreRound,
  ULTRA_RARE_BONUS_POINTS,
  ULTRA_RARE_THRESHOLD,
} from "./scoring";
