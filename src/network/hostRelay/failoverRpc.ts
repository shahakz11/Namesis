import { isReservedLocalPlayerId, isSafeIdentifier, isValidReconnectToken } from "@/types";
import { type HostTransferResult, postRelayJsonWithTiming } from "../protocol";
import { sanitizeDiagnosticCode, withOptionalAckIds } from "../transportHelpers";
import type { HostRelayChannelDeps, HostRelayState } from "./types";

export async function transferRelayHost(
  deps: HostRelayChannelDeps,
  state: HostRelayState,
  targetPlayerId: string,
  getPendingAckIds: () => readonly string[],
  resetRelaySessionState: (clearResumeState: boolean) => number,
): Promise<HostTransferResult> {
  const targetCode = deps.getRoomCode();
  if (deps.isDisposed() || !state.relayActive || !targetCode || !state.relayHostToken) {
    return { ok: false };
  }
  const {
    response: res,
    rttMs,
    httpStatus,
    requestId,
    errorCode,
  } = await postRelayJsonWithTiming(
    deps.relayFetch,
    deps.relayEndpoint,
    withOptionalAckIds(
      {
        action: "host_transfer",
        code: targetCode,
        hostToken: state.relayHostToken,
        targetPlayerId,
      },
      getPendingAckIds(),
    ),
  );
  if (res) {
    deps.emitDiagnostic({
      kind: "relay_rtt",
      mode: "relay",
      action: "host_transfer",
      rttMs,
      ok: res.ok,
      httpStatus,
    });
  }
  const emitFail = (code?: string, status?: number): HostTransferResult => {
    deps.emitDiagnostic({
      kind: "host_failover",
      mode: "relay",
      action: "host_transfer",
      ok: false,
      ...(status !== undefined ? { httpStatus: status } : {}),
      ...(code ? { errorCode: code } : {}),
      rttMs,
      requestId,
    });
    return { ok: false };
  };
  if (!res) return emitFail("NETWORK_ERROR");
  if (!res.ok) return emitFail(errorCode, httpStatus);
  let demotedPlayerId: string | undefined;
  let demotedReconnectToken: string | undefined;
  try {
    const data = (await res.json()) as {
      ok?: boolean;
      error?: unknown;
      demotedPlayerId?: unknown;
      demotedReconnectToken?: unknown;
    };
    if (!data?.ok) {
      return emitFail(
        typeof data?.error === "string" ? sanitizeDiagnosticCode(data.error) : "INVALID_RESPONSE",
        httpStatus,
      );
    }
    if (
      isSafeIdentifier(data.demotedPlayerId, 2, 64) &&
      !isReservedLocalPlayerId(data.demotedPlayerId) &&
      isValidReconnectToken(data.demotedReconnectToken)
    ) {
      demotedPlayerId = data.demotedPlayerId;
      demotedReconnectToken = data.demotedReconnectToken;
    }
  } catch {
    // benign-catch: invalid JSON transfer response treated as failure
    return emitFail("INVALID_JSON", httpStatus);
  }
  deps.emitDiagnostic({
    kind: "host_failover",
    mode: "relay",
    action: "host_transfer",
    ok: true,
    httpStatus,
    rttMs,
    requestId,
  });
  resetRelaySessionState(true);
  return demotedPlayerId && demotedReconnectToken
    ? { ok: true, demotedPlayerId, demotedReconnectToken }
    : { ok: true };
}

export async function leaveRelayRoom(
  deps: HostRelayChannelDeps,
  state: HostRelayState,
  options: { handoff?: boolean } | undefined,
  getPendingAckIds: () => readonly string[],
  resetRelaySessionState: (clearResumeState: boolean) => number,
): Promise<boolean> {
  const targetCode = deps.getRoomCode();
  if (deps.isDisposed()) return false;
  if (!options?.handoff || !state.relayActive || !targetCode || !state.relayHostToken) {
    return false;
  }
  const leavePayload = withOptionalAckIds(
    {
      action: "host_leave",
      code: targetCode,
      hostToken: state.relayHostToken,
    },
    getPendingAckIds(),
  );
  resetRelaySessionState(true);
  const {
    response: res,
    rttMs,
    httpStatus,
    requestId,
    errorCode,
  } = await postRelayJsonWithTiming(deps.relayFetch, deps.relayEndpoint, leavePayload);
  if (res) {
    deps.emitDiagnostic({
      kind: "relay_rtt",
      mode: "relay",
      action: "host_leave",
      rttMs,
      ok: res.ok,
      httpStatus,
    });
  }
  if (!res) {
    deps.emitDiagnostic({
      kind: "host_failover",
      mode: "relay",
      action: "host_leave",
      ok: false,
      errorCode: "NETWORK_ERROR",
      rttMs,
      requestId,
    });
    return false;
  }
  if (!res.ok) {
    deps.emitDiagnostic({
      kind: "host_failover",
      mode: "relay",
      action: "host_leave",
      ok: false,
      httpStatus,
      ...(errorCode ? { errorCode } : {}),
      rttMs,
      requestId,
    });
    return false;
  }
  deps.emitDiagnostic({
    kind: "host_failover",
    mode: "relay",
    action: "host_leave",
    ok: true,
    httpStatus,
    rttMs,
    requestId,
  });
  return true;
}
