import { postRelayJsonWithTiming, type TransportFallbackReason } from "../protocol";
import type {
  HostRelayChannelDeps,
  HostRelayState,
  RelayErrorMeta,
  RelayHttpMeta,
  RelayInboxMessage,
} from "./types";

export interface OpenRoomHelpers {
  targetCode: string;
  token: string;
  isRehydration: boolean;
  isStaleSession: () => boolean;
  canFallbackToPeer: () => boolean;
  fallbackToPeer: (reason: TransportFallbackReason, meta?: RelayHttpMeta) => void;
  reportRelayOpenFailure: (
    status?: "offline" | "error",
    meta?: RelayErrorMeta,
    terminal?: boolean,
  ) => void;
  applyHostSuperseded: (hostEpoch: number | undefined, meta?: RelayHttpMeta) => void;
  activateRelay: (
    initialMessages?: RelayInboxMessage[],
    initialPresence?: Record<string, number>,
  ) => void;
  clearRelayRehydrateTimer: () => void;
  reopenOnConflict: () => void;
  pollRelayInbox: () => Promise<void>;
}

/**
 * Attempts to resume an existing relay room using `host_poll`.
 * Returns `true` if the open flow has reached a terminal decision (resumed, failed, or stale),
 * or `false` if the room was not found (404 / ROOM_NOT_FOUND) and `host_open` should run next.
 */
export async function attemptResumeRelayRoom(
  deps: HostRelayChannelDeps,
  state: HostRelayState,
  helpers: OpenRoomHelpers,
): Promise<boolean> {
  const {
    response: pollRes,
    rttMs: pollRttMs,
    httpStatus: pollHttpStatus,
    requestId: pollRequestId,
  } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
    action: "host_poll",
    code: helpers.targetCode,
    hostToken: helpers.token,
    afterSeq: 0,
  });
  if (helpers.isStaleSession()) return true;
  if (!pollRes) {
    helpers.reportRelayOpenFailure("offline", {
      rttMs: pollRttMs,
      errorCode: "NETWORK_ERROR",
      requestId: pollRequestId,
    });
    return true;
  }

  type RelayPollResponse = {
    ok?: boolean;
    error?: string;
    hostEpoch?: unknown;
    messages?: RelayInboxMessage[];
    presence?: Record<string, number>;
  };
  let pollData: RelayPollResponse | null = null;
  try {
    pollData = (await pollRes.json()) as RelayPollResponse;
  } catch {
    // benign-catch: surfaced via typed relay_open_failed diagnostic
    helpers.reportRelayOpenFailure(pollRes.status === 403 ? "error" : "offline", {
      httpStatus: pollHttpStatus,
      rttMs: pollRttMs,
      errorCode: "INVALID_JSON",
      requestId: pollRequestId,
    });
    return true;
  }
  if (helpers.isStaleSession()) return true;

  if (pollRes.ok && pollData?.ok) {
    state.relayRehydrateAttempts = 0;
    deps.emitDiagnostic({
      kind: "relay_rtt",
      mode: "relay",
      action: "host_poll",
      rttMs: pollRttMs,
      ok: true,
      httpStatus: pollHttpStatus,
    });
    helpers.activateRelay(
      Array.isArray(pollData.messages) ? pollData.messages : undefined,
      pollData.presence,
    );
    return true;
  }

  if (pollRes.status !== 404 && pollData?.error !== "ROOM_NOT_FOUND") {
    if (pollRes.status === 403 && pollData?.error === "HOST_SUPERSEDED") {
      helpers.applyHostSuperseded(
        typeof pollData.hostEpoch === "number" ? pollData.hostEpoch : undefined,
        {
          httpStatus: pollHttpStatus ?? 403,
          rttMs: pollRttMs,
          requestId: pollRequestId,
        },
      );
      return true;
    }
    const isTerminalRoomClosed = pollRes.status === 410 || pollData?.error === "ROOM_CLOSED";
    helpers.reportRelayOpenFailure(
      pollRes.status === 403 ? "error" : "offline",
      {
        httpStatus: pollHttpStatus,
        rttMs: pollRttMs,
        errorCode: pollData?.error ?? (isTerminalRoomClosed ? "ROOM_CLOSED" : undefined),
        requestId: pollRequestId,
      },
      isTerminalRoomClosed || pollRes.status === 403,
    );
    return true;
  }

  return false;
}

