// @vitest-environment node
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openSseStream,
  postRoom,
  type SseTestClient,
  startServer,
  stopServer,
} from "../tests/helpers/roomStreamTestHarness";
import { registerServerLifecycle } from "./index.js";
import {
  type RelayLogRecord,
  setRelayLogLevelForTests,
  setRelayLogSinkForTests,
} from "./relayLogger.js";
import {
  clearPresenceCacheForTests,
  HOST_FAILOVER_GRACE_MS,
  resetMemoryStoreForTests,
} from "./room.js";
import {
  closeRoomEventBus,
  createRedisPubSubRoomEventBus,
  getRoomEventBus,
  RedisPubSubRoomEventBus,
  type RoomEvent,
  setRoomEventBusForTests,
} from "./roomEventBus.js";
import type { RedisPubSubClientLike } from "./store.js";

/**
 * In-memory Redis Pub/Sub broker connecting multiple FakeRedisPubSubClient
 * instances to emulate cross-instance Redis Pub/Sub fan-out deterministically.
 */
class FakeRedisPubSubBroker {
  private readonly channels = new Map<string, Set<FakeRedisPubSubClient>>();

  subscribe(client: FakeRedisPubSubClient, channel: string): void {
    let subs = this.channels.get(channel);
    if (!subs) {
      subs = new Set();
      this.channels.set(channel, subs);
    }
    subs.add(client);
  }

  unsubscribe(client: FakeRedisPubSubClient, channel: string): void {
    const subs = this.channels.get(channel);
    if (!subs) return;
    subs.delete(client);
    if (subs.size === 0) {
      this.channels.delete(channel);
    }
  }

  publish(channel: string, message: string): number {
    const subs = this.channels.get(channel);
    if (!subs || subs.size === 0) return 0;
    let delivered = 0;
    for (const sub of [...subs]) {
      delivered += 1;
      sub.emit("message", channel, message);
    }
    return delivered;
  }

  removeClient(client: FakeRedisPubSubClient): void {
    for (const [channel, subs] of this.channels.entries()) {
      subs.delete(client);
      if (subs.size === 0) {
        this.channels.delete(channel);
      }
    }
  }
}

class FakeRedisPubSubClient implements RedisPubSubClientLike {
  status = "ready";
  readonly subscribedChannels = new Set<string>();
  readonly subscribeCalls: string[][] = [];
  readonly unsubscribeCalls: string[][] = [];
  readonly publishCalls: Array<{ channel: string; message: string }> = [];
  readonly duplicateCalls: Array<Record<string, unknown> | undefined> = [];
  quitCount = 0;
  disconnectCount = 0;
  publishError: Error | null = null;
  subscribeError: Error | null = null;
  unsubscribeError: Error | null = null;
  quitError: Error | null = null;
  subscribeBarrier: Promise<void> | null = null;
  onSubscribeAck?: (channels: string[]) => void;

  private readonly emitter = new EventEmitter();

  constructor(private readonly broker: FakeRedisPubSubBroker) {}

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.emitter.off(event, listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    this.emitter.emit(event, ...args);
  }

  async publish(channel: string, message: string): Promise<number> {
    this.publishCalls.push({ channel, message });
    if (this.publishError) {
      throw this.publishError;
    }
    return this.broker.publish(channel, message);
  }

  async subscribe(...channels: string[]): Promise<number> {
    this.subscribeCalls.push(channels);
    if (this.subscribeBarrier) {
      await this.subscribeBarrier;
    }
    if (this.subscribeError) {
      throw this.subscribeError;
    }
    for (const ch of channels) {
      this.subscribedChannels.add(ch);
      this.broker.subscribe(this, ch);
    }
    this.onSubscribeAck?.(channels);
    return this.subscribedChannels.size;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    this.unsubscribeCalls.push(channels);
    if (this.unsubscribeError) {
      throw this.unsubscribeError;
    }
    for (const ch of channels) {
      this.subscribedChannels.delete(ch);
      this.broker.unsubscribe(this, ch);
    }
    return this.subscribedChannels.size;
  }

  duplicate(options?: Record<string, unknown>): FakeRedisPubSubClient {
    this.duplicateCalls.push(options);
    return new FakeRedisPubSubClient(this.broker);
  }

