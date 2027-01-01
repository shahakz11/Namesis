/**
 * Canonical, zero-dependency Real User Monitoring (RUM) schemas, validation sets,
 * and regexes shared between the browser client (`src/telemetry/rum*.ts`) and the
 * Node.js ingestion endpoint (`server/rum.ts`).
 *
 * Runtime-neutral ES2022 only: no DOM globals, no Node built-ins.
 */

import type { GameCountry } from "./countries.js";

export type RumCountryCode = GameCountry;

export type RumScreenPhase =
  | "home"
  | "room:lobby"
  | "room:countdown"
  | "room:input"
  | "room:finalizing"
  | "room:results"
  | "room:podium";

export type RumDeviceClass = "mobile" | "tablet" | "desktop";

export type RumConnectionType = "slow-2g" | "2g" | "3g" | "4g" | "unknown";

export type RumVitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";

export type RumVitalRating = "good" | "needs-improvement" | "poor";

export type RumNavigationType =
  "navigate" | "reload" | "back-forward" | "back-forward-cache" | "prerender" | "restore";

export interface RumVitalEventPayload {
  readonly kind: "vital";
  readonly name: RumVitalName;
  readonly value: number;
  readonly rating: RumVitalRating;
  readonly delta?: number;
  readonly navigationType?: RumNavigationType;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export interface RumChunkEventPayload {
  readonly kind: "chunk";
  readonly chunk: string;
  readonly durationMs: number;
  readonly outcome: "ok" | "error";
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export interface RumShardEventPayload {
  readonly kind: "shard";
  readonly country: RumCountryCode;
  readonly durationMs: number;
  readonly outcome: "ok" | "http_error" | "network_error";
  readonly httpStatus?: number;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export type RumTransportRole = "host" | "client";
export type RumTransportMode = "local" | "relay" | "peer";
export type RumTransportRttMetric =
  "heartbeat" | "relay" | "relay_poll" | "relay_write" | "relay_error";

export interface RumTransportRttEventPayload {
  readonly kind: "transport_rtt";
  readonly role: RumTransportRole;
  readonly mode: RumTransportMode;
  readonly metric: RumTransportRttMetric;
  readonly count: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly avgMs: number;
  readonly p95Ms: number;
  readonly phase: RumScreenPhase;
  readonly ts?: number;
}

export type RumEventPayload =
  RumVitalEventPayload | RumChunkEventPayload | RumShardEventPayload | RumTransportRttEventPayload;

export interface RumBatchPayloadBase<TEvent extends RumEventPayload = RumEventPayload> {
  readonly v: 1;
  readonly sessionId: string;
  readonly release?: string;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  readonly events: readonly TEvent[];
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

export const VALID_DEVICE_CLASSES: ReadonlySet<string> = new Set<RumDeviceClass>([
  "mobile",
  "tablet",
  "desktop",
]);

export const VALID_CONNECTION_TYPES: ReadonlySet<string> = new Set<RumConnectionType>([
  "slow-2g",
  "2g",
  "3g",
  "4g",
  "unknown",
]);

export const VALID_VITAL_NAMES: ReadonlySet<string> = new Set<RumVitalName>([
  "LCP",
  "INP",
  "CLS",
  "FCP",
  "TTFB",
]);

export const VALID_VITAL_RATINGS: ReadonlySet<string> = new Set<RumVitalRating>([
  "good",
  "needs-improvement",
  "poor",
]);

export const VALID_NAVIGATION_TYPES: ReadonlySet<string> = new Set<RumNavigationType>([
  "navigate",
  "reload",
  "back-forward",
  "back-forward-cache",
  "prerender",
  "restore",
]);

export const VALID_TRANSPORT_ROLES: ReadonlySet<string> = new Set<RumTransportRole>([
  "host",
  "client",
]);

export const VALID_TRANSPORT_MODES: ReadonlySet<string> = new Set<RumTransportMode>([
  "local",
  "relay",
  "peer",
]);

export const VALID_TRANSPORT_RTT_METRICS: ReadonlySet<string> = new Set<RumTransportRttMetric>([
  "heartbeat",
  "relay",
  "relay_poll",
  "relay_write",
  "relay_error",
]);

export const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const SAFE_CHUNK_NAME_REGEX = /^[A-Za-z0-9_-]{1,48}$/;
export const MAX_RUM_TS_MS = 86_400_000; // 24 hours relative page session time
export const MAX_RUM_DURATION_MS = 300_000;
export const MAX_RUM_VITAL_MS = 600_000;
export const MAX_RUM_CLS_VALUE = 100;
export const MAX_RUM_TRANSPORT_RTT_COUNT = 10_000;
export const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