/**
 * Attempts to open (or re-create) the relay room via `host_open`, handling 409 rotation,
 * 403 host superseding, PeerJS fallback on non-JSON/5xx responses, and relay activation.
 */
export async function attemptCreateRelayRoom(
  deps: HostRelayChannelDeps,
  helpers: OpenRoomHelpers,
): Promise<void> {
  const {
    response: res,
    rttMs,
    httpStatus,
    requestId,
  } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, {
    action: "host_open",
    code: helpers.targetCode,
    hostToken: helpers.token,
  });
  if (helpers.isStaleSession()) return;
  if (!res) {
    if (helpers.canFallbackToPeer()) {
      helpers.fallbackToPeer("relay_network_error", { rttMs, requestId });
    } else {
      helpers.reportRelayOpenFailure("offline", { rttMs, errorCode: "NETWORK_ERROR", requestId });
    }
    return;
  }
  if (res.status === 409) {
    if (!helpers.isRehydration && deps.tryRotateRoomCode({ httpStatus, rttMs })) {
      deps.setIsResumeMode(false);
      helpers.reopenOnConflict();
      deps.onRelayConflictRotated();
    } else if (!deps.isPeerReady()) {
      helpers.clearRelayRehydrateTimer();
      deps.emitDiagnostic({
        kind: "relay_open_failed",
        mode: "relay",
        httpStatus: 409,
        errorCode: "ROOM_CONFLICT",
        rttMs,
        requestId,
        terminalStatus: "error",
      });
      deps.onTerminalRelayConflict();
    }
    return;
  }
  if (!res.ok) {
    let isStructuredJsonError = false;
    let parsedErrorCode: string | undefined;
    let parsedHostEpoch: number | undefined;
    try {
      const errBody = (await res.json()) as {
        ok?: unknown;
        error?: unknown;
        hostEpoch?: unknown;
      };
      if (
        errBody !== null &&
        typeof errBody === "object" &&
        !Array.isArray(errBody) &&
        (errBody.ok === false || typeof errBody.error === "string")
      ) {
        isStructuredJsonError = true;
        if (typeof errBody.error === "string") {
          parsedErrorCode = errBody.error;
        }
        if (typeof errBody.hostEpoch === "number") {
          parsedHostEpoch = errBody.hostEpoch;
        }
      }
    } catch {
      // benign-catch: non-JSON error response (e.g. static host 404 or proxy 5xx HTML)
    }
    if (helpers.isStaleSession()) return;

    if (res.status === 403 && parsedErrorCode === "HOST_SUPERSEDED") {
      helpers.applyHostSuperseded(parsedHostEpoch, {
        httpStatus: httpStatus ?? 403,
        rttMs,
        requestId,
      });
      return;
    }

    if (
      !isStructuredJsonError &&
      (res.status === 404 || res.status >= 500) &&
      helpers.canFallbackToPeer()
    ) {
      helpers.fallbackToPeer(res.status >= 500 ? "relay_http_error" : "relay_non_json", {
        httpStatus,
        rttMs,
        requestId,
      });
      return;
    }
    const isTerminalOpenError =
      res.status === 403 || res.status === 410 || parsedErrorCode === "ROOM_CLOSED";
    helpers.reportRelayOpenFailure(
      res.status === 403 ? "error" : "offline",
      {
        httpStatus,
        rttMs,
        errorCode: parsedErrorCode ?? (res.status === 410 ? "ROOM_CLOSED" : undefined),
        requestId,
      },
      isTerminalOpenError,
    );
    return;
  }
  try {
    const data = (await res.json()) as { ok?: boolean };
    if (!data?.ok) {
      helpers.reportRelayOpenFailure("offline", {
        httpStatus,
        rttMs,
        errorCode: "INVALID_RESPONSE",
        requestId,
      });
      return;
    }
  } catch {
    // benign-catch: surfaced via typed fallback_to_peer or relay_open_failed diagnostic
    if (helpers.canFallbackToPeer()) {
      helpers.fallbackToPeer("relay_non_json", { httpStatus, rttMs, requestId });
    } else {
      helpers.reportRelayOpenFailure("offline", {
        httpStatus,
        rttMs,
        errorCode: "INVALID_JSON",
        requestId,
      });
    }
    return;
  }
  if (helpers.isStaleSession()) return;

  deps.emitDiagnostic({
    kind: "relay_rtt",
    mode: "relay",
    action: "host_open",
    rttMs,
    ok: true,
    httpStatus,
  });
  helpers.activateRelay();
  void helpers.pollRelayInbox();
}
