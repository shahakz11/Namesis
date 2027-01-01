import { DEFAULT_RELAY_STREAM_INACTIVITY_TIMEOUT_MS, type FetchLike } from "./protocol";

const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_RECONNECT_HINT_JITTER_MS = 1_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10;

type RelayStreamTerminalStatus = 400 | 401 | 403 | 404 | 405 | 410;

interface RelayStreamTerminalError {
  readonly status: RelayStreamTerminalStatus;
  readonly error?: string;
  readonly hostEpoch?: number;
}

interface RelayStreamControllerOptions {
  readonly fetchFn: FetchLike | null;
  readonly endpoint: string;
  readonly getRequestBody: () => Record<string, unknown> | null;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onEvent: (eventName: string, data: unknown) => void;
  readonly onTerminalError?: (err: RelayStreamTerminalError) => void;
  readonly inactivityTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly maxReconnectAttempts?: number;
}

interface RelayStreamController {
  readonly isOpen: boolean;
  start(): void;
  stop(): void;
}

interface SseParserState {
  buffer: string;
  eventName: string;
  dataLines: string[];
}

export function createSseFrameParser(
  onFrame: (eventName: string, data: string) => void,
  onRetry?: (retryMs: number) => void,
): {
  feed(chunk: string): void;
  reset(): void;
} {
  const state: SseParserState = {
    buffer: "",
    eventName: "message",
    dataLines: [],
  };

  function dispatchPending(): void {
    if (state.dataLines.length === 0) {
      state.eventName = "message";
      return;
    }
    const eventName = state.eventName || "message";
    const data = state.dataLines.join("\n");
    state.eventName = "message";
    state.dataLines = [];
    onFrame(eventName, data);
  }

  function processLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatchPending();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      state.eventName = value || "message";
    } else if (field === "data") {
      state.dataLines.push(value);
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) {
        const retryMs = Number(value);
        if (Number.isSafeInteger(retryMs) && retryMs >= 0) {
          onRetry?.(retryMs);
        }
      }
    }
  }

  return {
    feed(chunk: string): void {
      if (!chunk) return;
      state.buffer += chunk;
      let start = 0;
      for (let i = 0; i < state.buffer.length; i += 1) {
        if (state.buffer[i] === "\n") {
          processLine(state.buffer.slice(start, i));
          start = i + 1;
        }
      }
      if (start > 0) {
        state.buffer = state.buffer.slice(start);
      }
    },
    reset(): void {
      state.buffer = "";
      state.eventName = "message";
      state.dataLines = [];
    },
  };
}

function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Number.MAX_SAFE_INTEGER, seconds * 1_000);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }
  if (!/[A-Za-z]/.test(trimmed)) {
    return null;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const deltaMs = parsedDateMs - nowMs;
  return deltaMs >= 0 ? deltaMs : null;
}

