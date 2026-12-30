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
import type { AppScreen, RoundPhase } from "@/types";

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

export interface RumVitalEvent {
  readonly kind: "vital";
  readonly name: RumVitalName;
  readonly value: number;
  readonly rating: RumVitalRating;
  readonly delta?: number;
  readonly navigationType?: RumNavigationType;
  readonly phase: RumScreenPhase;
  readonly ts: number;
}

export interface RumChunkEvent {
  readonly kind: "chunk";
  readonly chunk: string;
  readonly durationMs: number;
  readonly outcome: "ok" | "error";
  readonly phase: RumScreenPhase;
  readonly ts: number;
}

export interface RumShardEvent {
  readonly kind: "shard";
  readonly country: CountryCode;
  readonly durationMs: number;
  readonly outcome: "ok" | "http_error" | "network_error";
  readonly httpStatus?: number;
  readonly phase: RumScreenPhase;
  readonly ts: number;
}

export type RumEvent = RumVitalEvent | RumChunkEvent | RumShardEvent;

export interface RumBatchPayload {
  readonly v: 1;
  readonly sessionId: string;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  readonly events: readonly RumEvent[];
}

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

export interface RumInitOptions {
  readonly endpoint?: string | null;
  readonly sampleRate?: number | string | null;
  readonly allowInTest?: boolean;
  readonly rng?: () => number;
  readonly sessionId?: string;
  readonly loadWebVitals?: () => Promise<WebVitalsModuleLike>;
  readonly scheduleIdle?: (cb: () => void) => () => void;
}

export const DEFAULT_RUM_ENDPOINT = "/api/rum";
export const DEFAULT_RUM_SAMPLE_RATE = 0.1;
export const MAX_RUM_QUEUE_SIZE = 50;
export const AUTO_FLUSH_BATCH_SIZE = 25;

const VALID_VITAL_NAMES: ReadonlySet<string> = new Set<RumVitalName>([
  "LCP",
  "INP",
  "CLS",
  "FCP",
  "TTFB",
]);
const VALID_VITAL_RATINGS: ReadonlySet<string> = new Set<RumVitalRating>([
  "good",
  "needs-improvement",
  "poor",
]);
const VALID_NAVIGATION_TYPES: ReadonlySet<string> = new Set<RumNavigationType>([
  "navigate",
  "reload",
  "back-forward",
  "back-forward-cache",
  "prerender",
  "restore",
]);
const VALID_SCREEN_PHASES: ReadonlySet<string> = new Set<RumScreenPhase>([
  "home",
  "room:lobby",
  "room:countdown",
  "room:input",
  "room:finalizing",
  "room:results",
  "room:podium",
]);
const VALID_DEVICE_CLASSES: ReadonlySet<string> = new Set<RumDeviceClass>([
  "mobile",
  "tablet",
  "desktop",
]);
const VALID_CONNECTION_TYPES: ReadonlySet<string> = new Set<RumConnectionType>([
  "slow-2g",
  "2g",
  "3g",
  "4g",
  "unknown",
]);
const SAFE_CHUNK_NAME_REGEX = /^[A-Za-z0-9_-]{1,48}$/;
const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;

interface NavigatorWithConnection extends Navigator {
  readonly connection?: {
    readonly effectiveType?: string;
  };
}

interface ActiveRumState {
  readonly endpoint: string;
  readonly sessionId: string;
  readonly deviceClass: RumDeviceClass;
  readonly connectionType: RumConnectionType;
  queue: RumEvent[];
  disposed: boolean;
}

let currentPhase: RumScreenPhase = "home";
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

function nowRelativeMs(): number {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return Math.max(0, Math.round(performance.now()));
    }
  } catch {
    // benign-catch: ignore restricted performance environments
  }
  return 0;
}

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

