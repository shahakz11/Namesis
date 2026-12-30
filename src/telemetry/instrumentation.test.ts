import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchNameInsightsShard } from "@/data/nameInsights";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  initRumTelemetry,
} from "@/telemetry/rum";
import { setRumScreenPhase } from "@/telemetry/rumState";
import { createLazyModuleLoader } from "@/ui/lazyModules";

describe("RUM instrumentation for lazy modules and name-insights shards", () => {
  let disposeRum: (() => void) | null = null;

  beforeEach(() => {
    __resetRumForTests();
    disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      sessionId: "sess_instr_12345",
      scheduleIdle: () => () => {},
    });
  });

  afterEach(() => {
    disposeRum?.();
    disposeRum = null;
    __resetRumForTests();
    vi.restoreAllMocks();
  });

  it("records chunk load duration and outcome for createLazyModuleLoader without double-recording cached hits", async () => {
    setRumScreenPhase("room", "results");
    const loader = createLazyModuleLoader("results", async () => ({ ready: true }));

    await loader.load();
    // Cached hit should not emit a duplicate chunk load event
    await loader.load();

    const events = __getRumQueueSnapshotForTests();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "chunk",
      chunk: "results",
      outcome: "ok",
      phase: "room:results",
    });
    expect(events[0]?.kind === "chunk" && events[0].durationMs >= 0).toBe(true);
  });

  it("records error outcome when a lazy module import rejects or resolves to undefined", async () => {
    setRumScreenPhase("room", "lobby");
    const failingLoader = createLazyModuleLoader("hostTransport", async () => {
      throw new Error("Chunk offline");
    });

    await expect(failingLoader.load()).rejects.toThrow("Chunk offline");

    const undefinedLoader = createLazyModuleLoader(
      "peerjs",
      async () => undefined as unknown as { ok: true },
    );
    await expect(undefinedLoader.load()).rejects.toThrow("Deferred module failed to load");

    const events = __getRumQueueSnapshotForTests();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "chunk",
      chunk: "hostTransport",
      outcome: "error",
      phase: "room:lobby",
    });
    expect(events[1]).toMatchObject({
      kind: "chunk",
      chunk: "peerjs",
      outcome: "error",
      phase: "room:lobby",
    });
  });

  it("records shard fetch duration and HTTP status outcomes without logging queried names or URLs", async () => {
    setRumScreenPhase("room", "results");

    // 1. Successful 200 fetch
    const okFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ דוד: [10, 5] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const okData = await fetchNameInsightsShard(
      "IL",
      7,
      "/assets/name-insights-il-shard-07.json",
      okFetch,
    );
    expect(okData["דוד"]).toEqual([10, 5]);

    // 2. HTTP 503 error
    const errFetch = vi.fn(async () => new Response("Unavailable", { status: 503 }));
    await expect(
      fetchNameInsightsShard("US", 12, "/assets/name-insights-us-shard-012.json", errFetch),
    ).rejects.toThrow("HTTP 503");

    // 3. Network failure
    const netFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      fetchNameInsightsShard("IL", 3, "/assets/name-insights-il-shard-03.json", netFetch),
    ).rejects.toThrow("Failed to fetch");

    const events = __getRumQueueSnapshotForTests();
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      kind: "shard",
      country: "IL",
      outcome: "ok",
      httpStatus: 200,
      phase: "room:results",
    });
    expect(events[1]).toMatchObject({
      kind: "shard",
      country: "US",
      outcome: "http_error",
      httpStatus: 503,
      phase: "room:results",
    });
    expect(events[2]).toMatchObject({
      kind: "shard",
      country: "IL",
      outcome: "network_error",
      httpStatus: 0,
      phase: "room:results",
    });

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("דוד");
    expect(serialized).not.toContain("name-insights");
    expect(serialized).not.toContain("shard-07");
  });
});
