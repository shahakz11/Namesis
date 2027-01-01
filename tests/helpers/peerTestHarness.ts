import type { BroadcastChannelLike, BroadcastChannelMessageEventLike } from "@/network/protocol";
import { DEFAULT_GAME_SETTINGS, type RoomState } from "@/types";

export {
  type Listener,
  MiniEmitter,
  MockDataConnection,
  MockPeer,
  MockPeerNetwork,
} from "./peerMocks";

/* -------------------------------------------------------------------------- */
/* Hermetic In-Memory Mocks for BroadcastChannel                              */
/* -------------------------------------------------------------------------- */

export class MockBroadcastChannelHub {
  private channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly allCreated: MockBroadcastChannel[] = [];

  create = (name: string): BroadcastChannelLike => {
    const ch = new MockBroadcastChannel(name, this);
    let set = this.channels.get(name);
    if (!set) {
      set = new Set();
      this.channels.set(name, set);
    }
    set.add(ch);
    this.allCreated.push(ch);
    return ch;
  };

  dispatch(sender: MockBroadcastChannel, data: unknown): void {
    const peers = this.channels.get(sender.name);
    if (!peers) return;
    // Clone via JSON to mimic structured clone isolation
    const cloned: unknown = JSON.parse(JSON.stringify(data));
    for (const target of [...peers]) {
      if (target === sender || target.closed) continue;
      target.onmessage?.({ data: cloned });
    }
  }

  remove(ch: MockBroadcastChannel): void {
    this.channels.get(ch.name)?.delete(ch);
  }
}

export class MockBroadcastChannel implements BroadcastChannelLike {
  readonly name: string;
  onmessage: ((ev: BroadcastChannelMessageEventLike) => void) | null = null;
  closed = false;
  private readonly hub: MockBroadcastChannelHub;

  constructor(name: string, hub: MockBroadcastChannelHub) {
    this.name = name;
    this.hub = hub;
  }

  postMessage(message: unknown): void {
    if (this.closed) {
      throw new Error("BroadcastChannel is closed");
    }
    this.hub.dispatch(this, message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onmessage = null;
    this.hub.remove(this);
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

export function makeTestRoom(overrides: Partial<RoomState> = {}): RoomState {
  const now = Date.now();
  return {
    code: "ABCDE",
    phase: "input",
    round: 1,
    constraint: "none",
    usedConstraints: [],
    settings: { ...DEFAULT_GAME_SETTINGS },
    phaseStartedAt: now,
    roundEndsAt: now + 30_000,
    roundRemainingMs: 30_000,
    roundTotalDurationMs: 30_000,
    isPaused: false,
    roundToken: 1,
    isFinalizingRound: false,
    players: {
      p_alice: {
        id: "p_alice",
        nickname: "אליס",
        score: 100,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 42,
      },
      p_bob: {
        id: "p_bob",
        nickname: "בוב",
        score: 70,
        isBot: false,
        isHost: false,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 300,
      },
    },
    submissions: {
      1: {
        p_alice: {
          playerId: "p_alice",
          rawName: "אחיתופל",
          normalizedName: "אחיתופל",
          submittedAt: now,
        },
        p_bob: {
          playerId: "p_bob",
          rawName: "עתליה",
          normalizedName: "עתליה",
          submittedAt: now,
        },
      },
    },
    submittedPlayerIds: ["p_alice", "p_bob"],
    roundResults: {},
    rarestOverall: null,
    mostCommonOverall: null,
    mostConsistentPlayer: null,
    totalDuplicateCollisions: 0,
    version: 3,
    updatedAt: now,
    ...overrides,
  };
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
