/**
 * Shared leaf UI session types.
 *
 * Extracted from `src/ui/screens/home.ts` so `src/ui/sessionController.ts`
 * and `src/ui/app.ts` can reference `HomeJoinErrorField` without importing
 * from the Home screen module.
 */

import type { AppRole, RoundPhase } from "@/types";

export type HomeJoinErrorField = "room" | "nick" | "form" | null;

export interface ActiveRoundTimerState {
  phase: RoundPhase | null;
  isPaused: boolean;
  isFinalizing: boolean;
  remainingMs: number;
  totalDurationMs: number;
  isSoloSession: boolean;
  isDailyChallenge: boolean;
  role: AppRole | null;
}
