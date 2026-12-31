import { logRelayDiagnostic } from "./relayLogger.js";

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
      readonly reason: "host_transfer" | "host_leave" | "host_close";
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
    };

type RoomEventListener = (event: RoomEvent) => void;

/**
 * Pluggable pub/sub bus for room state events.
 * Default implementation is in-process; a Redis pub/sub adapter can implement
 * this exact contract when scaling across multiple Cloud Run instances.
 */
export interface RoomEventBus {
  publish(roomCode: string, event: RoomEvent): void;
  subscribe(roomCode: string, listener: RoomEventListener): () => void;
  getSubscriberCount?(roomCode?: string): number;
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

export function createInProcessRoomEventBus(): RoomEventBus {
  return new InProcessRoomEventBus();
}

const defaultRoomEventBus: RoomEventBus = createInProcessRoomEventBus();
let activeRoomEventBus: RoomEventBus = defaultRoomEventBus;

export function getRoomEventBus(): RoomEventBus {
  return activeRoomEventBus;
}

export function setRoomEventBusForTests(bus: RoomEventBus | null): void {
  activeRoomEventBus = bus ?? defaultRoomEventBus;
}
