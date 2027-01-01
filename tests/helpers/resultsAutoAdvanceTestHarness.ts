import type { NameInsights } from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import type { RoomState, RoundResult } from "@/types";
import { makePlayer } from "./roomFixtures";

export const MOCK_INSIGHTS: Record<string, NameInsights> = {
  אדר: {
    name: "אדר",
    total: 42,
    gender: { male: 20, female: 22 },
    sectors: { jewish: 42, muslim: 0, christian: 0, druze: 0 },
    peakYear: 2018,
    peakYearCount: 8,
    decades: [
      { label: "2000-2009", shortLabel: "2000'", startYear: 2000, endYear: 2009, count: 10 },
      { label: "2010-2019", shortLabel: "2010'", startYear: 2010, endYear: 2019, count: 22 },
      { label: "2020-2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 10 },
    ],
  },
  איתמר: {
    name: "איתמר",
    total: 1240,
    gender: { male: 1240, female: 0 },
    sectors: { jewish: 1240, muslim: 0, christian: 0, druze: 0 },
    peakYear: 2015,
    peakYearCount: 180,
    decades: [
      { label: "2000-2009", shortLabel: "2000'", startYear: 2000, endYear: 2009, count: 350 },
      { label: "2010-2019", shortLabel: "2010'", startYear: 2010, endYear: 2019, count: 550 },
      { label: "2020-2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 340 },
    ],
  },
};

export function makeResultsRoom(overrides?: Partial<RoomState>): RoomState {
  const room = createRoomState("TV123", {
    hostPlays: false,
    roundsCount: 3,
    roundDurationSec: 30,
  });
  room.phase = "results";
  room.round = 1;
  room.roundRemainingMs = 0;
  room.roundTotalDurationMs = 0;
  room.roundEndsAt = null;
  room.isPaused = false;
  room.players = {
    p1: makePlayer({ id: "p1", nickname: "נועה", score: 120 }),
    p2: makePlayer({ id: "p2", nickname: "איתי", score: 70 }),
  };
  const results: RoundResult[] = [
    {
      playerId: "p1",
      nickname: "נועה",
      submittedName: "אדר",
      canonicalName: "אדר",
      count: 42,
      status: "valid",
      rank: 1,
      basePoints: 100,
      rarityBonus: 20,
      points: 120,
      rarityTier: "legendary",
      rarityPct: 95,
      source: "local_db",
    },
    {
      playerId: "p2",
      nickname: "איתי",
      submittedName: "איתמר",
      canonicalName: "איתמר",
      count: 1240,
      status: "valid",
      rank: 2,
      basePoints: 70,
      rarityBonus: 0,
      points: 70,
      rarityTier: "rare",
      rarityPct: 72,
      source: "local_db",
    },
  ];
  room.roundResults[1] = results;
  return { ...room, ...overrides };
}

export class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private listeners = new Set<(ev: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    const set = MockBroadcastChannel.channels.get(name) ?? new Set();
    set.add(this);
    MockBroadcastChannel.channels.set(name, set);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === "message") this.listeners.add(cb);
  }

  removeEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === "message") this.listeners.delete(cb);
  }

  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    const cloned = structuredClone(data);
    for (const peer of peers) {
      if (peer === this) continue;
      const ev = { data: structuredClone(cloned) } as MessageEvent;
      peer.onmessage?.(ev);
      for (const listener of peer.listeners) {
        listener(ev);
      }
    }
  }

  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
    this.listeners.clear();
    this.onmessage = null;
  }

  static reset(): void {
    MockBroadcastChannel.channels.clear();
  }
}