  async quit(): Promise<string> {
    this.quitCount += 1;
    this.status = "end";
    this.subscribedChannels.clear();
    this.broker.removeClient(this);
    if (this.quitError) {
      throw this.quitError;
    }
    return "OK";
  }

  disconnect(_reconnect?: boolean): void {
    this.disconnectCount += 1;
    this.status = "end";
    this.subscribedChannels.clear();
    this.broker.removeClient(this);
  }
}

function createFakeBusPair(
  broker: FakeRedisPubSubBroker,
  options?: { keyPrefix?: string; subscribeTimeoutMs?: number },
): {
  bus: RedisPubSubRoomEventBus;
  publisher: FakeRedisPubSubClient;
  subscriber: FakeRedisPubSubClient;
} {
  const publisher = new FakeRedisPubSubClient(broker);
  const subscriber = new FakeRedisPubSubClient(broker);
  const bus = createRedisPubSubRoomEventBus("redis://127.0.0.1:6379", {
    publisher,
    subscriber,
    ...(options?.keyPrefix !== undefined ? { keyPrefix: options.keyPrefix } : {}),
    ...(options?.subscribeTimeoutMs !== undefined
      ? { subscribeTimeoutMs: options.subscribeTimeoutMs }
      : {}),
  });
  return { bus, publisher, subscriber };
}

