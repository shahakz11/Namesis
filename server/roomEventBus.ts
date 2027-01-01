import { Redis } from "ioredis";
import { logRelayDiagnostic } from "./relayLogger.js";
import { type RedisPubSubClientLike, resolveConfiguredRelayStoreUrl } from "./store.js";

const DEFAULT_EVENT_BUS_KEY_PREFIX = "namesis:";
const DEFAULT_PUBLISH_COMMAND_TIMEOUT_MS = 5_000;
const DEFAULT_SUBSCRIBE_TIMEOUT_MS = 5_000;

interface RoomInboxEventMessage {
  readonly id: string;
  readonly seq: number;
  readonly senderId: string;
  readonly payload: unknown;
}

interface RoomOutboxEventMessage {
  readonly id: string;
  readonly seq: number;
  readonly payload: unknown;
}

interface RoomReactionEventEntry {
  readonly id: string;
  readonly seq: number;
  readonly payload: unknown;
}

export interface RoomBroadcastEvent {
  readonly type: "room_broadcast";
  readonly roomCode: string;
  readonly serverNow: number;
  readonly roomVersion?: number;
  readonly baseRoom?: Record<string, unknown>;
  readonly playerSubmissions?: Record<string, unknown>;
  readonly senderToPlayer?: Record<string, string>;
  readonly perSenderRooms?: Record<string, unknown>;
}

export type RoomEvent =
  | {
      readonly type: "inbox_message";
      readonly roomCode: string;
      readonly message: RoomInboxEventMessage;
      readonly presence?: Record<string, number>;
    }
  | {
      readonly type: "outbox_message";
      readonly roomCode: string;
      readonly targetSenderId: string;
      readonly message: RoomOutboxEventMessage;
    }
  | RoomBroadcastEvent
  | {
      readonly type: "reaction_burst";
      readonly roomCode: string;
      readonly reactions: readonly RoomReactionEventEntry[];
      readonly reactionSeq: number;
    }
  | {
      readonly type: "host_handoff";
      readonly roomCode: string;
      readonly targetSenderId: string;
      readonly targetPlayerId: string;
      readonly hostEpoch: number;
      readonly reason: "host_transfer" | "host_leave" | "host_close" | "auto_failover";
    }
  | {
      readonly type: "room_closed";
      readonly roomCode: string;
      readonly reason: "host_leave" | "host_close";
    }
  | {
      readonly type: "presence";
      readonly roomCode: string;
      readonly senderId: string;
      readonly lastSeen: number;
    }
  | {
      readonly type: "stream_superseded";
      readonly roomCode: string;
      readonly role: "host" | "client";
      readonly senderId?: string;
      readonly streamId: string;
    };

type RoomEventListener = (event: RoomEvent) => void;

/**
 * Pluggable pub/sub bus for room state events.
 * Uses RedisPubSubRoomEventBus when RELAY_STORE_URL or REDIS_URL is configured,
 * falling back to InProcessRoomEventBus in single-instance memory mode.
 */
export interface RoomEventBus {
  publish(roomCode: string, event: RoomEvent): void;
  subscribe(roomCode: string, listener: RoomEventListener): () => void;
  waitForSubscription?(roomCode: string): Promise<void>;
  getSubscriberCount?(roomCode?: string): number;
  close?(): Promise<void>;
}

interface CreateRedisPubSubRoomEventBusOptions {
  readonly keyPrefix?: string;
  readonly publisher?: RedisPubSubClientLike;
  readonly subscriber?: RedisPubSubClientLike;
  readonly subscribeTimeoutMs?: number;
}

class InProcessRoomEventBus implements RoomEventBus {
  private readonly rooms = new Map<string, Set<RoomEventListener>>();

  publish(roomCode: string, event: RoomEvent): void {
    const listeners = this.rooms.get(roomCode);
    if (!listeners || listeners.size === 0) return;

    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (err) {
        logRelayDiagnostic("server.room_event_bus.listener_error", err, {
          level: "warn",
          failureStage: "event_bus_publish",
        });
      }
    }
  }

  subscribe(roomCode: string, listener: RoomEventListener): () => void {
    let listeners = this.rooms.get(roomCode);
    if (!listeners) {
      listeners = new Set();
      this.rooms.set(roomCode, listeners);
    }
    listeners.add(listener);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.rooms.get(roomCode);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.rooms.delete(roomCode);
      }
    };
  }

  getSubscriberCount(roomCode?: string): number {
    if (roomCode !== undefined) {
      return this.rooms.get(roomCode)?.size ?? 0;
    }
    let total = 0;
    for (const listeners of this.rooms.values()) {
      total += listeners.size;
    }
    return total;
  }
}

