/**
 * Lightweight shared RUM screen-phase state and chunk-load sink bridge so
 * initial entry modules (`errorReporter`, `app`, `lazyModules`) do not pull
 * the full RUM collector (`src/telemetry/rum.ts`) into the landing bundle.
 */

import type { AppScreen, RoundPhase } from "@/types";

export type RumScreenPhase =
  | "home"
  | "room:lobby"
  | "room:countdown"
  | "room:input"
  | "room:finalizing"
  | "room:results"
  | "room:podium";

export const VALID_RUM_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);

type ChunkLoadSink = (chunk: string, durationMs: number, outcome: "ok" | "error") => void;

let currentPhase: RumScreenPhase = "home";
let chunkLoadSink: ChunkLoadSink | null = null;

export function formatRumScreenPhase(screen: AppScreen, phase?: RoundPhase | null): RumScreenPhase {
  if (screen === "room" && phase) {
    const candidate = `room:${phase}`;
    if (VALID_RUM_SCREEN_PHASES.has(candidate)) {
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

export function registerRumChunkLoadSink(sink: ChunkLoadSink | null): void {
  chunkLoadSink = sink;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    chunkLoadSink?.(chunk, durationMs, outcome);
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}
