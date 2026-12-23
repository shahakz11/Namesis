/**
 * Game Engine module boundary (Wave 2 implementation target).
 *
 * Planned responsibilities:
 * - Hebrew name normalization (nikud stripping, final-letter unification, validation)
 * - Name lookup index (built-in NAMES_DB, custom CBS CSV/JSON overlay, data.gov.il fallback with timeout)
 * - Round constraints registry & matching
 * - Deterministic round scoring (tie-breaking, duplicate detection, rarity ranking, points)
 * - Bot persona & guess selection
 * - Pure room state transitions
 */

import type { GameSettings, RoomState } from "@/types";
import { DEFAULT_GAME_SETTINGS } from "@/types";

export const ENGINE_MODULE_READY = true;

export function createEmptyRoomStub(
  code: string,
  settings: Partial<GameSettings> = {},
): RoomState {
  return {
    code,
    phase: "lobby",
    round: 1,
    constraint: "none",
    settings: { ...DEFAULT_GAME_SETTINGS, ...settings },
    phaseStartedAt: null,
    roundEndsAt: null,
    players: {},
    submissions: {},
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    version: 0,
  };
}
