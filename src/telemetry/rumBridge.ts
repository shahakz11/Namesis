/**
 * Lightweight bridge for RUM screen phase tracking and deferred event recording.
 *
 * Keeps the full RUM collector (`src/telemetry/rum.ts`) out of the initial
 * entry JS bundle while allowing entry modules (`app.ts`, `errorReporter.ts`,
 * `lazyModules.ts`, `nameInsights.ts`) to track screen phases and forward
 * chunk/shard telemetry whenever the collector is active.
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

export type RumChunkRecorder = (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
export type RumShardRecorder = (
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
) => void;

let currentPhase: RumScreenPhase = "home";
let activeChunkRecorder: RumChunkRecorder | null = null;
let activeShardRecorder: RumShardRecorder | null = null;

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

export function registerRumRecorders(
  chunkRecorder: RumChunkRecorder | null,
  shardRecorder: RumShardRecorder | null,
): void {
  activeChunkRecorder = chunkRecorder;
  activeShardRecorder = shardRecorder;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  activeChunkRecorder?.(chunk, durationMs, outcome);
}

export function recordShardFetch(
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
): void {
  activeShardRecorder?.(country, durationMs, outcome, httpStatus);
}
