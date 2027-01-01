import type {
  ClientToHostMessage,
  HostToClientMessage,
  RoomState,
  SanitizedRoomState,
} from "@/types";
import type { HostMessageTransportContext } from "./hostMessageRouter";
import {
  BROADCAST_CHANNEL_NAME,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type BroadcastEnvelope,
  isValidBroadcastEnvelope,
} from "./protocol";
import { teardownBroadcastChannel } from "./transportHelpers";

type RoomSanitizer = (room: RoomState, peerPlayerId: string | null) => SanitizedRoomState;

interface HostLocalChannelDeps {
  broadcastChannelFactory: BroadcastChannelFactory;
  isDisposed: () => boolean;
  getRoomCode: () => string;
  onClientMessage: (msg: ClientToHostMessage, senderId: string) => void;
  onPeerDisconnected: (playerId: string) => void;
}

export function createHostLocalChannel(deps: HostLocalChannelDeps) {
  let broadcastChannel: BroadcastChannelLike | null = null;
  const senderIdToLocalPlayer = new Map<string, string>();
  const localPlayerToSenderId = new Map<string, string>();

  function post(targetId: string, payload: HostToClientMessage): void {
    const currentCode = deps.getRoomCode();
    if (!broadcastChannel || !currentCode) return;
    const envelope: BroadcastEnvelope = {
      channel: BROADCAST_CHANNEL_NAME,
      roomCode: currentCode,
      direction: "h2c",
      targetId,
      payload,
    };
    try {
      broadcastChannel.postMessage(envelope);
    } catch {
      // benign-catch: ignore closed BroadcastChannel errors
    }
  }

  function close(notifyClosed: boolean): void {
    const channel = broadcastChannel;
    broadcastChannel = null;
    if (!channel) return;

    const currentCode = deps.getRoomCode();
    const closeEnvelope: BroadcastEnvelope | undefined =
      notifyClosed && currentCode
        ? {
            channel: BROADCAST_CHANNEL_NAME,
            roomCode: currentCode,
            direction: "host_closed",
          }
        : undefined;

    teardownBroadcastChannel(channel, closeEnvelope);
  }

  function open(): void {
    close(false);
    const channel = deps.broadcastChannelFactory(BROADCAST_CHANNEL_NAME);
    if (!channel) return;
    broadcastChannel = channel;

    channel.onmessage = (ev) => {
      if (deps.isDisposed()) return;
      if (!isValidBroadcastEnvelope(ev.data)) return;
      const env = ev.data;
      const currentCode = deps.getRoomCode();
      if (env.roomCode !== currentCode) return;

      if (env.direction === "probe") {
        const ack: BroadcastEnvelope = {
          channel: BROADCAST_CHANNEL_NAME,
          roomCode: currentCode,
          direction: "probe_ack",
          targetId: env.senderId,
        };
        try {
          channel.postMessage(ack);
        } catch {
          // benign-catch: ignore postMessage error on closing BroadcastChannel
        }
        return;
      }

      if (env.direction === "tab_closed") {
        const boundId = senderIdToLocalPlayer.get(env.senderId);
        if (boundId) {
          senderIdToLocalPlayer.delete(env.senderId);
          if (localPlayerToSenderId.get(boundId) === env.senderId) {
            localPlayerToSenderId.delete(boundId);
            if (!deps.isDisposed()) {
              deps.onPeerDisconnected(boundId);
            }
          }
        }
        return;
      }

      if (env.direction === "c2h") {
        deps.onClientMessage(env.payload, env.senderId);
      }
    };
  }

  function bindPlayer(playerId: string, senderId: string): void {
    const oldSender = localPlayerToSenderId.get(playerId);
    if (oldSender && oldSender !== senderId) {
      senderIdToLocalPlayer.delete(oldSender);
      localPlayerToSenderId.delete(playerId);
    }
    senderIdToLocalPlayer.set(senderId, playerId);
    localPlayerToSenderId.set(playerId, senderId);
  }

  function unbindPlayer(playerId: string): void {
    const existing = localPlayerToSenderId.get(playerId);
    if (existing === undefined) return;
    localPlayerToSenderId.delete(playerId);
    if (senderIdToLocalPlayer.get(existing) === playerId) {
      senderIdToLocalPlayer.delete(existing);
    }
  }

  function unbindSender(senderId: string, playerId: string): void {
    senderIdToLocalPlayer.delete(senderId);
    if (localPlayerToSenderId.get(playerId) === senderId) {
      localPlayerToSenderId.delete(playerId);
    }
  }

  return {
    get isOpen(): boolean {
      return broadcastChannel !== null;
    },

    open,
    close,
    post,
    bindPlayer,
    unbindPlayer,
    unbindSender,

    getPlayerForSender(senderId: string): string | undefined {
      return senderIdToLocalPlayer.get(senderId);
    },

    getSenderForPlayer(playerId: string): string | undefined {
      return localPlayerToSenderId.get(playerId);
    },

    getBoundPlayerIds(): IterableIterator<string> {
      return localPlayerToSenderId.keys();
    },

    createMessageContext(
      senderId: string,
      helpers: {
        isHijackingPlayer: (playerId: string) => boolean;
        onBeforeBind: (playerId: string) => void;
        onAfterBind: () => void;
      },
    ): HostMessageTransportContext {
      return {
        sendReply: (reply) => post(senderId, reply),
        getBoundPlayerId: () => senderIdToLocalPlayer.get(senderId),
        isHijackingPlayer: helpers.isHijackingPlayer,
        bindPlayer: (playerId) => {
          helpers.onBeforeBind(playerId);
          bindPlayer(playerId, senderId);
          helpers.onAfterBind();
        },
        unbindLeavingPlayer: (playerId) => unbindSender(senderId, playerId),
      };
    },

    broadcastRoom(room: RoomState, sanitize: RoomSanitizer, serverNow: number): void {
      if (!broadcastChannel || localPlayerToSenderId.size === 0) return;
      for (const [playerId, senderId] of localPlayerToSenderId.entries()) {
        const sanitized = sanitize(room, playerId);
        post(senderId, {
          type: "SYNC_ROOM",
          room: sanitized,
          serverNow,
        });
      }
    },

    broadcastReaction(msg: Extract<HostToClientMessage, { type: "REACTION_BURST" }>): void {
      if (!broadcastChannel || localPlayerToSenderId.size === 0) return;
      for (const senderId of localPlayerToSenderId.values()) {
        post(senderId, msg);
      }
    },

    kickPlayer(playerId: string, kickMsg: Extract<HostToClientMessage, { type: "KICKED" }>): void {
      const localSender = localPlayerToSenderId.get(playerId);
      if (!localSender) return;
      localPlayerToSenderId.delete(playerId);
      senderIdToLocalPlayer.delete(localSender);
      post(localSender, kickMsg);
    },

    clearBindings(): void {
      senderIdToLocalPlayer.clear();
      localPlayerToSenderId.clear();
    },

    dispose(): void {
      close(true);
      senderIdToLocalPlayer.clear();
      localPlayerToSenderId.clear();
    },
  };
}
