/**
 * Game Engine barrel module for Namesis.
 *
 * Preserves every locked exported symbol and signature while delegating to
 * clean, focused submodules (`normalize`, `constraints`, `database`, `scoring`, `bots`, `room`).
 */

export const ENGINE_MODULE_READY = true;

export {
  normalizeHebrewName,
  unifyFinalLetters,
  lettersOnly,
  hasInvalidHebrewChars,
  isValidHebrewName,
  MAX_NAME_LENGTH,
  MIN_NAME_LETTERS,
} from "./normalize";

export {
  ROUND_CONSTRAINTS,
  getConstraintById,
  matchesConstraint,
  validateLiveInput,
  selectNextConstraint,
} from "./constraints";

export {
  parseCustomDbFile,
  createNameDatabase,
  loadDefaultNameDatabase,
  loadNameDatabase,
  parseCsvLine,
  extractRecordCount,
  DATA_GOV_RESOURCE_ID,
  DATA_GOV_ENDPOINT,
  DEFAULT_LOOKUP_TIMEOUT_MS,
  MAX_CUSTOM_DB_BYTES,
  MAX_CUSTOM_DB_ROWS,
} from "./database";
export type { CreateNameDatabaseOptions, CustomDbParseResult, NameDatabase } from "./database";

export {
  getRarityTier,
  computeRarityPct,
  scoreRound,
  rankLeaderboard,
  computePodium,
  computeMostConsistent,
  formatShareSummary,
  ULTRA_RARE_THRESHOLD,
  ULTRA_RARE_BONUS_POINTS,
} from "./scoring";

export {
  BOT_PERSONAS,
  MAX_BOTS_PER_ROOM,
  createBotPlayer,
  pickBotGuess,
  computeBotDelayMs,
} from "./bots";

export {
  generateRoomCode,
  createRoomState,
  sanitizeRoomForPeer,
  disambiguateNickname,
  areAllActiveSubmitted,
} from "./room";
