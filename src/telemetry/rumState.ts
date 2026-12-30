/**
 * Lightweight shared RUM screen-phase state and no-op-until-initialized event
 * recorder hooks so the initial landing bundle does not need to eagerly load
 * the full RUM collector (`src/telemetry/rum.ts`).
 */

import type { CountryCode } from "@/engine/normalize";
import type { AppScreen, RoundPhase } from "@/types";
import {
  type RumScreenPhase,
  type RumTransportMode,
  type RumTransportRole,
  type RumTransportRttMetric,
  VALID_SCREEN_PHASES,
} from "../../shared/rum.js";

export { type RumScreenPhase, VALID_SCREEN_PHASES };

export interface RumTransportRttSummary {
  readonly role: RumTransportRole;
  readonly mode: RumTransportMode;
  readonly metric: RumTransportRttMetric;
  readonly count: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly avgMs: number;
  readonly p95Ms: number;
}

export interface RumRecorders {
  readonly recordChunkLoad: (chunk: string, durationMs: number, outcome: "ok" | "error") => void;
  readonly recordShardFetch: (
    country: CountryCode,
    durationMs: number,
    outcome: "ok" | "http_error" | "network_error",
    httpStatus?: number,
  ) => void;
  readonly recordTransportRtt?: (summary: RumTransportRttSummary) => void;
}

let currentPhase: RumScreenPhase = "home";
let activeRecorders: RumRecorders | null = null;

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

export function setRumRecorders(recorders: RumRecorders | null): void {
  activeRecorders = recorders;
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  activeRecorders?.recordChunkLoad(chunk, durationMs, outcome);
}

export function recordShardFetch(
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
): void {
  activeRecorders?.recordShardFetch(country, durationMs, outcome, httpStatus);
}

export function recordTransportRtt(summary: RumTransportRttSummary): void {
  activeRecorders?.recordTransportRtt?.(summary);
}

export function __resetRumScreenPhaseForTests(): void {
  currentPhase = "home";
  activeRecorders = null;
}
