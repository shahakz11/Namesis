/**
 * Privacy-safe Real User Monitoring (RUM) collector for Core Web Vitals
 * (`LCP`, `INP`, `CLS`, `FCP`, `TTFB`), async deferred chunk loads, and
 * sharded name-insights fetches.
 *
 * Guardrails:
 * - `web-vitals` is dynamically imported after initial boot/idle so the
 *   initial landing JS bundle stays well within its gzip budget.
 * - Never collects PII, player nicknames, room codes, raw URLs/query strings,
 *   user agent strings, or cross-session identifiers.
 * - Defaults to `/api/rum` in production builds when `VITE_RUM_ENDPOINT` is
 *   unset; silent no-op in non-production/Vitest runs or when explicitly disabled.
 * - Never throws or surfaces runtime errors to gameplay.
 */

import type { CountryCode } from "@/engine/normalize";
import { isBrowserOffline, nowRelativeMs, sendTelemetryPayload } from "@/telemetry/transport";
import { isValidGameCountry } from "../../shared/countries";
import {
  MAX_RUM_CLS_VALUE,
  MAX_RUM_DURATION_MS,
  MAX_RUM_TRANSPORT_RTT_COUNT,
  MAX_RUM_TS_MS,
  MAX_RUM_VITAL_MS,
  RESERVED_KEYS,
  type RumBatchPayloadBase,
  type RumChunkEventPayload,
  type RumConnectionType,
  type RumDeviceClass,
  type RumNavigationType,
  type RumShardEventPayload,
  type RumTransportMode,
  type RumTransportRole,
  type RumTransportRttEventPayload,
  type RumTransportRttMetric,
  type RumVitalEventPayload,
  type RumVitalName,
  type RumVitalRating,
  SAFE_CHUNK_NAME_REGEX,
  SAFE_SESSION_ID_REGEX,
  VALID_CONNECTION_TYPES,
  VALID_DEVICE_CLASSES,
  VALID_NAVIGATION_TYPES,
  VALID_TRANSPORT_MODES,
  VALID_TRANSPORT_ROLES,
  VALID_TRANSPORT_RTT_METRICS,
  VALID_VITAL_NAMES,
  VALID_VITAL_RATINGS,
} from "../../shared/rum.js";
import { SAFE_RELEASE_REGEX } from "../../shared/telemetry.js";
import { __resetRumBootQueueForTests, flushRumBootQueue } from "./bootBridge";
import { isTelemetryAllowed, registerTelemetryBufferClearHook } from "./privacy";
import {
  __resetRumScreenPhaseForTests,
  getRumScreenPhase,
  type RumScreenPhase,
  type RumTransportRttSummary,
  recordTransportRtt,
  setRumRecorders,
  VALID_SCREEN_PHASES,
} from "./rumState";

export type { RumTransportRttSummary };
export { getRumScreenPhase, recordTransportRtt };

interface RumVitalEvent extends RumVitalEventPayload {
  readonly ts: number;
}

interface RumChunkEvent extends RumChunkEventPayload {
  readonly ts: number;
}

interface RumShardEvent extends RumShardEventPayload {
  readonly country: CountryCode;
  readonly ts: number;
}

interface RumTransportRttEvent extends RumTransportRttEventPayload {
  readonly ts: number;
}

type RumEvent = RumVitalEvent | RumChunkEvent | RumShardEvent | RumTransportRttEvent;

export type RumBatchPayload = RumBatchPayloadBase<RumEvent>;

export interface WebVitalsMetricLike {
  readonly name: string;
  readonly value: number;
  readonly rating: string;
  readonly delta?: number;
  readonly navigationType?: string;
}

export interface WebVitalsModuleLike {
  onLCP: (cb: (metric: WebVitalsMetricLike) => void) => void;
  onINP: (cb: (metric: WebVitalsMetricLike) => void) => void;
  onCLS: (cb: (metric: WebVitalsMetricLike) => void) => void;
  onFCP: (cb: (metric: WebVitalsMetricLike) => void) => void;
  onTTFB: (cb: (metric: WebVitalsMetricLike) => void) => void;
}

interface RumInitOptions {
  readonly endpoint?: string | null;
  readonly sampleRate?: number | string | null;
  readonly allowInTest?: boolean;
  readonly rng?: () => number;
  readonly sessionId?: string;
  readonly release?: string;
  readonly loadWebVitals?: () => Promise<WebVitalsModuleLike>;
  readonly scheduleIdle?: (cb: () => void) => () => void;
}

