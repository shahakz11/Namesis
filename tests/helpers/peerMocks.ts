import type {
  DataConnectionLike,
  PeerConnectionLike,
  PeerErrorLike,
  PeerLike,
} from "@/network/protocol";

export type Listener = (...args: never[]) => void;

export class MiniEmitter {
  private listeners: Record<string, Listener[]> = {};

  on(event: string, cb: Listener): this {
    const list = this.listeners[event] ?? [];
    list.push(cb);
    this.listeners[event] = list;
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners[event] ?? [];
    for (const cb of [...list]) {
      (cb as (...a: unknown[]) => void)(...args);
    }
  }
}

export class MockDataConnection extends MiniEmitter implements DataConnectionLike {
  readonly peer: string;
  open = false;
  closed = false;
  sent: unknown[] = [];
  remote: MockDataConnection | null = null;
  peerConnection?: PeerConnectionLike | null;

  constructor(remotePeerId: string) {
    super();
    this.peer = remotePeerId;
  }

  send(data: unknown): void {
    if (!this.open || this.closed) {
      throw new Error("Connection is not open");
    }
    this.sent.push(data);
    if (this.remote?.open && !this.remote.closed) {
      this.remote.emit("data", data);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.emit("close");
    if (this.remote && !this.remote.closed) {
      const other = this.remote;
      other.closed = true;
      other.open = false;
      other.emit("close");
    }
  }

  /** Simulates abrupt one-sided drop or error */
  simulateOpen(): void {
    this.open = true;
    this.emit("open");
  }

  simulateData(payload: unknown): void {
    this.emit("data", payload);
  }

  simulateError(err: PeerErrorLike): void {
    this.emit("error", err);
  }
}

export class MockPeer extends MiniEmitter implements PeerLike {
  readonly id: string;
  destroyed = false;
  disconnected = false;
  readonly connections: MockDataConnection[] = [];
  lastConnectOptions: { reliable?: boolean; serialization?: string } | undefined;
  private readonly network: MockPeerNetwork;

  constructor(id: string, network: MockPeerNetwork) {
    super();
    this.id = id;
    this.network = network;
  }

  connect(
    targetPeerId: string,
    options?: { reliable?: boolean; serialization?: string },
  ): DataConnectionLike {
    this.lastConnectOptions = options;
    const clientSide = new MockDataConnection(targetPeerId);
    const hostPeer = this.network.getPeer(targetPeerId);
    this.connections.push(clientSide);

    if (!hostPeer || hostPeer.destroyed) {
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit("error", { type: "peer-unavailable", message: "Peer unavailable" });
        }
      });
      return clientSide;
    }

    const hostSide = new MockDataConnection(this.id);
    clientSide.remote = hostSide;
    hostSide.remote = clientSide;
    hostPeer.connections.push(hostSide);

    queueMicrotask(() => {
      if (this.destroyed || hostPeer.destroyed) return;
      hostPeer.emit("connection", hostSide);
      hostSide.simulateOpen();
      clientSide.simulateOpen();
    });

    return clientSide;
  }

  reconnect(): void {
    this.disconnected = false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.network.unregister(this.id, this);
    for (const conn of this.connections) {
      if (!conn.closed) {
        conn.close();
      }
    }
    this.emit("close");
  }
}

export class MockPeerNetwork {
  private readonly peers = new Map<string, MockPeer>();
  readonly createdPeers: MockPeer[] = [];
  private nextAutoId = 1;
  unavailableIds = new Set<string>();
  autoOpen = true;

  createPeer = (requestedId?: string): MockPeer => {
    const id = requestedId ?? `client-peer-${this.nextAutoId++}`;
    const peer = new MockPeer(id, this);
    this.createdPeers.push(peer);

    if (requestedId && (this.unavailableIds.has(requestedId) || this.peers.has(requestedId))) {
      queueMicrotask(() => {
        if (!peer.destroyed) {
          peer.emit("error", { type: "unavailable-id", message: `ID ${requestedId} is taken` });
        }
      });
      return peer;
    }

    this.peers.set(id, peer);
    if (this.autoOpen) {
      queueMicrotask(() => {
        if (!peer.destroyed) {
          peer.emit("open", id);
        }
      });
    }
    return peer;
  };

  getPeer(id: string): MockPeer | undefined {
    return this.peers.get(id);
  }

  unregister(id: string, peer: MockPeer): void {
    if (this.peers.get(id) === peer) {
      this.peers.delete(id);
    }
  }
}
