/**
 * Lightweight zero-dependency screen-phase tracker and recorder bridge for
 * Real User Monitoring (RUM).
 *
 * Kept separate from `src/telemetry/rum.ts` so the full RUM collector (and its
 * `web-vitals` loader) stays out of the initial entry bundle until RUM is
 * initialized after mount.
 */

import type { CountryCode } from "@/engine/normalize";
import type { AppScreen, RoundPhase } from "@/types";

export type RumScreenPhase =
  | "home"
  | "room:lobby"
  | "room:countdown"
  | "room:input"
  | "room:finalizing"
  | "room:results"
  | "room:podium";

export const VALID_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);

export interface RumRecorderHooks {
  readonly recordChunkLoad: (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
  readonly recordShardFetch: (
    country: CountryCode,
    durationMs: number,
    outcome: "ok" | "http_error" | "network_error",
    httpStatus?: number,
  ) => void;
}

let currentPhase: RumScreenPhase = "home";
let activeRecorders: RumRecorderHooks | null = null;

export function formatRumScreenPhase(screen: AppScreen, phase?: RoundPhase | null): RumScreenPhase {
  if (screen === "room" && phase) {
    const candidate = `room:${phase}`;
    if (VALID_SCREEN_PHASES.has(candidate)) {
      return candidate as RumScreenPhase;
    }
  }
  return "home";
}

export function setRumScreenPhase(screen: AppScreen, phase?: RoundPhase | null): void {
  currentPhase = formatRumScreenPhase(screen, phase);
}

export function getRumScreenPhase(): RumScreenPhase {
  return currentPhase;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    activeRecorders?.recordChunkLoad(chunk, durationMs, outcome);
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

export function recordShardFetch(
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
): void {
  try {
    activeRecorders?.recordShardFetch(country, durationMs, outcome, httpStatus);
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

export function __registerRumRecorders(hooks: RumRecorderHooks | null): void {
  activeRecorders = hooks;
}

export function __resetRumStateForTests(): void {
  activeRecorders = null;
  currentPhase = "home";
}
