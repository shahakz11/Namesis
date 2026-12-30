/**
 * Lightweight RUM screen-phase state and recorder bridge.
 *
 * Kept tiny in the initial bundle so `src/telemetry/rum.ts` (queueing,
 * sanitization, beacon flushing, and `web-vitals` wiring) is loaded lazily
 * only when `VITE_RUM_ENDPOINT` is configured.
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

export interface RumRecorders {
  readonly recordChunkLoad: (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
  readonly recordShardFetch: (
    country: CountryCode,
    durationMs: number,
    outcome: "ok" | "http_error" | "network_error",
    httpStatus?: number,
  ) => void;
}

let currentPhase: RumScreenPhase = "home";
let registeredRecorders: RumRecorders | null = null;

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

export function resetRumScreenPhase(): void {
  currentPhase = "home";
}

export function registerRumRecorders(recorders: RumRecorders): void {
  registeredRecorders = recorders;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  registeredRecorders?.recordChunkLoad(chunk, durationMs, outcome);
}

export function recordShardFetch(
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
): void {
  registeredRecorders?.recordShardFetch(country, durationMs, outcome, httpStatus);
}