export const DEFAULT_RUM_ENDPOINT = "/api/rum";
export const DEFAULT_RUM_SAMPLE_RATE = 0.1;
export const MAX_RUM_QUEUE_SIZE = 50;
const AUTO_FLUSH_BATCH_SIZE = 25;

interface NavigatorWithConnection extends Navigator {
  readonly connection?: {
    readonly effectiveType?: string;
  };
}

interface ActiveRumState {
  readonly endpoint: string;
  readonly sessionId: string;
  readonly release: string;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  queue: RumEvent[];
  disposed: boolean;
}

let activeState: ActiveRumState | null = null;
let activeCleanup: (() => void) | null = null;

function isVitestRuntime(): boolean {
  return typeof globalThis === "object" && "__vitest_worker__" in globalThis;
}

function roundMetricValue(value: number, isCls: boolean): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  const factor = isCls ? 10_000 : 100;
  return Math.round(value * factor) / factor;
}

function clampAndRoundMetricValue(value: number, max: number, isCls: boolean): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return roundMetricValue(Math.min(value, max), isCls);
}

export function parseRumSampleRate(
  raw: number | string | null | undefined,
  fallback = DEFAULT_RUM_SAMPLE_RATE,
): number {
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  if (parsed <= 0) return 0;
  if (parsed >= 1) return 1;
  return parsed;
}

export function resolveRumEndpoint(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Strip any query string or fragment so URLs never carry parameters like ?room=...
  const withoutFragment = trimmed.split("#")[0] ?? "";
  const clean = (withoutFragment.split("?")[0] ?? "").trim();
  if (!clean) return null;

  if (clean.startsWith("/")) {
    return clean.startsWith("//") ? null : clean;
  }
  if (/^https?:\/\/[^/\s]+/i.test(clean)) {
    return clean;
  }
  return null;
}

function detectDeviceClass(): RumDeviceClass {
  try {
    if (typeof window === "undefined") {
      return "desktop";
    }
    const width =
      typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 1280;
    if (width <= 767) {
      return "mobile";
    }
    if (width <= 1024) {
      return "tablet";
    }
    return "desktop";
  } catch {
    // benign-catch: matchMedia unavailable in restricted environments
    return "desktop";
  }
}

function detectConnectionType(): RumConnectionType {
  try {
    if (typeof navigator === "undefined") {
      return "unknown";
    }
    const effective = (navigator as NavigatorWithConnection).connection?.effectiveType;
    if (typeof effective === "string" && VALID_CONNECTION_TYPES.has(effective)) {
      return effective as RumConnectionType;
    }
  } catch {
    // benign-catch: ignore unsupported navigator.connection
  }
  return "unknown";
}

function resolveRumRelease(override?: string): string {
  const candidate =
    override ??
    (typeof __NAMESIS_RELEASE__ === "string" ? __NAMESIS_RELEASE__ : undefined) ??
    "dev";
  const trimmed = candidate.trim();
  if (SAFE_RELEASE_REGEX.test(trimmed) && !RESERVED_KEYS.has(trimmed)) {
    return trimmed;
  }
  return "dev";
}

function generateEphemeralSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // benign-catch: crypto.getRandomValues unavailable; fall back to Math.random
  }
  const partA = Math.floor(Math.random() * 1e12).toString(36);
  const partB = Math.floor(Math.random() * 1e12).toString(36);
  return `s_${partA}_${partB}`.slice(0, 24);
}

/**
 * Constructs a strictly allowlisted RUM event object, stripping any extra or
 * disallowed fields (e.g., `nickname`, `roomCode`, `url`, `userAgent`, `entries`).
 */
