// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isReservedLocalPlayerId, isValidReconnectToken } from "../shared/clientPrimitives";
import handler, {
  HOST_FAILOVER_GRACE_MS,
  listMemoryStoreKeysForTests,
  resetMemoryStoreForTests,
} from "./room";

async function post(
  body: Record<string, unknown>,
  clientIp = "203.0.113.10",
): Promise<{
  status: number;
  data: Record<string, unknown>;
}> {
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await handler(req, { ip: clientIp });
  return {
    status: res.status,
    data: (await res.json()) as Record<string, unknown>,
  };
}

interface GuestHarness {
  senderId: string;
  playerId: string;
  clientToken: string;
}

async function setupRoomWithGuests(
  code: string,
  hostToken: string,
  guests: Array<{
    senderId: string;
    playerId: string;
    nickname: string;
    connected?: boolean;
    isBot?: boolean;
    isSpectator?: boolean;
  }>,
  options?: {
    phase?: string;
    round?: number;
    playerSubmissions?: Record<string, unknown>;
    extraPlayers?: Record<string, Record<string, unknown>>;
    skipPollFor?: Set<string>;
  },
): Promise<{ guestsByPlayerId: Record<string, GuestHarness> }> {
  const openRes = await post({
    action: "host_open",
    code,
    hostToken,
  });
  expect(openRes.status).toBe(200);

  const guestsByPlayerId: Record<string, GuestHarness> = {};
  const players: Record<string, Record<string, unknown>> = {
    [`host_${code}`]: {
      id: `host_${code}`,
      nickname: "Host",
      isHost: true,
      isBot: false,
      connected: true,
      score: 120,
      streak: 1,
    },
    ...(options?.extraPlayers ?? {}),
  };
  const spectators: Record<string, Record<string, unknown>> = {};
  const senderToPlayer: Record<string, string> = {};

  for (const guest of guests) {
    const joinRes = await post({
      action: "client_send",
      code,
      senderId: guest.senderId,
      payload: {
        type: "JOIN",
        playerId: guest.playerId,
        nickname: guest.nickname,
      },
    });
    expect(joinRes.status).toBe(200);
    const clientToken = String(joinRes.data["clientToken"]);
    guestsByPlayerId[guest.playerId] = {
      senderId: guest.senderId,
      playerId: guest.playerId,
      clientToken,
    };
    senderToPlayer[guest.senderId] = guest.playerId;

    if (guest.isSpectator) {
      spectators[guest.playerId] = {
        id: guest.playerId,
        nickname: guest.nickname,
        connected: guest.connected ?? true,
      };
    } else {
      players[guest.playerId] = {
        id: guest.playerId,
        nickname: guest.nickname,
        isHost: false,
        isBot: guest.isBot ?? false,
        connected: guest.connected ?? true,
        score: 85,
        streak: 2,
      };
    }
  }

  const broadcastRes = await post({
    action: "host_broadcast",
    code,
    hostToken,
    baseRoom: {
      code,
      phase: options?.phase ?? "lobby",
      round: options?.round ?? 1,
      version: 2,
      players,
      spectators,
      submissions: {},
      submittedPlayerIds: Object.keys(options?.playerSubmissions ?? {}),
      settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
    },
    playerCurrentSubmissions: options?.playerSubmissions ?? {},
    senderToPlayerId: senderToPlayer,
    serverNow: Date.now(),
  });
  expect(broadcastRes.status).toBe(200);

  // Initial client_poll so each guest registers lastPolledAt in deterministic order
  for (const guest of guests) {
    if (options?.skipPollFor?.has(guest.playerId)) continue;
    const g = guestsByPlayerId[guest.playerId]!;
    const pollRes = await post({
      action: "client_poll",
      code,
      senderId: g.senderId,
      clientToken: g.clientToken,
    });
    expect(pollRes.status).toBe(200);
  }

  return { guestsByPlayerId };
}