function createRedisPublisherClient(url: string): RedisPubSubClientLike {
  const isTls = url.trim().toLowerCase().startsWith("rediss://");
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    commandTimeout: DEFAULT_PUBLISH_COMMAND_TIMEOUT_MS,
    ...(isTls ? { tls: {} } : {}),
  });
  return client as unknown as RedisPubSubClientLike;
}

function createRedisSubscriberClient(url: string): RedisPubSubClientLike {
  const isTls = url.trim().toLowerCase().startsWith("rediss://");
  // Subscriber connections stay blocked waiting for pub/sub frames:
  // maxRetriesPerRequest must be null and commandTimeout must be omitted.
  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(isTls ? { tls: {} } : {}),
  });
  return client as unknown as RedisPubSubClientLike;
}

export class RedisPubSubRoomEventBus implements RoomEventBus {
  private readonly rooms = new Map<string, Set<RoomEventListener>>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
  private readonly channelPrefix: string;
  private readonly subscribeTimeoutMs: number;
  private readonly publisher: RedisPubSubClientLike;
  private readonly subscriber: RedisPubSubClientLike;
  private closed = false;

  constructor(url: string, options?: CreateRedisPubSubRoomEventBusOptions) {
    const keyPrefix = options?.keyPrefix ?? DEFAULT_EVENT_BUS_KEY_PREFIX;
    this.channelPrefix = `${keyPrefix}events:room:`;
    this.subscribeTimeoutMs = Math.max(
      50,
      options?.subscribeTimeoutMs ?? DEFAULT_SUBSCRIBE_TIMEOUT_MS,
    );
    this.publisher = options?.publisher ?? createRedisPublisherClient(url);
    if (options?.subscriber) {
      this.subscriber = options.subscriber;
    } else if (options?.publisher && typeof options.publisher.duplicate === "function") {
      this.subscriber = options.publisher.duplicate({
        maxRetriesPerRequest: null,
        commandTimeout: undefined,
      });
    } else {
      this.subscriber = createRedisSubscriberClient(url);
    }

    this.attachClientListeners();
  }

  private channelForRoom(roomCode: string): string {
    return `${this.channelPrefix}${roomCode}`;
  }