export function sanitizeRumEvent(raw: unknown): RumEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const kind = record["kind"];
  const rawPhase = record["phase"];
  const phase: RumScreenPhase =
    typeof rawPhase === "string" && VALID_SCREEN_PHASES.has(rawPhase)
      ? (rawPhase as RumScreenPhase)
      : "home";
  const rawTs = record["ts"];
  const ts =
    typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs >= 0
      ? Math.min(Math.round(rawTs), MAX_RUM_TS_MS)
      : Math.min(nowRelativeMs(), MAX_RUM_TS_MS);

  if (kind === "vital") {
    const name = record["name"];
    const value = record["value"];
    const rating = record["rating"];
    if (
      typeof name !== "string" ||
      !VALID_VITAL_NAMES.has(name) ||
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      typeof rating !== "string" ||
      !VALID_VITAL_RATINGS.has(rating)
    ) {
      return null;
    }
    const isCls = name === "CLS";
    const maxVal = isCls ? MAX_RUM_CLS_VALUE : MAX_RUM_VITAL_MS;
    const event: RumVitalEvent = {
      kind: "vital",
      name: name as RumVitalName,
      value: clampAndRoundMetricValue(value, maxVal, isCls),
      rating: rating as RumVitalRating,
      phase,
      ts,
    };
    const delta = record["delta"];
    const navType = record["navigationType"];
    return {
      ...event,
      ...(typeof delta === "number" && Number.isFinite(delta) && delta >= 0
        ? { delta: clampAndRoundMetricValue(delta, maxVal, isCls) }
        : {}),
      ...(typeof navType === "string" && VALID_NAVIGATION_TYPES.has(navType)
        ? { navigationType: navType as RumNavigationType }
        : {}),
    };
  }

  if (kind === "chunk") {
    const chunk = record["chunk"];
    const durationMs = record["durationMs"];
    const outcome = record["outcome"];
    if (
      typeof chunk !== "string" ||
      !SAFE_CHUNK_NAME_REGEX.test(chunk) ||
      RESERVED_KEYS.has(chunk) ||
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      (outcome !== "ok" && outcome !== "error")
    ) {
      return null;
    }
    return {
      kind: "chunk",
      chunk,
      durationMs: clampAndRoundMetricValue(durationMs, MAX_RUM_DURATION_MS, false),
      outcome,
      phase,
      ts,
    };
  }

  if (kind === "shard") {
    const country = record["country"];
    const durationMs = record["durationMs"];
    const outcome = record["outcome"];
    const httpStatus = record["httpStatus"];
    if (
      !isValidGameCountry(country) ||
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      (outcome !== "ok" && outcome !== "http_error" && outcome !== "network_error")
    ) {
      return null;
    }
    const validStatus =
      typeof httpStatus === "number" &&
      Number.isInteger(httpStatus) &&
      (httpStatus === 0 || (httpStatus >= 100 && httpStatus <= 599))
        ? httpStatus
        : undefined;
    return {
      kind: "shard",
      country,
      durationMs: clampAndRoundMetricValue(durationMs, MAX_RUM_DURATION_MS, false),
      outcome,
      ...(validStatus !== undefined ? { httpStatus: validStatus } : {}),
      phase,
      ts,
    };
  }

  if (kind === "transport_rtt") {
    const role = record["role"];
    const mode = record["mode"];
    const metric = record["metric"];
    const count = record["count"];
    const minMs = record["minMs"];
    const maxMs = record["maxMs"];
    const avgMs = record["avgMs"];
    const p95Ms = record["p95Ms"];
    if (
      typeof role !== "string" ||
      !VALID_TRANSPORT_ROLES.has(role) ||
      typeof mode !== "string" ||
      !VALID_TRANSPORT_MODES.has(mode) ||
      typeof metric !== "string" ||
      !VALID_TRANSPORT_RTT_METRICS.has(metric) ||
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_RUM_TRANSPORT_RTT_COUNT ||
      typeof minMs !== "number" ||
      !Number.isFinite(minMs) ||
      minMs < 0 ||
      typeof maxMs !== "number" ||
      !Number.isFinite(maxMs) ||
      maxMs < minMs ||
      typeof avgMs !== "number" ||
      !Number.isFinite(avgMs) ||
      avgMs < 0 ||
      typeof p95Ms !== "number" ||
      !Number.isFinite(p95Ms) ||
      p95Ms < 0
    ) {
      return null;
    }
    const clampedMinMs = clampAndRoundMetricValue(minMs, MAX_RUM_DURATION_MS, false);
    const clampedMaxMs = Math.max(
      clampedMinMs,
      clampAndRoundMetricValue(maxMs, MAX_RUM_DURATION_MS, false),
    );
    return {
      kind: "transport_rtt",
      role: role as RumTransportRole,
      mode: mode as RumTransportMode,
      metric: metric as RumTransportRttMetric,
      count,
      minMs: clampedMinMs,
      maxMs: clampedMaxMs,
      avgMs: clampAndRoundMetricValue(avgMs, MAX_RUM_DURATION_MS, false),
      p95Ms: clampAndRoundMetricValue(p95Ms, MAX_RUM_DURATION_MS, false),
      phase,
      ts,
    };
  }

  return null;
}

