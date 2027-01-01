import { describe, expect, it, vi } from "vitest";
import type { DataConnectionLike, PeerConnectionLike, TransportDiagnosticEvent } from "./protocol";
import {
  buildRelayPollFailedPayload,
  createTransportDiagnosticEmitter,
  hashRoomCodeForDiagnostics,
  hasIceStateSnapshot,
  pruneAcknowledgedRelayIds,
  readPeerConnectionIceSnapshot,
  readSelectedCandidatePairSummary,
  trackRelayMessageId,
} from "./transportHelpers";

describe("transportHelpers shared relay and diagnostic helpers", () => {
  describe("createTransportDiagnosticEmitter", () => {
    it("populates ts, role, mode, hasRoomCode, roomIdHash, and sanitizes errorCode", () => {
      const received: TransportDiagnosticEvent[] = [];
      let roomCode = "ABCD";
      let disposed = false;

      const emitter = createTransportDiagnosticEmitter({
        role: "client",
        getRoomCode: () => roomCode,
        isDisposed: () => disposed,
        getDefaultMode: () => "relay",
        onDiagnostic: (event) => received.push(event),
      });

      emitter.emit({
        kind: "offline",
        reason: "connection_lost",
        errorCode: "invalid code with spaces!",
      });

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        role: "client",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: hashRoomCodeForDiagnostics("ABCD"),
        kind: "offline",
        reason: "connection_lost",
        errorCode: "unknown",
      });
      expect(typeof received[0]?.ts).toBe("number");

      roomCode = "";
      emitter.emit({
        kind: "offline",
        mode: "peer",
        reason: "room_closed",
        errorCode: "",
      });

      expect(received).toHaveLength(2);
      expect(received[1]).toMatchObject({
        role: "client",
        mode: "peer",
        hasRoomCode: false,
        kind: "offline",
        reason: "room_closed",
        errorCode: undefined,
      });
      expect("roomIdHash" in received[1]!).toBe(false);

      disposed = true;
      emitter.emit({ kind: "heartbeat_rtt", rttMs: 12 });
      expect(received).toHaveLength(2);
      expect(emitter.snapshot()).toHaveLength(2);

      emitter.clear();
      expect(emitter.snapshot()).toHaveLength(0);
    });

    it("emits host diagnostics with explicit mode and respects buffer capacity", () => {
      const sink = vi.fn();
      const emitter = createTransportDiagnosticEmitter({
        role: "host",
        getRoomCode: () => "WXYZ",
        isDisposed: () => false,
        onDiagnostic: sink,
        diagnosticBufferSize: 1,
      });

      emitter.emit({ kind: "relay_rtt", mode: "relay", action: "host_open", rttMs: 15, ok: true });
      emitter.emit(
        buildRelayPollFailedPayload(2, { httpStatus: 503, errorCode: "UPSTREAM_503", rttMs: 40 }),
      );

      expect(sink).toHaveBeenCalledTimes(2);
      const snapshot = emitter.snapshot();
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0]).toMatchObject({
        role: "host",
        mode: "relay",
        hasRoomCode: true,
        roomIdHash: hashRoomCodeForDiagnostics("WXYZ"),
        kind: "relay_poll_failed",
        httpStatus: 503,
        errorCode: "UPSTREAM_503",
        rttMs: 40,
        consecutiveErrors: 2,
      });
    });
  });

  describe("buildRelayPollFailedPayload", () => {
    it("sanitizes errorCode and falls back to fallbackHttpStatus", () => {
      expect(buildRelayPollFailedPayload(3, { errorCode: "bad error!", rttMs: 88 }, 404)).toEqual({
        kind: "relay_poll_failed",
        mode: "relay",
        httpStatus: 404,
        errorCode: "unknown",
        rttMs: 88,
        consecutiveErrors: 3,
      });

      expect(
        buildRelayPollFailedPayload(1, { httpStatus: 500, errorCode: "NETWORK_ERROR" }, 404),
      ).toEqual({
        kind: "relay_poll_failed",
        mode: "relay",
        httpStatus: 500,
        errorCode: "NETWORK_ERROR",
        rttMs: undefined,
        consecutiveErrors: 1,
      });
    });

    it("propagates valid requestId and drops unsafe requestId values", () => {
      expect(
        buildRelayPollFailedPayload(2, {
          httpStatus: 503,
          errorCode: "UPSTREAM_503",
          rttMs: 42,
          requestId: "req-server-12345",
        }),
      ).toEqual({
        kind: "relay_poll_failed",
        mode: "relay",
        httpStatus: 503,
        errorCode: "UPSTREAM_503",
        rttMs: 42,
        requestId: "req-server-12345",
        consecutiveErrors: 2,
      });

      expect(
        buildRelayPollFailedPayload(2, {
          httpStatus: 503,
          errorCode: "UPSTREAM_503",
          requestId: "bad request id with spaces!",
        }),
      ).toEqual({
        kind: "relay_poll_failed",
        mode: "relay",
        httpStatus: 503,
        errorCode: "UPSTREAM_503",
        rttMs: undefined,
        consecutiveErrors: 2,
      });

      const received: TransportDiagnosticEvent[] = [];
      const emitter = createTransportDiagnosticEmitter({
        role: "host",
        getRoomCode: () => "ROOM1",
        isDisposed: () => false,
        onDiagnostic: (event) => received.push(event),
      });
      emitter.emit(
        buildRelayPollFailedPayload(1, {
          httpStatus: 502,
          errorCode: "BAD_GATEWAY",
          requestId: "req_relay_999",
        }),
      );
      expect(received[0]).toMatchObject({
        kind: "relay_poll_failed",
        roomIdHash: hashRoomCodeForDiagnostics("ROOM1"),
        requestId: "req_relay_999",
      });
    });
  });

  describe("pruneAcknowledgedRelayIds", () => {
    it("returns the original array when ackBatch is empty and filters acknowledged IDs otherwise", () => {
      const pending = ["m1", "m2", "m3"];
      expect(pruneAcknowledgedRelayIds(pending, [])).toBe(pending);
      expect(pruneAcknowledgedRelayIds(pending, ["m1", "m3"])).toEqual(["m2"]);
    });
  });

  describe("trackRelayMessageId", () => {
    it("queues ack IDs even on duplicates, deduplicates via bounded set, and passes through missing IDs", () => {
      const pendingAckIds: string[] = [];
      const seenMessageIds = new Set<string>();

      expect(trackRelayMessageId(undefined, pendingAckIds, seenMessageIds, 2)).toBe(true);
      expect(trackRelayMessageId("", pendingAckIds, seenMessageIds, 2)).toBe(true);
      expect(pendingAckIds).toEqual([]);

      expect(trackRelayMessageId("a", pendingAckIds, seenMessageIds, 2)).toBe(true);
      expect(trackRelayMessageId("a", pendingAckIds, seenMessageIds, 2)).toBe(false);
      expect(pendingAckIds).toEqual(["a", "a"]);

      expect(trackRelayMessageId("b", pendingAckIds, seenMessageIds, 2)).toBe(true);
      expect(trackRelayMessageId("c", pendingAckIds, seenMessageIds, 2)).toBe(true);
      // "a" was evicted because maxSeenEntries = 2
      expect(trackRelayMessageId("a", pendingAckIds, seenMessageIds, 2)).toBe(true);
    });
  });

  describe("WebRTC ICE state and candidate-pair diagnostic helpers", () => {
    function makeConn(peerConnection?: PeerConnectionLike | null): DataConnectionLike {
      return {
        open: true,
        peerConnection,
        send: vi.fn(),
        close: vi.fn(),
        on: vi.fn(),
      };
    }

    it("reads only allowlisted ICE and signaling states and degrades silently on missing or throwing peerConnection", () => {
      expect(readPeerConnectionIceSnapshot(null)).toEqual({});
      expect(readPeerConnectionIceSnapshot(makeConn(undefined))).toEqual({});
      expect(hasIceStateSnapshot(readPeerConnectionIceSnapshot(makeConn(null)))).toBe(false);

      const snapshot = readPeerConnectionIceSnapshot(
        makeConn({
          iceConnectionState: "CHECKING",
          iceGatheringState: "gathering",
          connectionState: "connecting",
          signalingState: "have-local-offer",
        }),
      );
      expect(snapshot).toEqual({
        iceConnectionState: "checking",
        iceGatheringState: "gathering",
        connectionState: "connecting",
        signalingState: "have-local-offer",
      });
      expect(hasIceStateSnapshot(snapshot)).toBe(true);

      // Strips unexpected strings, IP addresses, SDP fragments, and handles throwing getters
      const hostilePc: PeerConnectionLike = {
        iceConnectionState: "192.168.1.42:54321",
        iceGatheringState: "v=0 o=- 12345 IN IP4 10.0.0.1",
        get connectionState(): string {
          throw new Error("getter unavailable");
        },
        signalingState: "stable",
      };
      expect(readPeerConnectionIceSnapshot(makeConn(hostilePc))).toEqual({
        signalingState: "stable",
      });
    });

    it("extracts candidate-pair types and protocol via transport.selectedCandidatePairId while stripping IPs and ports", async () => {
      const statsMap = new Map<string, Record<string, unknown>>([
        [
          "t1",
          {
            id: "t1",
            type: "transport",
            selectedCandidatePairId: "pair-selected",
          },
        ],
        [
          "pair-other",
          {
            id: "pair-other",
            type: "candidate-pair",
            state: "succeeded",
            localCandidateId: "lc-host",
            remoteCandidateId: "rc-host",
          },
        ],
        [
          "pair-selected",
          {
            id: "pair-selected",
            type: "candidate-pair",
            state: "succeeded",
            nominated: true,
            localCandidateId: "lc-srflx",
            remoteCandidateId: "rc-prflx",
          },
        ],
        [
          "lc-srflx",
          {
            id: "lc-srflx",
            type: "local-candidate",
            candidateType: "srflx",
            protocol: "UDP",
            address: "203.0.113.10",
            ip: "203.0.113.10",
            port: 51234,
            relatedAddress: "192.168.1.5",
            relatedPort: 50000,
          },
        ],
        [
          "rc-prflx",
          {
            id: "rc-prflx",
            type: "remote-candidate",
            candidateType: "prflx",
            protocol: "udp",
            address: "198.51.100.7",
            port: 60123,
          },
        ],
      ]);

      const getStats = vi.fn().mockResolvedValue(statsMap);
      const summary = await readSelectedCandidatePairSummary(makeConn({ getStats }));

      expect(getStats).toHaveBeenCalledTimes(1);
      expect(summary).toEqual({
        localCandidateType: "srflx",
        remoteCandidateType: "prflx",
        candidateProtocol: "udp",
      });
      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain("203.0.113.10");
      expect(serialized).not.toContain("198.51.100.7");
      expect(serialized).not.toContain("51234");
      expect(serialized).not.toContain("60123");
    });

    it("falls back to selected/nominated candidate-pair and fails silently when getStats rejects or throws", async () => {
      const fallbackMap = new Map<string, Record<string, unknown>>([
        [
          "pair-1",
          {
            id: "pair-1",
            type: "candidate-pair",
            state: "succeeded",
            nominated: true,
            localCandidateId: "lc-1",
            remoteCandidateId: "rc-1",
          },
        ],
        [
          "lc-1",
          {
            id: "lc-1",
            type: "local-candidate",
            candidateType: "host",
            protocol: "tcp",
          },
        ],
        [
          "rc-1",
          {
            id: "rc-1",
            type: "remote-candidate",
            candidateType: "relay",
            protocol: "tcp",
          },
        ],
      ]);

      expect(
        await readSelectedCandidatePairSummary(
          makeConn({ getStats: () => Promise.resolve(fallbackMap) }),
        ),
      ).toEqual({
        localCandidateType: "host",
        remoteCandidateType: "relay",
        candidateProtocol: "tcp",
      });

      expect(await readSelectedCandidatePairSummary(makeConn(undefined))).toBeNull();
      expect(await readSelectedCandidatePairSummary(makeConn({}))).toBeNull();
      expect(
        await readSelectedCandidatePairSummary(
          makeConn({ getStats: () => Promise.reject(new Error("stats blocked")) }),
        ),
      ).toBeNull();
      expect(
        await readSelectedCandidatePairSummary(
          makeConn({
            getStats: () => {
              throw new Error("sync stats error");
            },
          }),
        ),
      ).toBeNull();
    });
  });
});