  private attachClientListeners(): void {
    if (typeof this.subscriber.on === "function") {
      this.subscriber.on("message", (channel: unknown, rawMessage: unknown) => {
        if (this.closed) return;
        if (typeof channel !== "string" || typeof rawMessage !== "string") return;
        if (!channel.startsWith(this.channelPrefix)) return;
        const roomCode = channel.slice(this.channelPrefix.length);
        const listeners = this.rooms.get(roomCode);
        if (!listeners || listeners.size === 0) return;

        let parsed: RoomEvent;
        try {
          parsed = JSON.parse(rawMessage) as RoomEvent;
        } catch (err) {
          logRelayDiagnostic("server.room_event_bus.message_parse_error", err, {
            level: "warn",
            subsystem: "redis_event_bus",
            failureStage: "event_bus_message",
          });
          return;
        }

        for (const listener of [...listeners]) {
          try {
            listener(parsed);
          } catch (err) {
            logRelayDiagnostic("server.room_event_bus.listener_error", err, {
              level: "warn",
              subsystem: "redis_event_bus",
              failureStage: "event_bus_dispatch",
            });
          }
        }
      });

      this.subscriber.on("ready", () => {
        if (this.closed) return;
        const activeRooms = [...this.rooms.keys()];
        logRelayDiagnostic("server.room_event_bus.subscriber_ready", "Redis subscriber ready", {
          level: "info",
          subsystem: "redis_event_bus",
          totalCount: activeRooms.length,
        });
        if (activeRooms.length === 0) return;
        const channels = activeRooms.map((code) => this.channelForRoom(code));
        void this.subscriber.subscribe(...channels).catch((err: unknown) => {
          if (this.closed) return;
          logRelayDiagnostic("server.room_event_bus.resubscribe_error", err, {
            level: "warn",
            subsystem: "redis_event_bus",
            failureStage: "event_bus_resubscribe",
          });
        });
      });

      this.subscriber.on("reconnecting", () => {
        if (this.closed) return;
        logRelayDiagnostic(
          "server.room_event_bus.subscriber_reconnecting",
          "Redis subscriber reconnecting",
          {
            level: "warn",
            subsystem: "redis_event_bus",
            failureStage: "connection",
          },
        );
      });

      this.subscriber.on("close", () => {
        if (this.closed) return;
        logRelayDiagnostic("server.room_event_bus.subscriber_closed", "Redis subscriber closed", {
          level: "warn",
          subsystem: "redis_event_bus",
          failureStage: "connection",
        });
      });

      this.subscriber.on("error", (err: unknown) => {
        if (this.closed) return;
        logRelayDiagnostic("server.room_event_bus.subscriber_error", err, {
          level: "warn",
          subsystem: "redis_event_bus",
          failureStage: "connection",
        });
      });
    }

    if (typeof this.publisher.on === "function") {
      this.publisher.on("reconnecting", () => {
        if (this.closed) return;
        logRelayDiagnostic(
          "server.room_event_bus.publisher_reconnecting",
          "Redis publisher reconnecting",
          {
            level: "warn",
            subsystem: "redis_event_bus",
            failureStage: "connection",
          },
        );
      });

      this.publisher.on("error", (err: unknown) => {
        if (this.closed) return;
        logRelayDiagnostic("server.room_event_bus.publisher_error", err, {
          level: "warn",
          subsystem: "redis_event_bus",
          failureStage: "connection",
        });
      });
    }
  }

  publish(roomCode: string, event: RoomEvent): void {
    if (this.closed) return;
    let serialized: string;
    try {
      serialized = JSON.stringify(event);
    } catch (err) {
      logRelayDiagnostic("server.room_event_bus.serialize_error", err, {
        level: "warn",
        subsystem: "redis_event_bus",
        failureStage: "event_bus_publish",
      });
      return;
    }

    const channel = this.channelForRoom(roomCode);
    void this.publisher.publish(channel, serialized).catch((err: unknown) => {
      if (this.closed) return;
      logRelayDiagnostic("server.room_event_bus.publish_error", err, {
        level: "warn",
        subsystem: "redis_event_bus",
        failureStage: "event_bus_publish",
      });
    });
  }

  subscribe(roomCode: string, listener: RoomEventListener): () => void {
    if (this.closed) {
      return () => {};
    }
    let listeners = this.rooms.get(roomCode);
    const isFirstListener = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.rooms.set(roomCode, listeners);
    }
    listeners.add(listener);