export function sanitizeRumPayload(raw: {
  sessionId: string;
  release?: string;
  deviceClass: RumDeviceClass;
  connectionType: RumConnectionType;
  events: readonly unknown[];
}): RumBatchPayload | null {
  if (!SAFE_SESSION_ID_REGEX.test(raw.sessionId)) {
    return null;
  }
  const release = resolveRumRelease(raw.release);
  const deviceClass: RumDeviceClass = VALID_DEVICE_CLASSES.has(raw.deviceClass)
    ? raw.deviceClass
    : "desktop";
  const connectionType: RumConnectionType = VALID_CONNECTION_TYPES.has(raw.connectionType)
    ? raw.connectionType
    : "unknown";

  const events: RumEvent[] = [];
  for (const item of raw.events) {
    const sanitized = sanitizeRumEvent(item);
    if (sanitized) {
      events.push(sanitized);
      if (events.length >= MAX_RUM_QUEUE_SIZE) {
        break;
      }
    }
  }
  if (events.length === 0) {
    return null;
  }

  return {
    v: 1,
    sessionId: raw.sessionId,
    release,
    deviceClass,
    connectionType,
    events,
  };
}

function enqueueEvent(event: RumEvent | null): void {
  if (!activeState || activeState.disposed || !event) {
    return;
  }
  if (!isTelemetryAllowed()) {
    activeState.queue = [];
    return;
  }
  if (activeState.queue.length >= MAX_RUM_QUEUE_SIZE) {
    activeState.queue.shift();
  }
  activeState.queue.push(event);
  if (activeState.queue.length >= AUTO_FLUSH_BATCH_SIZE) {
    flushRumQueue();
  }
}

export function flushRumQueue(): void {
  if (!activeState) {
    return;
  }
  if (!isTelemetryAllowed()) {
    activeState.queue = [];
    return;
  }
  if (activeState.queue.length === 0 || isBrowserOffline()) {
    return;
  }
  const batch = activeState.queue;
  activeState.queue = [];

  const payload = sanitizeRumPayload({
    sessionId: activeState.sessionId,
    release: activeState.release,
    deviceClass: activeState.deviceClass,
    connectionType: activeState.connectionType,
    events: batch,
  });
  if (!payload) {
    return;
  }
  sendTelemetryPayload(activeState.endpoint, payload);
}

function recordChunkLoadImpl(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    if (!activeState || activeState.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "chunk",
        chunk,
        durationMs,
        outcome,
        phase: getRumScreenPhase(),
        ts: nowRelativeMs(),
      }),
    );
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

function recordShardFetchImpl(
  country: CountryCode,
  durationMs: number,
  outcome: "ok" | "http_error" | "network_error",
  httpStatus?: number,
): void {
  try {
    if (!activeState || activeState.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "shard",
        country,
        durationMs,
        outcome,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        phase: getRumScreenPhase(),
        ts: nowRelativeMs(),
      }),
    );
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

function recordTransportRttImpl(summary: RumTransportRttSummary): void {
  try {
    if (!activeState || activeState.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "transport_rtt",
        role: summary.role,
        mode: summary.mode,
        metric: summary.metric,
        count: summary.count,
        minMs: summary.minMs,
        maxMs: summary.maxMs,
        avgMs: summary.avgMs,
        p95Ms: summary.p95Ms,
        phase: getRumScreenPhase(),
        ts: nowRelativeMs(),
      }),
    );
  } catch {
    // benign-catch: RUM telemetry must never throw
  }
}

function defaultScheduleIdle(cb: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const win = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === "function") {
    const id = win.requestIdleCallback(cb, { timeout: 2000 });
    return () => {
      win.cancelIdleCallback?.(id);
    };
  }
  const timerId = window.setTimeout(cb, 0);
  return () => {
    window.clearTimeout(timerId);
  };
}