describe("relay host failover & manual transfer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryStoreForTests();
  });

  it("promotes the longest-connected eligible human guest after 15s grace window, skipping bots and disconnected players", async () => {
    const code = "FLV01";
    const oldToken = "host-token-flv01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(
      code,
      oldToken,
      [
        { senderId: "s-disc", playerId: "p-disc", nickname: "OfflineGuy", connected: false },
        { senderId: "s-alice", playerId: "p-alice", nickname: "Alice", connected: true },
        { senderId: "s-bob", playerId: "p-bob", nickname: "Bob", connected: true },
      ],
      {
        phase: "input",
        round: 2,
        extraPlayers: {
          "bot-1": {
            id: "bot-1",
            nickname: "BotAlpha",
            isHost: false,
            isBot: true,
            connected: true,
            score: 50,
            streak: 0,
          },
        },
        playerSubmissions: {
          "p-alice": {
            playerId: "p-alice",
            rawName: "Noam",
            normalizedName: "noam",
            submittedAt: 1000,
          },
          "p-bob": {
            playerId: "p-bob",
            rawName: "Yael",
            normalizedName: "yael",
            submittedAt: 1005,
          },
        },
      },
    );

    // Before 15s grace window expires, no failover occurs
    vi.advanceTimersByTime(HOST_FAILOVER_GRACE_MS - 1_000);
    const earlyPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-alice"]!.senderId,
      clientToken: guestsByPlayerId["p-alice"]!.clientToken,
    });
    expect(earlyPoll.status).toBe(200);
    expect(earlyPoll.data["hostPromotion"]).toBeUndefined();

    // Advance past the 15s grace window
    vi.advanceTimersByTime(2_000);

    // Bob polls first: should trigger election of Alice (longest-connected eligible human),
    // and Bob must receive hostMigrating=true WITHOUT hostPromotion or playerSubmissions
    const bobPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-bob"]!.senderId,
      clientToken: guestsByPlayerId["p-bob"]!.clientToken,
    });
    expect(bobPoll.status).toBe(200);
    expect(bobPoll.data["hostPromotion"]).toBeUndefined();
    expect(bobPoll.data["hostMigrating"]).toBe(true);
    expect(JSON.stringify(bobPoll.data)).not.toContain("Noam");

    // Alice polls next: receives one-time hostPromotion with rotated hostToken and active submissions
    const alicePoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-alice"]!.senderId,
      clientToken: guestsByPlayerId["p-alice"]!.clientToken,
    });
    expect(alicePoll.status).toBe(200);
    const promo = alicePoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo).toBeTruthy();
    expect(promo["promotedPlayerId"]).toBe("p-alice");
    expect(promo["hostEpoch"]).toBe(2);
    expect(typeof promo["hostToken"]).toBe("string");
    expect(promo["hostToken"]).not.toBe(oldToken);
    expect(promo["playerSubmissions"]).toEqual({
      "p-alice": {
        playerId: "p-alice",
        rawName: "Noam",
        normalizedName: "noam",
        submittedAt: 1000,
      },
      "p-bob": {
        playerId: "p-bob",
        rawName: "Yael",
        normalizedName: "yael",
        submittedAt: 1005,
      },
    });

    // One-time delivery: a subsequent client_poll by Alice must NOT deliver hostPromotion again
    const aliceSecondPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-alice"]!.senderId,
      clientToken: guestsByPlayerId["p-alice"]!.clientToken,
    });
    expect(aliceSecondPoll.status).toBe(200);
    expect(aliceSecondPoll.data["hostPromotion"]).toBeUndefined();

    // Former host with stale hostToken is rejected with 403 HOST_SUPERSEDED
    const staleBroadcast = await post({
      action: "host_broadcast",
      code,
      hostToken: oldToken,
      baseRoom: { code, phase: "lobby", version: 99, players: {} },
      playerSubmissions: {},
      senderToPlayer: {},
    });
    expect(staleBroadcast.status).toBe(403);
    expect(staleBroadcast.data["error"]).toBe("HOST_SUPERSEDED");

    const stalePoll = await post({
      action: "host_poll",
      code,
      hostToken: oldToken,
    });
    expect(stalePoll.status).toBe(403);
    expect(stalePoll.data["error"]).toBe("HOST_SUPERSEDED");

    // Promoted host can immediately poll and broadcast with the new hostToken
    const newHostPoll = await post({
      action: "host_poll",
      code,
      hostToken: promo["hostToken"],
    });
    expect(newHostPoll.status).toBe(200);
    expect(newHostPoll.data["ok"]).toBe(true);
  });

  it("handles concurrent client_poll failover election atomically so only one guest receives hostPromotion", async () => {
    const code = "CAS01";
    const oldToken = "host-token-cas01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(code, oldToken, [
      { senderId: "s-1", playerId: "p-1", nickname: "First", connected: true },
      { senderId: "s-2", playerId: "p-2", nickname: "Second", connected: true },
      { senderId: "s-3", playerId: "p-3", nickname: "Third", connected: true },
    ]);

    vi.advanceTimersByTime(HOST_FAILOVER_GRACE_MS + 1_000);

    const results = await Promise.all(
      ["p-1", "p-2", "p-3"].map((pid) => {
        const g = guestsByPlayerId[pid]!;
        return post({
          action: "client_poll",
          code,
          senderId: g.senderId,
          clientToken: g.clientToken,
        });
      }),
    );

    const promotions = results
      .map((r) => r.data["hostPromotion"] as Record<string, unknown> | undefined)
      .filter(Boolean);
    expect(promotions).toHaveLength(1);
    expect(promotions[0]?.["promotedPlayerId"]).toBe("p-1");
  });

  it("supports host_leave immediate failover when human guests remain, and deletes room keys on host_close when empty", async () => {
    const code = "LVE01";
    const hostToken = "host-token-lve01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(code, hostToken, [
      { senderId: "s-maya", playerId: "p-maya", nickname: "Maya", connected: true },
    ]);

    // Voluntary host_leave triggers immediate promotion without waiting 15s
    const leaveRes = await post({
      action: "host_leave",
      code,
      hostToken,
    });
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.data["closed"]).toBe(false);
    expect(leaveRes.data["targetPlayerId"]).toBe("p-maya");
    expect(leaveRes.data["hostEpoch"]).toBe(2);

    // Maya immediately gets hostPromotion on next poll
    const mayaPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-maya"]!.senderId,
      clientToken: guestsByPlayerId["p-maya"]!.clientToken,
    });
    expect(mayaPoll.status).toBe(200);
    const promo = mayaPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo).toBeTruthy();
    expect(promo["promotedPlayerId"]).toBe("p-maya");

    // Empty room closed via host_close deletes room keys
    const emptyCode = "EMP01";
    const emptyToken = "host-token-emp01-secret";
    await setupRoomWithGuests(emptyCode, emptyToken, []);
    expect(listMemoryStoreKeysForTests().some((k) => k.includes(emptyCode))).toBe(true);

    const closeRes = await post({
      action: "host_close",
      code: emptyCode,
      hostToken: emptyToken,
    });
    expect(closeRes.status).toBe(200);
    expect(listMemoryStoreKeysForTests(`room:${emptyCode}:`)).toEqual([]);
    expect(listMemoryStoreKeysForTests("closed:")).toContain(`closed:${emptyCode}`);
  });

  it("transfers host explicitly via host_transfer to the selected connected guest and rejects stale host", async () => {
    const code = "XFR01";
    const oldToken = "host-token-xfr01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(code, oldToken, [
      { senderId: "s-1", playerId: "p-1", nickname: "Maya", connected: true },
      { senderId: "s-2", playerId: "p-2", nickname: "Dan", connected: true },
    ]);

    // Explicitly transfer to Dan (second guest, not first)
    const xferRes = await post({
      action: "host_transfer",
      code,
      hostToken: oldToken,
      targetPlayerId: "p-2",
    });
    expect(xferRes.status).toBe(200);
    expect(xferRes.data["ok"]).toBe(true);
    expect(xferRes.data["targetPlayerId"]).toBe("p-2");
    expect(xferRes.data["hostEpoch"]).toBe(2);

    // Maya does NOT receive hostPromotion
    const mayaPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-1"]!.senderId,
      clientToken: guestsByPlayerId["p-1"]!.clientToken,
    });
    expect(mayaPoll.status).toBe(200);
    expect(mayaPoll.data["hostPromotion"]).toBeUndefined();
    expect(mayaPoll.data["hostMigrating"]).toBe(true);

    // Dan receives hostPromotion
    const danPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-2"]!.senderId,
      clientToken: guestsByPlayerId["p-2"]!.clientToken,
    });
    expect(danPoll.status).toBe(200);
    const promo = danPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo).toBeTruthy();
    expect(promo["promotedPlayerId"]).toBe("p-2");

    // Old host token is immediately superseded
    const oldHostPoll = await post({
      action: "host_poll",
      code,
      hostToken: oldToken,
    });
    expect(oldHostPoll.status).toBe(403);
    expect(oldHostPoll.data["error"]).toBe("HOST_SUPERSEDED");
  });

  it("falls back to a connected spectator only when zero connected human players remain", async () => {
    const code = "SPC01";
    const oldToken = "host-token-spc01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(code, oldToken, [
      {
        senderId: "s-spec",
        playerId: "p-spec",
        nickname: "Watcher",
        connected: true,
        isSpectator: true,
      },
    ]);

    vi.advanceTimersByTime(HOST_FAILOVER_GRACE_MS + 1_000);

    const specPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-spec"]!.senderId,
      clientToken: guestsByPlayerId["p-spec"]!.clientToken,
    });
    expect(specPoll.status).toBe(200);
    const promo = specPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo).toBeTruthy();
    expect(promo["promotedPlayerId"]).toBe("p-spec");
    expect(promo["demotedPlayerId"]).toBeUndefined();
    expect(promo["demotedReconnectToken"]).toBeUndefined();
  });

  it("mints a non-reserved demotedPlayerId and one-time demotedReconnectToken on manual host_transfer and delivers identical credentials to promoted host", async () => {
    const code = "DMT01";
    const oldToken = "host-token-dmt01-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(
      code,
      oldToken,
      [
        { senderId: "s-1", playerId: "p-1", nickname: "Maya", connected: true },
        { senderId: "s-2", playerId: "p-2", nickname: "Dan", connected: true },
      ],
      { phase: "input", round: 2 },
    );

    const xferRes = await post({
      action: "host_transfer",
      code,
      hostToken: oldToken,
      targetPlayerId: "p-2",
    });
    expect(xferRes.status).toBe(200);
    expect(xferRes.data["ok"]).toBe(true);
    const demotedPlayerId = xferRes.data["demotedPlayerId"];
    const demotedReconnectToken = xferRes.data["demotedReconnectToken"];
    expect(typeof demotedPlayerId).toBe("string");
    expect(isReservedLocalPlayerId(String(demotedPlayerId))).toBe(false);
    expect(demotedPlayerId).not.toBe("p-2");
    expect(isValidReconnectToken(demotedReconnectToken)).toBe(true);

    const danPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-2"]!.senderId,
      clientToken: guestsByPlayerId["p-2"]!.clientToken,
    });
    expect(danPoll.status).toBe(200);
    const promo = danPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo["promotedPlayerId"]).toBe("p-2");
    expect(promo["demotedPlayerId"]).toBe(demotedPlayerId);
    expect(promo["demotedReconnectToken"]).toBe(demotedReconnectToken);

    // Subsequent host_transfer from previously promoted host preserves their non-reserved player ID ("p-2")
    const secondHostToken = String(promo["hostToken"]);
    const secondBroadcast = await post({
      action: "host_broadcast",
      code,
      hostToken: secondHostToken,
      baseRoom: {
        code,
        phase: "input",
        round: 2,
        version: 3,
        players: {
          "p-2": {
            id: "p-2",
            nickname: "Dan",
            isHost: true,
            isBot: false,
            connected: true,
            score: 85,
            streak: 2,
          },
          "p-1": {
            id: "p-1",
            nickname: "Maya",
            isHost: false,
            isBot: false,
            connected: true,
            score: 90,
            streak: 1,
          },
        },
        spectators: {},
        submissions: {},
        submittedPlayerIds: [],
        settings: { hostPlays: true, country: "IL", roundsCount: 5, roundDurationSec: 45 },
      },
      playerCurrentSubmissions: {},
      senderToPlayerId: { "s-1": "p-1" },
      serverNow: Date.now(),
    });
    expect(secondBroadcast.status).toBe(200);

    const secondXfer = await post({
      action: "host_transfer",
      code,
      hostToken: secondHostToken,
      targetPlayerId: "p-1",
    });
    expect(secondXfer.status).toBe(200);
    expect(secondXfer.data["demotedPlayerId"]).toBe("p-2");
    expect(isValidReconnectToken(secondXfer.data["demotedReconnectToken"])).toBe(true);
    expect(secondXfer.data["demotedReconnectToken"]).not.toBe(demotedReconnectToken);

    const mayaPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-1"]!.senderId,
      clientToken: guestsByPlayerId["p-1"]!.clientToken,
    });
    const secondPromo = mayaPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(secondPromo["demotedPlayerId"]).toBe("p-2");
    expect(secondPromo["demotedReconnectToken"]).toBe(secondXfer.data["demotedReconnectToken"]);
  });

  it("does not emit demotion credentials on host_leave or host_close", async () => {
    const code = "LVE02";
    const hostToken = "host-token-lve02-secret";
    const { guestsByPlayerId } = await setupRoomWithGuests(code, hostToken, [
      { senderId: "s-maya", playerId: "p-maya", nickname: "Maya", connected: true },
    ]);

    const leaveRes = await post({
      action: "host_leave",
      code,
      hostToken,
    });
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.data["demotedPlayerId"]).toBeUndefined();
    expect(leaveRes.data["demotedReconnectToken"]).toBeUndefined();

    const mayaPoll = await post({
      action: "client_poll",
      code,
      senderId: guestsByPlayerId["p-maya"]!.senderId,
      clientToken: guestsByPlayerId["p-maya"]!.clientToken,
    });
    const promo = mayaPoll.data["hostPromotion"] as Record<string, unknown>;
    expect(promo["promotedPlayerId"]).toBe("p-maya");
    expect(promo["demotedPlayerId"]).toBeUndefined();
    expect(promo["demotedReconnectToken"]).toBeUndefined();
  });
});