export function createRelayStreamController(
  options: RelayStreamControllerOptions,
): RelayStreamController {
  const inactivityTimeoutMs =
    options.inactivityTimeoutMs ?? DEFAULT_RELAY_STREAM_INACTIVITY_TIMEOUT_MS;
  const reconnectBaseDelayMs = Math.max(
    0,
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS,
  );
  const reconnectMaxDelayMs = Math.max(
    0,
    options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS,
  );
  const maxReconnectAttempts =
    options.maxReconnectAttempts !== undefined && Number.isFinite(options.maxReconnectAttempts)
      ? Math.max(0, Math.floor(options.maxReconnectAttempts))
      : DEFAULT_MAX_RECONNECT_ATTEMPTS;

  let active = false;
  let open = false;
  let generation = 0;
  let reconnectAttempt = 0;
  let pendingRetryHintMs: number | null = null;
  let abortController: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearInactivityTimer(): void {
    if (inactivityTimer !== null) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
  }

  function abortCurrentConnection(): void {
    clearInactivityTimer();
    const controller = abortController;
    abortController = null;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // benign-catch: ignore AbortController.abort errors during stream teardown
      }
    }
    const reader = activeReader;
    activeReader = null;
    if (reader) {
      void reader.cancel().catch(() => {
        // benign-catch: ignore reader cancel errors during stream teardown
      });
    }
  }

  function markClosed(): void {
    if (!open) return;
    open = false;
    options.onClose();
  }

  function armInactivityWatchdog(gen: number): void {
    clearInactivityTimer();
    if (inactivityTimeoutMs <= 0) return;
    inactivityTimer = setTimeout(() => {
      inactivityTimer = null;
      if (!active || gen !== generation) return;
      abortCurrentConnection();
    }, inactivityTimeoutMs);
  }

  function scheduleReconnect(gen: number): void {
    if (!active || gen !== generation) return;
    clearReconnectTimer();
    if (reconnectAttempt >= maxReconnectAttempts) {
      pendingRetryHintMs = null;
      stop();
      return;
    }
    reconnectAttempt += 1;
    const rawRandom = Math.random();
    const randomUnit = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0.5;
    let delay: number;
    if (pendingRetryHintMs !== null) {
      const hintDelay = Math.min(reconnectMaxDelayMs, Math.max(0, pendingRetryHintMs));
      pendingRetryHintMs = null;
      const jitterWindow = Math.min(DEFAULT_RECONNECT_HINT_JITTER_MS, reconnectMaxDelayMs);
      const hintJitter = Math.floor(randomUnit * jitterWindow);
      delay = Math.min(reconnectMaxDelayMs, hintDelay + hintJitter);
    } else {
      const cappedExponentialDelay = Math.min(
        reconnectMaxDelayMs,
        reconnectBaseDelayMs * 2 ** Math.max(0, reconnectAttempt - 1),
      );
      delay = Math.min(reconnectMaxDelayMs, Math.floor(randomUnit * cappedExponentialDelay));
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!active || gen !== generation) return;
      void connect(gen);
    }, delay);
  }

  async function connect(gen: number): Promise<void> {
    if (!active || gen !== generation || !options.fetchFn) return;
    const payload = options.getRequestBody();
    if (!payload) return;

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    abortController = controller;

    let res: Response;
    try {
      res = await options.fetchFn(options.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      // benign-catch: stream fetch failure falls back to polling and schedules bounded retry
      if (!active || gen !== generation) return;
      abortCurrentConnection();
      markClosed();
      scheduleReconnect(gen);
      return;
    }

    if (!active || gen !== generation) {
      void res.body?.cancel?.().catch(() => {
        // benign-catch: ignore body cancel error on stale stream response
      });
      return;
    }

    if (
      res.status === 400 ||
      res.status === 401 ||
      res.status === 403 ||
      res.status === 404 ||
      res.status === 405 ||
      res.status === 410
    ) {
      let errCode: string | undefined;
      let hostEpoch: number | undefined;
      try {
        const errBody = (await res.json()) as { error?: unknown; hostEpoch?: unknown };
        if (typeof errBody?.error === "string") {
          errCode = errBody.error;
        }
        if (typeof errBody?.hostEpoch === "number" && Number.isFinite(errBody.hostEpoch)) {
          hostEpoch = errBody.hostEpoch;
        }
      } catch {
        // benign-catch: non-JSON terminal response still reports terminal HTTP status
      }
      if (!active || gen !== generation) return;
      const terminalStatus: RelayStreamTerminalStatus = res.status;
      stop();
      options.onTerminalError?.({
        status: terminalStatus,
        ...(errCode ? { error: errCode } : {}),
        ...(hostEpoch !== undefined ? { hostEpoch } : {}),
      });
      return;
    }

    const contentType = res.headers?.get?.("content-type")?.toLowerCase() ?? "";
    const body = res.body;
    if (
      !res.ok ||
      !contentType.includes("text/event-stream") ||
      !body ||
      typeof body.getReader !== "function"
    ) {
      if (!res.ok) {
        const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
        if (retryAfterMs !== null) {
          pendingRetryHintMs = retryAfterMs;
        }
      }
      void body?.cancel?.().catch(() => {
        // benign-catch: ignore body cancel error on non-SSE response
      });
      abortCurrentConnection();
      markClosed();
      scheduleReconnect(gen);
      return;
    }

    const reader = body.getReader();
    activeReader = reader;
    const decoder = new TextDecoder("utf-8");
    const parser = createSseFrameParser(
      (eventName, rawData) => {
        if (!active || gen !== generation) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // benign-catch: ignore malformed JSON payload in SSE frame
          if (eventName === "reconnect") {
            options.onEvent(eventName, {});
          }
          return;
        }
        options.onEvent(eventName, parsed);
      },
      (retryMs) => {
        if (!active || gen !== generation) return;
        pendingRetryHintMs = retryMs;
      },
    );

    reconnectAttempt = 0;
    if (!open) {
      open = true;
      options.onOpen();
    }
    armInactivityWatchdog(gen);

    try {
      while (active && gen === generation) {
        const result = await reader.read();
        if (!active || gen !== generation) break;
        if (result.done) break;
        armInactivityWatchdog(gen);
        if (result.value && result.value.byteLength > 0) {
          parser.feed(decoder.decode(result.value, { stream: true }));
        }
      }
      if (active && gen === generation) {
        const trailing = decoder.decode();
        if (trailing) {
          parser.feed(trailing);
        }
      }
    } catch {
      // benign-catch: SSE reader drop/abort triggers polling fallback and bounded reconnect
    } finally {
      if (gen === generation) {
        abortCurrentConnection();
        markClosed();
        if (active) {
          scheduleReconnect(gen);
        }
      }
    }
  }

  function start(): void {
    if (active || !options.fetchFn) return;
    active = true;
    reconnectAttempt = 0;
    pendingRetryHintMs = null;
    generation += 1;
    const gen = generation;
    void connect(gen);
  }

  function stop(): void {
    if (!active && !open && !abortController && !reconnectTimer) return;
    active = false;
    generation += 1;
    reconnectAttempt = 0;
    pendingRetryHintMs = null;
    clearReconnectTimer();
    abortCurrentConnection();
    markClosed();
  }

  return {
    get isOpen(): boolean {
      return open;
    },
    start,
    stop,
  };
}
