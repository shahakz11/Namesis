/**
 * Lightweight runtime state and event-sink bridge for RUM telemetry.
 *
 * Kept tiny so entry modules (`app.ts`, `errorReporter.ts`, `lazyModules.ts`)
 * can update screen phase and emit chunk/shard metrics without statically
 * pulling the full RUM collector (`src/telemetry/rum.ts`) into the initial
 * landing bundle.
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

export interface RumEventSinks {
  readonly recordChunkLoad: (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
  readonly recordShardFetch: (
    country: CountryCode,
    durationMs: number,
    outcome: "ok" | "http_error" | "network_error",
    httpStatus?: number,
  ) => void;
}

const VALID_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);

let currentPhase: RumScreenPhase = "home";
let activeSinks: RumEventSinks | null = null;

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

export function registerRumEventSinks(sinks: RumEventSinks | null): void {
  activeSinks = sinks;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    activeSinks?.recordChunkLoad(chunk, durationMs, outcome);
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
    activeSinks?.recordShardFetch(country, durationMs, outcome, httpStatus);
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

export function __resetRumStateForTests(): void {
  activeSinks = null;
  currentPhase = "home";
}
