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
  createDefaultPeer,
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
}

export interface ResolvedTransportOptions {
  peerFactory: PeerFactory;
  broadcastChannelFactory: BroadcastChannelFactory;
  relayFetch: FetchLike | null;
  relayEndpoint: string;
  relayPollIntervalMs: number;
}

export function resolveTransportOptions(
  options: BaseTransportOptions = {},
): ResolvedTransportOptions {
  return {
    peerFactory: options.peerFactory ?? createDefaultPeer,
    broadcastChannelFactory: options.broadcastChannelFactory ?? createDefaultBroadcastChannel,
    relayFetch: options.relayFetch !== undefined ? options.relayFetch : createDefaultFetch(),
    relayEndpoint: options.relayEndpoint ?? RELAY_API_ENDPOINT,
    relayPollIntervalMs: options.relayPollIntervalMs ?? DEFAULT_RELAY_POLL_INTERVAL_MS,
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

export interface RelayPollController {
  readonly isInFlight: boolean;
  start(pollFn: () => Promise<void>, intervalMs: number, immediate?: boolean): void;
  stop(): void;
  run(task: () => Promise<void>): Promise<void>;
}

export function createRelayPollController(): RelayPollController {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  return {
    get isInFlight(): boolean {
      return inFlight;
    },

    start(pollFn: () => Promise<void>, intervalMs: number, immediate = true): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (intervalMs > 0) {
        timer = setInterval(() => {
          void pollFn();
        }, intervalMs);
      }
      if (immediate) {
        void pollFn();
      }
    },

    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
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