    if (isFirstListener) {
      const channel = this.channelForRoom(roomCode);
      const subscribePromise: Promise<void> = Promise.resolve()
        .then(() => this.subscriber.subscribe(channel))
        .then(
          () => {
            if (this.pendingSubscribes.get(roomCode) === subscribePromise) {
              this.pendingSubscribes.delete(roomCode);
            }
          },
          (err: unknown) => {
            if (this.pendingSubscribes.get(roomCode) === subscribePromise) {
              this.pendingSubscribes.delete(roomCode);
            }
            if (!this.closed) {
              logRelayDiagnostic("server.room_event_bus.subscribe_error", err, {
                level: "warn",
                subsystem: "redis_event_bus",
                failureStage: "event_bus_subscribe",
              });
            }
          },
        );
      this.pendingSubscribes.set(roomCode, subscribePromise);
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.rooms.get(roomCode);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.rooms.delete(roomCode);
        this.pendingSubscribes.delete(roomCode);
        if (!this.closed) {
          const channel = this.channelForRoom(roomCode);
          void this.subscriber.unsubscribe(channel).catch((err: unknown) => {
            if (this.closed) return;
            logRelayDiagnostic("server.room_event_bus.unsubscribe_error", err, {
              level: "warn",
              subsystem: "redis_event_bus",
              failureStage: "event_bus_unsubscribe",
            });
          });
        }
      }
    };
  }

  async waitForSubscription(roomCode: string): Promise<void> {
    if (this.closed) return;
    const pending = this.pendingSubscribes.get(roomCode);
    if (!pending) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logRelayDiagnostic(
              "server.room_event_bus.subscribe_timeout",
              new Error("Redis SUBSCRIBE readiness timed out"),
              {
                level: "warn",
                subsystem: "redis_event_bus",
                failureStage: "event_bus_subscribe",
              },
            );
            resolve();
          }, this.subscribeTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  getSubscriberCount(roomCode?: string): number {
    if (roomCode !== undefined) {
      return this.rooms.get(roomCode)?.size ?? 0;
    }
    let total = 0;
    for (const listeners of this.rooms.values()) {
      total += listeners.size;
    }
    return total;
  }

  private async closeClient(
    client: RedisPubSubClientLike,
    role: "publisher" | "subscriber",
  ): Promise<void> {
    try {
      await client.quit();
    } catch (err) {
      logRelayDiagnostic("server.room_event_bus.redis_close", err, {
        level: "warn",
        subsystem: "redis_event_bus",
        failureStage: `close_${role}`,
      });
      try {
        client.disconnect(false);
      } catch {
        // benign-catch: disconnect fallback during shutdown may fail if socket is already closed
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rooms.clear();
    this.pendingSubscribes.clear();
    await Promise.all([
      this.closeClient(this.subscriber, "subscriber"),
      this.closeClient(this.publisher, "publisher"),
    ]);
  }
}

export function createInProcessRoomEventBus(): RoomEventBus {
  return new InProcessRoomEventBus();
}

export function createRedisPubSubRoomEventBus(
  url: string,
  options?: CreateRedisPubSubRoomEventBusOptions,
): RedisPubSubRoomEventBus {
  return new RedisPubSubRoomEventBus(url, options);
}

const defaultInProcessRoomEventBus: RoomEventBus = createInProcessRoomEventBus();
let eventBusOverrideForTests: RoomEventBus | null = null;
let activeConfiguredRoomEventBus: RoomEventBus | null = null;
let activeConfiguredRoomEventBusUrl: string | null = null;

export function getRoomEventBus(): RoomEventBus {
  if (eventBusOverrideForTests !== null) {
    return eventBusOverrideForTests;
  }
  const configuredUrl = resolveConfiguredRelayStoreUrl();
  if (configuredUrl === null) {
    if (
      activeConfiguredRoomEventBus !== null &&
      activeConfiguredRoomEventBus !== defaultInProcessRoomEventBus
    ) {
      void activeConfiguredRoomEventBus.close?.();
      activeConfiguredRoomEventBus = null;
      activeConfiguredRoomEventBusUrl = null;
    }
    return defaultInProcessRoomEventBus;
  }
  if (activeConfiguredRoomEventBus !== null && activeConfiguredRoomEventBusUrl === configuredUrl) {
    return activeConfiguredRoomEventBus;
  }
  if (
    activeConfiguredRoomEventBus !== null &&
    activeConfiguredRoomEventBus !== defaultInProcessRoomEventBus
  ) {
    void activeConfiguredRoomEventBus.close?.();
  }
  activeConfiguredRoomEventBusUrl = configuredUrl;
  activeConfiguredRoomEventBus = createRedisPubSubRoomEventBus(configuredUrl);
  return activeConfiguredRoomEventBus;
}

export function setRoomEventBusForTests(bus: RoomEventBus | null): void {
  eventBusOverrideForTests = bus;
}

export async function closeRoomEventBus(): Promise<void> {
  const busesToClose: RoomEventBus[] = [];
  if (activeConfiguredRoomEventBus !== null) {
    busesToClose.push(activeConfiguredRoomEventBus);
    activeConfiguredRoomEventBus = null;
    activeConfiguredRoomEventBusUrl = null;
  }
  if (eventBusOverrideForTests !== null && typeof eventBusOverrideForTests.close === "function") {
    busesToClose.push(eventBusOverrideForTests);
  }
  for (const bus of busesToClose) {
    await bus.close?.();
  }
}