export function initRumTelemetry(options: RumInitOptions = {}): () => void {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  if (!options.allowInTest && isVitestRuntime()) {
    flushRumBootQueue();
    return () => {};
  }

  if (!isTelemetryAllowed()) {
    flushRumBootQueue();
    return () => {};
  }

  const rawEndpoint =
    options.endpoint !== undefined
      ? options.endpoint
      : import.meta.env.VITE_RUM_ENDPOINT !== undefined
        ? import.meta.env.VITE_RUM_ENDPOINT
        : import.meta.env.PROD === true
          ? DEFAULT_RUM_ENDPOINT
          : undefined;
  const endpoint = resolveRumEndpoint(rawEndpoint);
  if (!endpoint) {
    flushRumBootQueue();
    return () => {};
  }

  const rawSampleRate =
    options.sampleRate !== undefined ? options.sampleRate : import.meta.env.VITE_RUM_SAMPLE_RATE;
  const sampleRate = parseRumSampleRate(rawSampleRate, DEFAULT_RUM_SAMPLE_RATE);
  const rng = options.rng ?? Math.random;
  if (sampleRate <= 0 || (sampleRate < 1 && rng() >= sampleRate)) {
    flushRumBootQueue();
    return () => {};
  }

  const candidateSessionId = options.sessionId ?? generateEphemeralSessionId();
  const sessionId = SAFE_SESSION_ID_REGEX.test(candidateSessionId)
    ? candidateSessionId
    : generateEphemeralSessionId();

  const state: ActiveRumState = {
    endpoint,
    sessionId,
    release: resolveRumRelease(options.release),
    deviceClass: detectDeviceClass(),
    connectionType: detectConnectionType(),
    queue: [],
    disposed: false,
  };
  activeState = state;
  const unregisterBufferClear = registerTelemetryBufferClearHook(() => {
    state.queue = [];
  });
  setRumRecorders({
    recordChunkLoad: recordChunkLoadImpl,
    recordShardFetch: recordShardFetchImpl,
    recordTransportRtt: recordTransportRttImpl,
  });
  flushRumBootQueue();

  const onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      flushRumQueue();
    }
  };
  const onPageHide = (): void => {
    flushRumQueue();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
  }

  const recordVital = (metric: WebVitalsMetricLike): void => {
    if (state.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "vital",
        name: metric.name,
        value: metric.value,
        rating: metric.rating,
        delta: metric.delta,
        navigationType: metric.navigationType,
        phase: getRumScreenPhase(),
        ts: nowRelativeMs(),
      }),
    );
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      flushRumQueue();
    }
  };

  const loadWebVitals =
    options.loadWebVitals ??
    (() => import("web-vitals") as unknown as Promise<WebVitalsModuleLike>);
  const scheduleIdle = options.scheduleIdle ?? defaultScheduleIdle;

  let cancelIdle: (() => void) | null = null;
  let webVitalsRequested = false;

  const runWebVitalsLoad = (): void => {
    if (state.disposed || webVitalsRequested) return;
    if (isBrowserOffline()) {
      return;
    }
    webVitalsRequested = true;
    void loadWebVitals()
      .then((mod) => {
        if (state.disposed || !mod) return;
        mod.onLCP(recordVital);
        mod.onINP(recordVital);
        mod.onCLS(recordVital);
        mod.onFCP(recordVital);
        mod.onTTFB(recordVital);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          document.addEventListener("visibilitychange", onVisibilityChange);
        }
      })
      .catch(() => {
        // benign-catch: silently ignore dynamic web-vitals import failures
      });
  };

  const scheduleWebVitalsLoad = (): void => {
    if (state.disposed || webVitalsRequested) return;
    if (isBrowserOffline()) {
      return;
    }
    cancelIdle?.();
    cancelIdle = scheduleIdle(() => {
      cancelIdle = null;
      runWebVitalsLoad();
    });
  };

  const onOnline = (): void => {
    if (state.disposed) return;
    if (!webVitalsRequested) {
      scheduleWebVitalsLoad();
    }
    flushRumQueue();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }

  scheduleWebVitalsLoad();

  const dispose = (): void => {
    if (state.disposed) return;
    state.disposed = true;
    state.queue = [];
    unregisterBufferClear();
    cancelIdle?.();
    cancelIdle = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", onOnline);
    }
    if (activeState === state) {
      activeState = null;
      setRumRecorders(null);
    }
    if (activeCleanup === dispose) {
      activeCleanup = null;
    }
  };

  activeCleanup = dispose;
  return dispose;
}

export function __getRumQueueSnapshotForTests(): readonly RumEvent[] {
  return activeState ? [...activeState.queue] : [];
}

export function __resetRumForTests(): void {
  activeCleanup?.();
  activeCleanup = null;
  activeState = null;
  __resetRumScreenPhaseForTests();
  __resetRumBootQueueForTests();
}
