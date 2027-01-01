import { createRoomState } from "@/engine/room";
import type { GameSettings, Player, RoomState } from "@/types";

export interface MakeRoomOptions extends Omit<Partial<RoomState>, "players" | "settings"> {
  code?: string;
  players?: readonly Player[] | Record<string, Player>;
  settings?: Partial<GameSettings>;
}

export function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "p1",
    nickname: "Player",
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function isPlayerArray(value: unknown): value is readonly Player[] {
  return Array.isArray(value);
}

export function makeRoom(options?: MakeRoomOptions): RoomState;
export function makeRoom(
  players: readonly Player[],
  settings?: Partial<GameSettings>,
  overrides?: Omit<MakeRoomOptions, "players" | "settings">,
): RoomState;
export function makeRoom(
  playersOrOptions: readonly Player[] | MakeRoomOptions = {},
  settingsArg?: Partial<GameSettings>,
  overridesArg?: Omit<MakeRoomOptions, "players" | "settings">,
): RoomState {
  const options: MakeRoomOptions = isPlayerArray(playersOrOptions)
    ? {
        ...overridesArg,
        players: playersOrOptions,
        settings: settingsArg,
      }
    : playersOrOptions;

  const { code = "ROOM1", players, settings, ...overrides } = options;
  const room = createRoomState(code, {
    roundsCount: 3,
    ...settings,
  });

  if (isPlayerArray(players)) {
    for (const player of players) {
      room.players[player.id] = player;
    }
  } else if (players) {
    room.players = { ...players };
  }

  return {
    ...room,
    ...overrides,
    settings: room.settings,
  };
}