describe("RedisPubSubRoomEventBus unit & cross-instance SSE integration", () => {
  const activeServers: Server[] = [];
  const activeStreams: SseTestClient[] = [];
  const activeBuses: RedisPubSubRoomEventBus[] = [];
  const savedRelayStoreUrl = process.env["RELAY_STORE_URL"];
  const savedRedisUrl = process.env["REDIS_URL"];

  beforeEach(() => {
    delete process.env["RELAY_STORE_URL"];
    delete process.env["REDIS_URL"];
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
    setRoomEventBusForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setRelayLogSinkForTests(null);
    setRelayLogLevelForTests(null);
    for (const s of activeStreams.splice(0)) {
      s.close();
    }
    for (const server of activeServers.splice(0)) {
      await stopServer(server);
    }
    for (const bus of activeBuses.splice(0)) {
      await bus.close();
    }
    await closeRoomEventBus();
    setRoomEventBusForTests(null);
    if (savedRelayStoreUrl === undefined) {
      delete process.env["RELAY_STORE_URL"];
    } else {
      process.env["RELAY_STORE_URL"] = savedRelayStoreUrl;
    }
    if (savedRedisUrl === undefined) {
      delete process.env["REDIS_URL"];
    } else {
      process.env["REDIS_URL"] = savedRedisUrl;
    }
    resetMemoryStoreForTests();
    clearPresenceCacheForTests();
  });

  it("subscribes dynamically on first local listener, unsubscribes on last listener, and holds zero channels when empty", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus, subscriber } = createFakeBusPair(broker, { keyPrefix: "custom:" });
    activeBuses.push(bus);

    expect(subscriber.subscribedChannels.size).toBe(0);
    expect(bus.getSubscriberCount()).toBe(0);

    const receivedA: RoomEvent[] = [];
    const receivedB: RoomEvent[] = [];
    const unsub1 = bus.subscribe("ROOM1", (ev) => receivedA.push(ev));
    await bus.waitForSubscription("ROOM1");

    expect(subscriber.subscribedChannels).toEqual(new Set(["custom:events:room:ROOM1"]));
    expect(subscriber.subscribeCalls).toEqual([["custom:events:room:ROOM1"]]);
    expect(bus.getSubscriberCount("ROOM1")).toBe(1);

    // Second local listener for the same room must not issue a duplicate SUBSCRIBE
    const unsub2 = bus.subscribe("ROOM1", (ev) => receivedB.push(ev));
    await bus.waitForSubscription("ROOM1");
    expect(subscriber.subscribeCalls).toHaveLength(1);
    expect(bus.getSubscriberCount("ROOM1")).toBe(2);

    const presenceEvent: RoomEvent = {
      type: "presence",
      roomCode: "ROOM1",
      senderId: "sender_a",
      lastSeen: 12345,
    };
    bus.publish("ROOM1", presenceEvent);
    await Promise.resolve();

    expect(receivedA).toEqual([presenceEvent]);
    expect(receivedB).toEqual([presenceEvent]);

    // Removing first listener keeps channel active
    unsub1();
    expect(subscriber.unsubscribeCalls).toHaveLength(0);
    expect(subscriber.subscribedChannels.size).toBe(1);

    // Removing last listener unsubscribes from Redis channel
    unsub2();
    await Promise.resolve();
    expect(subscriber.unsubscribeCalls).toEqual([["custom:events:room:ROOM1"]]);
    expect(subscriber.subscribedChannels.size).toBe(0);
    expect(bus.getSubscriberCount()).toBe(0);
  });

  it("duplicates publisher with subscriber-safe options when subscriber is omitted", async () => {
    const broker = new FakeRedisPubSubBroker();
    const publisher = new FakeRedisPubSubClient(broker);
    const bus = createRedisPubSubRoomEventBus("redis://127.0.0.1:6379", { publisher });
    activeBuses.push(bus);

    expect(publisher.duplicateCalls).toHaveLength(1);
    expect(publisher.duplicateCalls[0]).toEqual({
      maxRetriesPerRequest: null,
      commandTimeout: undefined,
    });
  });

  it("re-subscribes all active room channels when subscriber emits ready after disconnect", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus, subscriber } = createFakeBusPair(broker);
    activeBuses.push(bus);

    const logs: RelayLogRecord[] = [];
    setRelayLogLevelForTests("info");
    setRelayLogSinkForTests((_line, rec) => logs.push(rec));

    const received: RoomEvent[] = [];
    const unsub1 = bus.subscribe("AAA11", (ev) => received.push(ev));
    const unsub2 = bus.subscribe("BBB22", (ev) => received.push(ev));
    await Promise.all([bus.waitForSubscription("AAA11"), bus.waitForSubscription("BBB22")]);

    // Simulate Redis disconnect clearing server-side subscriptions
    subscriber.subscribedChannels.clear();
    broker.removeClient(subscriber);
    subscriber.emit("close");
    subscriber.emit("reconnecting");

    // Emit ready -> bus must automatically re-subscribe all active rooms
    subscriber.emit("ready");
    await Promise.resolve();

    expect(subscriber.subscribedChannels).toEqual(
      new Set(["namesis:events:room:AAA11", "namesis:events:room:BBB22"]),
    );

    const ev: RoomEvent = {
      type: "presence",
      roomCode: "BBB22",
      senderId: "s1",
      lastSeen: 999,
    };
    bus.publish("BBB22", ev);
    await Promise.resolve();
    expect(received).toEqual([ev]);

    const scopes = logs.filter((r) => r.event === "relay.diagnostic").map((r) => r.scope);
    expect(scopes).toContain("server.room_event_bus.subscriber_closed");
    expect(scopes).toContain("server.room_event_bus.subscriber_reconnecting");
    expect(scopes).toContain("server.room_event_bus.subscriber_ready");

    unsub1();
    unsub2();
  });

  it("keeps publish non-blocking on Redis error, handles invalid JSON, and falls back to disconnect on quit failure", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus, publisher, subscriber } = createFakeBusPair(broker);
    activeBuses.push(bus);

    const logs: RelayLogRecord[] = [];
    setRelayLogLevelForTests("warn");
    setRelayLogSinkForTests((_line, rec) => logs.push(rec));

    const received: RoomEvent[] = [];
    const unsub = bus.subscribe("ERR01", (ev) => received.push(ev));
    await bus.waitForSubscription("ERR01");

    // Transient publish error logs warning and does not throw
    publisher.publishError = new Error("READONLY You can't write against a read only replica");
    expect(() =>
      bus.publish("ERR01", {
        type: "presence",
        roomCode: "ERR01",
        senderId: "s1",
        lastSeen: 100,
      }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    publisher.publishError = null;

    // Invalid JSON message on channel logs warning without crashing
    subscriber.emit("message", "namesis:events:room:ERR01", "{not-valid-json");
    expect(received).toHaveLength(0);

    // Close falls back to disconnect(false) when quit rejects
    subscriber.quitError = new Error("socket already closed");
    publisher.quitError = new Error("socket already closed");
    await bus.close();
    expect(subscriber.quitCount).toBe(1);
    expect(publisher.quitCount).toBe(1);
    expect(subscriber.disconnectCount).toBe(1);
    expect(publisher.disconnectCount).toBe(1);

    const scopes = logs.filter((r) => r.event === "relay.diagnostic").map((r) => r.scope);
    expect(scopes).toContain("server.room_event_bus.publish_error");
    expect(scopes).toContain("server.room_event_bus.message_parse_error");
    expect(scopes).toContain("server.room_event_bus.redis_close");

    unsub();
  });

  it("selects RedisPubSubRoomEventBus automatically when RELAY_STORE_URL or REDIS_URL is configured and falls back to InProcessRoomEventBus when unset", async () => {
    const memoryBus = getRoomEventBus();
    expect(memoryBus).not.toBeInstanceOf(RedisPubSubRoomEventBus);

    process.env["RELAY_STORE_URL"] = "redis://127.0.0.1:1";
    const redisBusPrimary = getRoomEventBus();
    expect(redisBusPrimary).toBeInstanceOf(RedisPubSubRoomEventBus);
    await closeRoomEventBus();

    delete process.env["RELAY_STORE_URL"];
    process.env["REDIS_URL"] = "redis://127.0.0.1:1";
    const redisBusFallback = getRoomEventBus();
    expect(redisBusFallback).toBeInstanceOf(RedisPubSubRoomEventBus);
    await closeRoomEventBus();

    delete process.env["REDIS_URL"];
    const backToMemory = getRoomEventBus();
    expect(backToMemory).not.toBeInstanceOf(RedisPubSubRoomEventBus);
  });

  it("delivers inbox_message, outbox_message, room_broadcast, reaction_burst, host_handoff, room_closed, and presence across two RoomStreamManager instances", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus: busA, subscriber: subA } = createFakeBusPair(broker);
    const { bus: busB, subscriber: subB } = createFakeBusPair(broker);
    activeBuses.push(busA, busB);

    const serverA = await startServer({ roomStreamOptions: { eventBus: busA } });
    const serverB = await startServer({ roomStreamOptions: { eventBus: busB } });
    activeServers.push(serverA.server, serverB.server);

    const hostToken = "host_tok_xinst_12345";
    setRoomEventBusForTests(busA);
    expect(
      (await postRoom(serverA.baseUrl, { action: "host_open", code: "XINST", hostToken })).status,
    ).toBe(200);

    const joinRes = await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "XINST",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"]);

    // Host SSE connects to Instance A; Client SSE connects to Instance B
    const hostStream = await openSseStream(serverA.baseUrl, {
      role: "host",
      code: "XINST",
      hostToken,
      afterSeq: 1,
    });
    const clientStream = await openSseStream(serverB.baseUrl, {
      role: "client",
      code: "XINST",
      senderId: "sender_alice",
      clientToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    activeStreams.push(hostStream, clientStream);
    await hostStream.waitForEvent((e) => e.event === "connected");
    await clientStream.waitForEvent((e) => e.event === "connected");

    expect(subA.subscribedChannels).toEqual(new Set(["namesis:events:room:XINST"]));
    expect(subB.subscribedChannels).toEqual(new Set(["namesis:events:room:XINST"]));

    // 1. inbox_message: client sends on Instance B -> host on Instance A receives inbox
    setRoomEventBusForTests(busB);
    const sendRes = await postRoom(serverB.baseUrl, {
      action: "client_send",
      code: "XINST",
      senderId: "sender_alice",
      clientToken,
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    expect(sendRes.status).toBe(200);
    const inboxEv = await hostStream.waitForEvent((e) => e.event === "inbox");
    expect((inboxEv.data["messages"] as Array<Record<string, unknown>>)[0]?.["senderId"]).toBe(
      "sender_alice",
    );

    // 2. presence: published on Instance B -> host on Instance A receives presence
    const presenceTs = Date.now() + 60_000;
    busB.publish("XINST", {
      type: "presence",
      roomCode: "XINST",
      senderId: "sender_alice",
      lastSeen: presenceTs,
    });
    const presenceEv = await hostStream.waitForEvent(
      (e) =>
        e.event === "presence" &&
        (e.data["presence"] as Record<string, number> | undefined)?.["sender_alice"] === presenceTs,
    );
    expect((presenceEv.data["presence"] as Record<string, number>)["sender_alice"]).toBe(
      presenceTs,
    );

    // 3. outbox_message: host sends on Instance A -> client on Instance B receives outbox
    setRoomEventBusForTests(busA);
    await postRoom(serverA.baseUrl, {
      action: "host_send",
      code: "XINST",
      hostToken,
      targetSenderId: "sender_alice",
      payload: { type: "JOIN_ACK", accepted: true, playerId: "p_alice" },
    });
    const outboxEv = await clientStream.waitForEvent((e) => e.event === "outbox");
    expect((outboxEv.data["messages"] as Array<Record<string, unknown>>).length).toBe(1);

    // 4. room_broadcast: host broadcasts on Instance A -> client on Instance B receives room_sync
    await postRoom(serverA.baseUrl, {
      action: "host_broadcast",
      code: "XINST",
      hostToken,
      serverNow: Date.now(),
      baseRoom: { code: "XINST", phase: "input", round: 1, version: 5, updatedAt: Date.now() },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_alice: "p_alice" },
    });
    const syncEv = await clientStream.waitForEvent((e) => e.event === "room_sync");
    expect(syncEv.data["roomSync"]).toBeTruthy();

    // 5. reaction_burst: host broadcasts reaction on Instance A -> client on Instance B receives reactions
    await postRoom(serverA.baseUrl, {
      action: "host_broadcast_reaction",
      code: "XINST",
      hostToken,
      reactions: [
        {
          type: "REACTION_BURST",
          playerId: "p_alice",
          nickname: "אליס",
          avatarEmoji: "🦊",
          avatarColor: "indigo",
          emoji: "🔥",
          sentAt: Date.now(),
        },
      ],
    });
    const reactEv = await clientStream.waitForEvent((e) => e.event === "reactions");
    expect((reactEv.data["reactions"] as unknown[]).length).toBe(1);

    // 6. host_handoff: published on Instance B -> host on Instance A receives host_superseded
    busB.publish("XINST", {
      type: "host_handoff",
      roomCode: "XINST",
      targetSenderId: "sender_bob",
      targetPlayerId: "p_bob",
      hostEpoch: 2,
      reason: "host_transfer",
    });
    const supersededEv = await hostStream.waitForEvent((e) => e.event === "host_superseded");
    expect(supersededEv.data["hostEpoch"]).toBe(2);
    const migratingEv = await clientStream.waitForEvent((e) => e.event === "host_migrating");
    expect(migratingEv.data["hostEpoch"]).toBe(2);

    // 7. room_closed: published on Instance A -> client on Instance B receives room_closed and closes
    busA.publish("XINST", {
      type: "room_closed",
      roomCode: "XINST",
      reason: "host_close",
    });
    const closedEv = await clientStream.waitForEvent((e) => e.event === "room_closed");
    expect(closedEv.data["closed"]).toBe(true);
    await clientStream.waitForClose();
  });

  it("waits for Redis SUBSCRIBE confirmation before catch-up and buffers events between SUBSCRIBE ack and catch-up completion without drops or duplicates", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus: busA, subscriber: subA } = createFakeBusPair(broker);
    const { bus: busB } = createFakeBusPair(broker);
    activeBuses.push(busA, busB);

    const serverA = await startServer({ roomStreamOptions: { eventBus: busA } });
    activeServers.push(serverA.server);

    const hostToken = "host_tok_buf_12345";
    await postRoom(serverA.baseUrl, { action: "host_open", code: "BUF01", hostToken });
    await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "BUF01",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });

    // Gate SUBSCRIBE acknowledgement and publish both a duplicate (seq 1) and a new (seq 2)
    // right as SUBSCRIBE acknowledges (before catch-up finishes)
    let releaseSubscribe!: () => void;
    subA.subscribeBarrier = new Promise<void>((resolve) => {
      releaseSubscribe = resolve;
    });
    subA.onSubscribeAck = () => {
      // Duplicate of seq 1 (already in catch-up) + fresh seq 2
      busB.publish("BUF01", {
        type: "inbox_message",
        roomCode: "BUF01",
        message: { id: "dup-1", seq: 1, senderId: "sender_alice", payload: { type: "DUP" } },
      });
      busB.publish("BUF01", {
        type: "inbox_message",
        roomCode: "BUF01",
        message: { id: "fresh-2", seq: 2, senderId: "sender_alice", payload: { type: "FRESH" } },
      });
    };

    const streamPromise = openSseStream(serverA.baseUrl, {
      role: "host",
      code: "BUF01",
      hostToken,
      afterSeq: 0,
    });

    // Give the request time to reach waitForSubscription
    await new Promise((r) => setTimeout(r, 25));
    expect(subA.subscribeCalls).toEqual([["namesis:events:room:BUF01"]]);

    releaseSubscribe();
    const hostStream = await streamPromise;
    activeStreams.push(hostStream);

    await hostStream.waitForEvent((e) => {
      if (e.event !== "inbox") return false;
      const msgs = e.data["messages"] as Array<Record<string, unknown>>;
      return msgs.some((m) => m["seq"] === 2);
    });

    const allSeqs = hostStream.events
      .filter((e) => e.event === "inbox")
      .flatMap((e) => (e.data["messages"] as Array<Record<string, unknown>>).map((m) => m["seq"]));
    expect(allSeqs).toEqual([1, 2]);
  });

  it("publishes host_handoff on automatic host failover in clientActions and delivers host_promotion, host_migrating, and host_superseded across instances", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus: busA } = createFakeBusPair(broker);
    const { bus: busB } = createFakeBusPair(broker);
    activeBuses.push(busA, busB);

    const serverA = await startServer({ roomStreamOptions: { eventBus: busA } });
    const serverB = await startServer({ roomStreamOptions: { eventBus: busB } });
    activeServers.push(serverA.server, serverB.server);

    const baseNow = Date.now();
    let currentNow = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => currentNow);

    const hostToken = "host_tok_failover_123";
    setRoomEventBusForTests(busA);
    await postRoom(serverA.baseUrl, { action: "host_open", code: "FAIL1", hostToken });

    const aliceJoin = await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "FAIL1",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const aliceToken = String(aliceJoin.data["clientToken"]);

    currentNow += 100;
    const bobJoin = await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "FAIL1",
      senderId: "sender_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "בוב" },
    });
    const bobToken = String(bobJoin.data["clientToken"]);

    await postRoom(serverA.baseUrl, {
      action: "host_broadcast",
      code: "FAIL1",
      hostToken,
      serverNow: currentNow,
      baseRoom: {
        code: "FAIL1",
        phase: "lobby",
        round: 0,
        version: 2,
        updatedAt: currentNow,
        players: {
          host_1: { id: "host_1", nickname: "Host", isHost: true, isBot: false, connected: true },
          p_alice: {
            id: "p_alice",
            nickname: "אליס",
            isHost: false,
            isBot: false,
            connected: true,
          },
          p_bob: { id: "p_bob", nickname: "בוב", isHost: false, isBot: false, connected: true },
        },
        spectators: {},
      },
      playerCurrentSubmissions: {},
      senderToPlayerId: { sender_alice: "p_alice", sender_bob: "p_bob" },
    });

    // Open Host SSE on Instance A, Alice (elected) & Bob SSE on Instance B
    const hostStream = await openSseStream(serverA.baseUrl, {
      role: "host",
      code: "FAIL1",
      hostToken,
      afterSeq: 10,
    });
    const aliceStream = await openSseStream(serverB.baseUrl, {
      role: "client",
      code: "FAIL1",
      senderId: "sender_alice",
      clientToken: aliceToken,
      sinceVersion: 2,
    });
    const bobStream = await openSseStream(serverB.baseUrl, {
      role: "client",
      code: "FAIL1",
      senderId: "sender_bob",
      clientToken: bobToken,
      sinceVersion: 2,
    });
    activeStreams.push(hostStream, aliceStream, bobStream);
    await Promise.all([
      hostStream.waitForEvent((e) => e.event === "connected"),
      aliceStream.waitForEvent((e) => e.event === "connected"),
      bobStream.waitForEvent((e) => e.event === "connected"),
    ]);

    // Advance past HOST_FAILOVER_GRACE_MS and let Bob trigger auto-failover via client_poll on Instance A
    currentNow += HOST_FAILOVER_GRACE_MS + 1_000;
    setRoomEventBusForTests(busA);
    const pollRes = await postRoom(serverA.baseUrl, {
      action: "client_poll",
      code: "FAIL1",
      senderId: "sender_bob",
      clientToken: bobToken,
      afterSeq: 0,
      sinceVersion: 2,
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data["hostMigrating"]).toBe(true);

    // Host on Instance A receives host_superseded; Alice on Instance B receives host_promotion;
    // Bob on Instance B receives host_migrating.
    const [hostSuperseded, alicePromoted, bobMigrating] = await Promise.all([
      hostStream.waitForEvent((e) => e.event === "host_superseded"),
      aliceStream.waitForEvent((e) => e.event === "host_promotion"),
      bobStream.waitForEvent((e) => e.event === "host_migrating"),
    ]);
    expect(hostSuperseded.data["error"]).toBe("HOST_SUPERSEDED");
    expect(
      (alicePromoted.data["hostPromotion"] as Record<string, unknown>)["promotedPlayerId"],
    ).toBe("p_alice");
    expect(bobMigrating.data["hostMigrating"]).toBe(true);
    await Promise.all([hostStream.waitForClose(), aliceStream.waitForClose()]);
  });

  it("closes older host and client sockets on Instance A when Instance B opens a superseding SSE stream", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus: busA } = createFakeBusPair(broker);
    const { bus: busB } = createFakeBusPair(broker);
    activeBuses.push(busA, busB);

    const serverA = await startServer({ roomStreamOptions: { eventBus: busA } });
    const serverB = await startServer({ roomStreamOptions: { eventBus: busB } });
    activeServers.push(serverA.server, serverB.server);

    const hostToken = "host_tok_super_12345";
    await postRoom(serverA.baseUrl, { action: "host_open", code: "SUP01", hostToken });
    const aliceJoin = await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "SUP01",
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "אליס" },
    });
    const bobJoin = await postRoom(serverA.baseUrl, {
      action: "client_send",
      code: "SUP01",
      senderId: "sender_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "בוב" },
    });
    const aliceToken = String(aliceJoin.data["clientToken"]);
    const bobToken = String(bobJoin.data["clientToken"]);

    // Open host, alice, and bob streams on Instance A
    const hostA = await openSseStream(serverA.baseUrl, {
      role: "host",
      code: "SUP01",
      hostToken,
      afterSeq: 10,
    });
    const aliceA = await openSseStream(serverA.baseUrl, {
      role: "client",
      code: "SUP01",
      senderId: "sender_alice",
      clientToken: aliceToken,
    });
    const bobA = await openSseStream(serverA.baseUrl, {
      role: "client",
      code: "SUP01",
      senderId: "sender_bob",
      clientToken: bobToken,
    });
    activeStreams.push(hostA, aliceA, bobA);
    await Promise.all([
      hostA.waitForEvent((e) => e.event === "connected"),
      aliceA.waitForEvent((e) => e.event === "connected"),
      bobA.waitForEvent((e) => e.event === "connected"),
    ]);

    // Host reconnects on Instance B -> hostA must close
    const hostB = await openSseStream(serverB.baseUrl, {
      role: "host",
      code: "SUP01",
      hostToken,
      afterSeq: 10,
    });
    activeStreams.push(hostB);
    await hostB.waitForEvent((e) => e.event === "connected");
    await hostA.waitForClose();

    // Alice reconnects on Instance B -> aliceA must close, while bobA stays open
    const aliceB = await openSseStream(serverB.baseUrl, {
      role: "client",
      code: "SUP01",
      senderId: "sender_alice",
      clientToken: aliceToken,
    });
    activeStreams.push(aliceB);
    await aliceB.waitForEvent((e) => e.event === "connected");
    await aliceA.waitForClose();

    // Verify bobA is still alive and receives events
    busB.publish("SUP01", {
      type: "outbox_message",
      roomCode: "SUP01",
      targetSenderId: "sender_bob",
      message: { id: "m-bob", seq: 1, payload: { type: "PING" } },
    });
    const bobMsg = await bobA.waitForEvent((e) => e.event === "outbox");
    expect((bobMsg.data["messages"] as Array<Record<string, unknown>>)[0]?.["id"]).toBe("m-bob");
  });

  it("quits both publisher and subscriber Redis connections during graceful server shutdown", async () => {
    const broker = new FakeRedisPubSubBroker();
    const { bus, publisher, subscriber } = createFakeBusPair(broker);
    activeBuses.push(bus);
    setRoomEventBusForTests(bus);

    const { server } = await startServer({ roomStreamOptions: { eventBus: bus } });
    activeServers.push(server);

    const exitCodes: number[] = [];
    const fakeProcess = new EventEmitter();
    const lifecycle = registerServerLifecycle(server, {
      processTarget: fakeProcess,
      exit: (code) => exitCodes.push(code),
    });

    await lifecycle.shutdown("SIGTERM", 0);
    lifecycle.dispose();

    expect(publisher.quitCount).toBe(1);
    expect(subscriber.quitCount).toBe(1);
    expect(exitCodes).toEqual([0]);
  });
});