export function detectDeviceClass(): RumDeviceClass {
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

export function detectConnectionType(): RumConnectionType {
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

export function generateEphemeralSessionId(): string {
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
      ? Math.round(rawTs)
      : nowRelativeMs();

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
    const event: RumVitalEvent = {
      kind: "vital",
      name: name as RumVitalName,
      value: roundMetricValue(value, isCls),
      rating: rating as RumVitalRating,
      phase,
      ts,
    };
    const delta = record["delta"];
    const navType = record["navigationType"];
    return {
      ...event,
      ...(typeof delta === "number" && Number.isFinite(delta) && delta >= 0
        ? { delta: roundMetricValue(delta, isCls) }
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
      durationMs: roundMetricValue(durationMs, false),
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
      (country !== "IL" && country !== "US") ||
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
      durationMs: roundMetricValue(durationMs, false),
      outcome,
      ...(validStatus !== undefined ? { httpStatus: validStatus } : {}),
      phase,
      ts,
    };
  }

  return null;
}

export function sanitizeRumPayload(raw: {
  sessionId: string;
  deviceClass: RumDeviceClass;
  connectionType: RumConnectionType;
  events: readonly unknown[];
}): RumBatchPayload | null {
  if (!SAFE_SESSION_ID_REGEX.test(raw.sessionId)) {
    return null;
  }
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
    deviceClass,
    connectionType,
    events,
  };
}

function enqueueEvent(event: RumEvent | null): void {
  if (!activeState || activeState.disposed || !event) {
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

function sendPayload(endpoint: string, payload: RumBatchPayload): void {
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    // benign-catch: unserializable RUM payload is dropped safely
    return;
  }

  let sentViaBeacon = false;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      sentViaBeacon = navigator.sendBeacon(endpoint, blob);
    }
  } catch {
    // benign-catch: sendBeacon failure falls back to keepalive fetch
    sentViaBeacon = false;
  }

  if (sentViaBeacon) {
    return;
  }

  try {
    if (typeof fetch === "function") {
      void fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body,
        keepalive: true,
        credentials: "omit",
      }).catch(() => {
        // benign-catch: silently drop telemetry transport errors
      });
    }
  } catch {
    // benign-catch: silently drop telemetry transport errors
  }
}

export function flushRumQueue(): void {
  if (!activeState || activeState.queue.length === 0) {
    return;
  }
  const batch = activeState.queue;
  activeState.queue = [];

  const payload = sanitizeRumPayload({
    sessionId: activeState.sessionId,
    deviceClass: activeState.deviceClass,
    connectionType: activeState.connectionType,
    events: batch,
  });
  if (!payload) {
    return;
  }
  sendPayload(activeState.endpoint, payload);
}

export function recordChunkLoad(chunk: string, durationMs: number, outcome: "ok" | "error"): void {
  try {
    if (!activeState || activeState.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "chunk",
        chunk,
        durationMs,
        outcome,
        phase: currentPhase,
        ts: nowRelativeMs(),
      }),
    );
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
    if (!activeState || activeState.disposed) return;
    enqueueEvent(
      sanitizeRumEvent({
        kind: "shard",
        country,
        durationMs,
        outcome,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        phase: currentPhase,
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
    return () => {};
  }

  const rawSampleRate =
    options.sampleRate !== undefined ? options.sampleRate : import.meta.env.VITE_RUM_SAMPLE_RATE;
  const sampleRate = parseRumSampleRate(rawSampleRate, DEFAULT_RUM_SAMPLE_RATE);
  const rng = options.rng ?? Math.random;
  if (sampleRate <= 0 || (sampleRate < 1 && rng() >= sampleRate)) {
    return () => {};
  }

  const candidateSessionId = options.sessionId ?? generateEphemeralSessionId();
  const sessionId = SAFE_SESSION_ID_REGEX.test(candidateSessionId)
    ? candidateSessionId
    : generateEphemeralSessionId();

  const state: ActiveRumState = {
    endpoint,
    sessionId,
    deviceClass: detectDeviceClass(),
    connectionType: detectConnectionType(),
    queue: [],
    disposed: false,
  };
  activeState = state;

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
        phase: currentPhase,
        ts: nowRelativeMs(),
      }),
    );
  };

  const loadWebVitals =
    options.loadWebVitals ??
    (() => import("web-vitals") as unknown as Promise<WebVitalsModuleLike>);
  const scheduleIdle = options.scheduleIdle ?? defaultScheduleIdle;

  const cancelIdle = scheduleIdle(() => {
    if (state.disposed) return;
    void loadWebVitals()
      .then((mod) => {
        if (state.disposed || !mod) return;
        mod.onLCP(recordVital);
        mod.onINP(recordVital);
        mod.onCLS(recordVital);
        mod.onFCP(recordVital);
        mod.onTTFB(recordVital);
      })
      .catch(() => {
        // benign-catch: silently ignore dynamic web-vitals import failures
      });
  });

  const dispose = (): void => {
    if (state.disposed) return;
    state.disposed = true;
    cancelIdle();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
    }
    if (activeState === state) {
      activeState = null;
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
  currentPhase = "home";
}
