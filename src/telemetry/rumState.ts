/**
 * Lightweight shared RUM screen-phase and event-recorder bridge.
 *
 * Kept separate from `src/telemetry/rum.ts` so the initial landing bundle can
 * track screen phases and emit chunk/shard timings without eagerly pulling the
 * full RUM collector, sanitization, and beacon transport into the entry graph.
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

export interface RumEventRecorder {
  recordChunkLoad: (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
  recordShardFetch: (
    country: CountryCode,
    durationMs: number,
    outcome: "ok" | "http_error" | "network_error",
    httpStatus?: number,
  ) => void;
}

export const VALID_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);

let currentPhase: RumScreenPhase = "home";
let activeRecorder: RumEventRecorder | null = null;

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

export function registerRumEventRecorder(recorder: RumEventRecorder | null): void {
  activeRecorder = recorder;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    activeRecorder?.recordChunkLoad(chunk, durationMs, outcome);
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
    activeRecorder?.recordShardFetch(country, durationMs, outcome, httpStatus);
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

export function __resetRumStateForTests(): void {
  currentPhase = "home";
  activeRecorder = null;
}
