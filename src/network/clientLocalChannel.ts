import { classifyErrorKind } from "@/telemetry/diagnostics";
import type { ClientToHostMessage } from "@/types";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  isValidBroadcastEnvelope,
} from "./protocol";
import {
  type TransportDiagnosticPayloadWithOptionalMode,
  teardownBroadcastChannel,
} from "./transportHelpers";

export interface ClientLocalChannelOptions {
  localProbeTimeoutMs?: number;
}

interface ClientLocalChannelDeps extends ClientLocalChannelOptions {
  broadcastChannelFactory: BroadcastChannelFactory;
  isDisposed: () => boolean;
  isInactive: () => boolean;
  getRoomCode: () => string;
  getTabSenderId: () => string;
  hasJoinedOnce: () => boolean;
  emitDiagnostic: (payload: TransportDiagnosticPayloadWithOptionalMode) => void;
  buildHandshakeMessage: (useRejoin: boolean) => ClientToHostMessage;
  sendHandshake: (msg: ClientToHostMessage) => boolean;
  onProbeAck: () => void;
  onInvalidJoinPayload: () => void;
  onHostClosed: () => void;
  onHostMessage: (payload: unknown) => void;
  onFallbackToRelay: (useRejoin: boolean) => void;
}

export function createClientLocalChannel(deps: ClientLocalChannelDeps) {
  let broadcastChannel: BroadcastChannelLike | null = null;
  let localTabMode = false;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;

  function clearProbeTimer(): void {
    if (probeTimer !== null) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
  }

  function close(notifyTabClosed: boolean): void {
    const channel = broadcastChannel;
    broadcastChannel = null;
    if (!channel) return;

    const roomCode = deps.getRoomCode();
    const closeEnvelope: BroadcastEnvelope | undefined =
      notifyTabClosed && localTabMode && deps.hasJoinedOnce() && roomCode
        ? {
            channel: BROADCAST_CHANNEL_NAME,
            roomCode,
            direction: "tab_closed",
            senderId: deps.getTabSenderId(),
          }
        : undefined;

    teardownBroadcastChannel(channel, closeEnvelope);
  }

  function send(msg: ClientToHostMessage): boolean {
    const roomCode = deps.getRoomCode();
    if (!broadcastChannel || !roomCode) return false;
    const env: BroadcastEnvelope = {
      channel: BROADCAST_CHANNEL_NAME,
      roomCode,
      direction: "c2h",
      senderId: deps.getTabSenderId(),
      payload: msg,
    };
    try {
      broadcastChannel.postMessage(env);
      return true;
    } catch (err) {
      deps.emitDiagnostic({
        kind: "transport_error",
        mode: "local",
        failureStage: "broadcast_send",
        errorKind: classifyErrorKind(err),
      });
      return false;
    }
  }

  function probeOrFallback(useRejoin: boolean): void {
    const channel = deps.broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
    if (!channel) {
      deps.onFallbackToRelay(useRejoin);
      return;
    }

    broadcastChannel = channel;
    let answered = false;

    channel.onmessage = (ev) => {
      if (deps.isDisposed() || broadcastChannel !== channel) return;
      if (!isValidBroadcastEnvelope(ev.data)) return;
      const env = ev.data;
      if (env.roomCode !== deps.getRoomCode()) return;

      const tabSenderId = deps.getTabSenderId();
      if (env.direction === "probe_ack" && env.targetId === tabSenderId && !answered) {
        answered = true;
        clearProbeTimer();
        localTabMode = true;
        deps.onProbeAck();
        const msg = deps.buildHandshakeMessage(useRejoin);
        if (!deps.sendHandshake(msg)) {
          close(false);
          localTabMode = false;
          deps.onInvalidJoinPayload();
        }
        return;
      }

      if (env.direction === "host_closed" && localTabMode) {
        deps.onHostClosed();
        return;
      }

      if (env.direction === "h2c" && env.targetId === tabSenderId && localTabMode) {
        deps.onHostMessage(env.payload);
      }
    };

    const probeEnv: BroadcastEnvelope = {
      channel: BROADCAST_CHANNEL_NAME,
      roomCode: deps.getRoomCode(),
      direction: "probe",
      senderId: deps.getTabSenderId(),
    };
    try {
      channel.postMessage(probeEnv);
    } catch (err) {
      deps.emitDiagnostic({
        kind: "transport_error",
        mode: "local",
        failureStage: "broadcast_probe",
        errorKind: classifyErrorKind(err),
        level: "debug",
      });
      close(false);
      deps.onFallbackToRelay(useRejoin);
      return;
    }

    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (answered || deps.isInactive()) return;
      close(false);
      deps.onFallbackToRelay(useRejoin);
    }, deps.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS);
  }

  return {
    get isActive(): boolean {
      return localTabMode;
    },

    probeOrFallback,
    send,
    clearProbeTimer,
    close,

    setInactive(): void {
      localTabMode = false;
    },

    dispose(notifyTabClosed: boolean): void {
      clearProbeTimer();
      close(notifyTabClosed);
      localTabMode = false;
    },
  };
}
