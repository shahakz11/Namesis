// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWaveTrackingStore, post } from "../../tests/helpers/serverRoomTestHarness";
import { listMemoryStoreKeysForTests, resetMemoryStoreForTests, setStoreForTests } from "../room";

describe("host_broadcast_reaction ring buffer and incremental client_poll delivery", () => {
  const makeReactionBurst = (index: number) => ({
    type: "REACTION_BURST" as const,
    playerId: `p_user_${index}`,
    nickname: `User${index}`,
    avatarEmoji: "🦊" as const,
    avatarColor: "orange" as const,
    emoji: "🔥" as const,
    sentAt: 1000 + index,
  });

  beforeEach(() => {
    setStoreForTests(null);
    resetMemoryStoreForTests();
  });

  afterEach(() => {
    setStoreForTests(null);
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });

  it("validates host auth and payloads, caps the ring buffer at 50 entries, and filters by afterReactionSeq", async () => {
    const code = "RXN01";
    const hostToken = "host-rxn-01";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    // Rejects wrong host token and invalid payloads
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken: "wrong-token",
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [{ type: "REACTION_BURST", playerId: "p_1", emoji: "INVALID" }],
        })
      ).status,
    ).toBe(400);

    // Join a client BEFORE reactions so all post-join reactions are eligible
    const joinRes = await post({
      action: "client_send",
      code,
      senderId: "sender_alice",
      payload: { type: "JOIN", playerId: "p_alice", nickname: "Alice" },
    });
    expect(joinRes.status).toBe(200);
    const aliceToken = joinRes.data["clientToken"] as string;

    // Broadcast 60 reactions in 2 batches of 30 -> ring buffer caps at 50 (seq 11..60)
    const batch1 = Array.from({ length: 30 }, (_, i) => makeReactionBurst(i + 1));
    const batch2 = Array.from({ length: 30 }, (_, i) => makeReactionBurst(i + 31));

    const b1Res = await post({
      action: "host_broadcast_reaction",
      code,
      hostToken,
      reactions: batch1,
    });
    expect(b1Res.status).toBe(200);
    expect(b1Res.data["reactionSeq"]).toBe(30);

    const b2Res = await post({
      action: "host_broadcast_reaction",
      code,
      hostToken,
      reactions: batch2,
    });
    expect(b2Res.status).toBe(200);
    expect(b2Res.data["reactionSeq"]).toBe(60);

    // Poll from afterReactionSeq = 0 -> receives only the bounded 50 entries (seq 11..60)
    const pollAll = await post({
      action: "client_poll",
      code,
      senderId: "sender_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(pollAll.status).toBe(200);
    expect(pollAll.data["reactionSeq"]).toBe(60);
    const allReactions = pollAll.data["reactions"] as Array<{
      id: string;
      seq: number;
      payload: { playerId: string };
    }>;
    expect(allReactions).toHaveLength(50);
    expect(allReactions[0]?.seq).toBe(11);
    expect(allReactions[0]?.payload.playerId).toBe("p_user_11");
    expect(allReactions[49]?.seq).toBe(60);
    expect(allReactions[49]?.payload.playerId).toBe("p_user_60");

    // Incremental poll with afterReactionSeq = 55 -> returns only seq 56..60
    const pollPartial = await post({
      action: "client_poll",
      code,
      senderId: "sender_alice",
      clientToken: aliceToken,
      afterSeq: 0,
      afterReactionSeq: 55,
    });
    expect(pollPartial.status).toBe(200);
    expect(pollPartial.data["reactionSeq"]).toBe(60);
    const partialReactions = pollPartial.data["reactions"] as Array<{ seq: number }>;
    expect(partialReactions.map((r) => r.seq)).toEqual([56, 57, 58, 59, 60]);

    // Room close removes room:RXN01:reactions along with all room keys
    expect((await post({ action: "host_close", code, hostToken })).status).toBe(200);
    expect(listMemoryStoreKeysForTests(`room:${code}:`)).toEqual([]);
  });

  it("skips pre-join reactions for newly joined clients and delivers reactions emitted after joining", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const code = "RXN02";
    const hostToken = "host-rxn-02";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    // Emit a reaction at t=0 before Bob joins
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Advance time by 1s, then Bob joins
    vi.advanceTimersByTime(1_000);
    const bobJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_bob",
      payload: { type: "JOIN", playerId: "p_bob", nickname: "Bob" },
    });
    expect(bobJoin.status).toBe(200);
    const bobToken = bobJoin.data["clientToken"] as string;

    // Emit a second reaction at the same timestamp as Bob's join
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(2)],
        })
      ).status,
    ).toBe(200);

    const bobPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_bob",
      clientToken: bobToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(bobPoll.status).toBe(200);
    expect(bobPoll.data["reactionSeq"]).toBe(2);
    const bobReactions = bobPoll.data["reactions"] as Array<{
      seq: number;
      payload: { playerId: string };
    }>;
    expect(bobReactions).toHaveLength(1);
    expect(bobReactions[0]?.seq).toBe(2);
    expect(bobReactions[0]?.payload.playerId).toBe("p_user_2");
  });

  it("performs zero extra Blob reads on idle client_poll and preserves meta.reactionSeq across host_broadcast", async () => {
    const tracker = createWaveTrackingStore();
    setStoreForTests(tracker.store);

    const code = "RXN03";
    const hostToken = "host-rxn-03";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    const joinRes = await post({
      action: "client_send",
      code,
      senderId: "sender_carol",
      payload: { type: "JOIN", playerId: "p_carol", nickname: "Carol" },
    });
    expect(joinRes.status).toBe(200);
    const carolToken = joinRes.data["clientToken"] as string;

    // Emit one reaction -> meta.reactionSeq = 1
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Run a modern host_broadcast (advancing broadcastVersion to 2) -> must preserve reactionSeq = 1
    expect(
      (
        await post({
          action: "host_broadcast",
          code,
          hostToken,
          serverNow: Date.now(),
          baseRoom: { code, version: 2, phase: "results" },
          playerCurrentSubmissions: {},
          senderToPlayerId: { sender_carol: "p_carol" },
        })
      ).status,
    ).toBe(200);

    // Warm up presence throttle with one poll
    const warmPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_carol",
      clientToken: carolToken,
      afterSeq: 0,
      afterReactionSeq: 0,
      sinceVersion: 2,
    });
    expect(warmPoll.status).toBe(200);
    expect(warmPoll.data["reactionSeq"]).toBe(1);
    expect((warmPoll.data["reactions"] as unknown[]).length).toBe(1);

    // Idle poll with up-to-date afterReactionSeq = 1 and sinceVersion = 2 -> <= 3 ops in <= 2 waves, no :reactions read
    tracker.resetMetrics();
    const idlePoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_carol",
      clientToken: carolToken,
      afterSeq: 0,
      afterReactionSeq: 1,
      sinceVersion: 2,
    });
    expect(idlePoll.status).toBe(200);
    expect(idlePoll.data["reactions"]).toEqual([]);
    expect(idlePoll.data["reactionSeq"]).toBe(1);

    const metrics = tracker.getMetrics();
    expect(metrics.waves).toBeLessThanOrEqual(2);
    expect(metrics.ops).toHaveLength(6);
    expect(metrics.ops.some((o) => o.key.endsWith(":reactions"))).toBe(false);
    expect(metrics.ops.some((o) => o.key.endsWith(":broadcast"))).toBe(false);
  });

  it("suppresses reactions for kicked and rejected senders in client_poll", async () => {
    const code = "RXN04";
    const hostToken = "host-rxn-04";
    expect((await post({ action: "host_open", code, hostToken })).status).toBe(200);

    const kickedJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_kicked",
      payload: { type: "JOIN", playerId: "p_kicked", nickname: "Kicked" },
    });
    const kickedToken = kickedJoin.data["clientToken"] as string;

    const rejectedJoin = await post({
      action: "client_send",
      code,
      senderId: "sender_rejected",
      payload: { type: "JOIN", playerId: "p_rejected", nickname: "Rejected" },
    });
    const rejectedToken = rejectedJoin.data["clientToken"] as string;

    // Emit a reaction
    expect(
      (
        await post({
          action: "host_broadcast_reaction",
          code,
          hostToken,
          reactions: [makeReactionBurst(1)],
        })
      ).status,
    ).toBe(200);

    // Kick sender_kicked and reject sender_rejected
    expect(
      (
        await post({
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_kicked",
          payload: { type: "KICKED", playerId: "p_kicked", reason: "removed" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post({
          action: "host_send",
          code,
          hostToken,
          targetSenderId: "sender_rejected",
          payload: { type: "JOIN_ACK", accepted: false, reason: "ROOM_FULL" },
        })
      ).status,
    ).toBe(200);

    const kickedPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_kicked",
      clientToken: kickedToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(kickedPoll.status).toBe(200);
    expect(kickedPoll.data["reactions"]).toEqual([]);

    const rejectedPoll = await post({
      action: "client_poll",
      code,
      senderId: "sender_rejected",
      clientToken: rejectedToken,
      afterSeq: 0,
      afterReactionSeq: 0,
    });
    expect(rejectedPoll.status).toBe(200);
    expect(rejectedPoll.data["reactions"]).toEqual([]);
  });
});
