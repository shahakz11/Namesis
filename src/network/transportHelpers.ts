/**
 * Internal shared lifecycle helpers for client and host transports.
 *
 * Intentionally NOT re-exported from `src/network/index.ts`.
 */

import {
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  createDefaultBroadcastChannel,
  createDefaultFetch,
  DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  DEFAULT_RELAY_POLL_INTERVAL_MS,
  type FetchLike,
  type PeerFactory,
  RELAY_API_ENDPOINT,
} from "./protocol";

export interface BaseTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory?: BroadcastChannelFactory;
  relayFetch?: FetchLike | null;
  relayEndpoint?: string;
  relayPollIntervalMs?: number;
  relayHiddenPollIntervalMs?: number;
}

export interface ResolvedTransportOptions {
  peerFactory?: PeerFactory;
  broadcastChannelFactory: BroadcastChannelFactory;
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayPollIntervalMs: number;
  relayHiddenPollIntervalMs: number;
}

export function resolveTransportOptions(
  options: BaseTransportOptions = {},
): ResolvedTransportOptions {
  return {
    peerFactory: options.peerFactory,
    broadcastChannelFactory: options.broadcastChannelFactory ?? createDefaultBroadcastChannel,
    relayFetch: options.relayFetch !== undefined ? options.relayFetch : createDefaultFetch(),
    relayEndpoint: options.relayEndpoint ?? RELAY_API_ENDPOINT,
    relayPollIntervalMs: options.relayPollIntervalMs ?? DEFAULT_RELAY_POLL_INTERVAL_MS,
    relayHiddenPollIntervalMs:
      options.relayHiddenPollIntervalMs ?? DEFAULT_RELAY_HIDDEN_POLL_INTERVAL_MS,
  };
}

export function teardownBroadcastChannel(
  channel: BroadcastChannelLike | null,
  closeEnvelope?: BroadcastEnvelope,
): void {
  if (!channel) return;

  if (closeEnvelope) {
    try {
      channel.postMessage(closeEnvelope);
    } catch {
      // Ignore
    }
  }

  channel.onmessage = null;
  try {
    channel.close();
  } catch {
    // Ignore
  }
}

export function rememberBoundedId(seenIds: Set<string>, id: string, maxEntries = 500): boolean {
  if (seenIds.has(id)) return false;
  seenIds.add(id);
  if (seenIds.size > maxEntries) {
    const oldest = seenIds.values().next().value;
    if (oldest !== undefined) {
      seenIds.delete(oldest);
    }
  }
  return true;
}

export interface RelayPollController {
  readonly isInFlight: boolean;
  start(
    pollFn: () => Promise<void>,
    intervalMs: number,
    immediate?: boolean,
    hiddenIntervalMs?: number,
  ): void;
  stop(): void;
  run(task: () => Promise<void>): Promise<void>;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function createRelayPollController(): RelayPollController {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let activePollFn: (() => Promise<void>) | null = null;
  let activeIntervalMs = 0;
  let activeHiddenIntervalMs = 0;
  let currentScheduledIntervalMs: number | null = null;
  let wasHidden = false;
  let visibilityListener: (() => void) | null = null;

  function clearPollTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    currentScheduledIntervalMs = null;
  }

  function detachVisibilityListener(): void {
    if (visibilityListener && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", visibilityListener);
    }
    visibilityListener = null;
  }

  function getEffectiveIntervalMs(): number {
    if (activeIntervalMs <= 0) return 0;
    if (isDocumentHidden() && activeHiddenIntervalMs > 0) {
      return Math.max(activeIntervalMs, activeHiddenIntervalMs);
    }
    return activeIntervalMs;
  }

  function schedulePollTimer(): void {
    const effectiveMs = getEffectiveIntervalMs();
    if (effectiveMs <= 0 || !activePollFn) {
      clearPollTimer();
      return;
    }
    if (timer !== null && currentScheduledIntervalMs === effectiveMs) {
      return;
    }
    clearPollTimer();
    const pollFn = activePollFn;
    currentScheduledIntervalMs = effectiveMs;
    timer = setInterval(() => {
      void pollFn();
    }, effectiveMs);
  }

  return {
    get isInFlight(): boolean {
      return inFlight;
    },

    start(
      pollFn: () => Promise<void>,
      intervalMs: number,
      immediate = true,
      hiddenIntervalMs?: number,
    ): void {
      clearPollTimer();
      detachVisibilityListener();

      activePollFn = pollFn;
      activeIntervalMs = intervalMs;
      activeHiddenIntervalMs = hiddenIntervalMs ?? 0;
      wasHidden = isDocumentHidden();

      if (intervalMs > 0) {
        schedulePollTimer();
        if (typeof document !== "undefined") {
          visibilityListener = () => {
            const hiddenNow = isDocumentHidden();
            schedulePollTimer();
            if (wasHidden && !hiddenNow && activePollFn) {
              void activePollFn();
            }
            wasHidden = hiddenNow;
          };
          document.addEventListener("visibilitychange", visibilityListener);
        }
      }

      if (immediate) {
        void pollFn();
      }
    },

    stop(): void {
      clearPollTimer();
      detachVisibilityListener();
      activePollFn = null;
      activeIntervalMs = 0;
      activeHiddenIntervalMs = 0;
      wasHidden = false;
      inFlight = false;
    },

    async run(task: () => Promise<void>): Promise<void> {
      if (inFlight) return;
      inFlight = true;
      try {
        await task();
      } finally {
        inFlight = false;
      }
    },
  };
}
