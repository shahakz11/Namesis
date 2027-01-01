/**
 * Pure Team Mode squad management helpers:
 * default squad creation, smallest-squad auto-assignment, inline rename,
 * auto-balancing, and start-game readiness validation.
 */

import { DEFAULT_TEAM_NAMES } from "@/data/teamNames";
import {
  DEFAULT_UI_LOCALE,
  getOwnRecordValue,
  isValidTeamCount,
  type RoomState,
  TEAM_COLORS,
  type Team,
  type TeamCount,
  type UiLocale,
} from "@/types";

const DEFAULT_TEAM_COUNT: TeamCount = 2;
const MAX_TEAM_NAME_LENGTH = 24;

export function resolveTeamCount(value: unknown): TeamCount {
  return isValidTeamCount(value) ? value : DEFAULT_TEAM_COUNT;
}

export function getOrderedTeams(room: Pick<RoomState, "teams">): Team[] {
  if (!room.teams) return [];
  return Object.values(room.teams).sort((a, b) => a.id.localeCompare(b.id));
}

export function createDefaultTeams(
  teamCount: TeamCount = DEFAULT_TEAM_COUNT,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): Record<string, Team> {
  const names = DEFAULT_TEAM_NAMES[locale] ?? DEFAULT_TEAM_NAMES[DEFAULT_UI_LOCALE];
  const teams: Record<string, Team> = {};
  for (let i = 0; i < teamCount; i += 1) {
    const color = TEAM_COLORS[i] ?? TEAM_COLORS[0];
    const id = `team_${i + 1}`;
    teams[id] = {
      id,
      name: names[color],
      color,
    };
  }
  return teams;
}

/**
 * Replaces untouched default squad names (matched across all locales in `DEFAULT_TEAM_NAMES`
 * for each team's color) with the target locale's default name, preserving host-customized names.
 * Returns `true` if any squad name changed.
 */
export function relocalizeDefaultTeams(
  teams: Record<string, Team> | undefined,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): boolean {
  if (!teams) return false;
  const targetNames = DEFAULT_TEAM_NAMES[locale] ?? DEFAULT_TEAM_NAMES[DEFAULT_UI_LOCALE];
  const allLocaleNames = Object.values(DEFAULT_TEAM_NAMES);
  let changed = false;

  for (const team of Object.values(teams)) {
    const targetName = targetNames[team.color];
    if (!targetName) continue;
    const trimmed = team.name.trim();
    const isUntouchedDefault = allLocaleNames.some(
      (localeNames) => localeNames[team.color] === trimmed,
    );
    if (isUntouchedDefault && team.name !== targetName) {
      team.name = targetName;
      changed = true;
    }
  }

  return changed;
}

/**
 * Picks the squad ID with the fewest assigned players (tie-breaking by squad order).
 */
export function pickSmallestTeamId(room: Pick<RoomState, "players" | "teams">): string | undefined {
  const teams = getOrderedTeams(room);
  if (teams.length === 0) return undefined;

  const counts = new Map<string, number>();
  for (const team of teams) {
    counts.set(team.id, 0);
  }
  for (const player of Object.values(room.players)) {
    if (player.teamId && counts.has(player.teamId)) {
      counts.set(player.teamId, (counts.get(player.teamId) ?? 0) + 1);
    }
  }

  let bestTeamId = teams[0]?.id;
  let minCount = Number.POSITIVE_INFINITY;
  for (const team of teams) {
    const count = counts.get(team.id) ?? 0;
    if (count < minCount) {
      minCount = count;
      bestTeamId = team.id;
    }
  }
  return bestTeamId;
}

/**
 * Ensures `room.teams` matches `room.settings.teamCount` (preserving existing custom
 * squad names) and assigns any unassigned or orphaned players to the smallest squad.
 */
export function ensureRoomTeams(room: RoomState, locale: UiLocale = DEFAULT_UI_LOCALE): void {
  const teamCount = resolveTeamCount(room.settings.teamCount);
  room.settings.teamCount = teamCount;
  const defaults = createDefaultTeams(teamCount, locale);
  const existing = room.teams ?? {};
  const nextTeams: Record<string, Team> = {};

  for (const [teamId, defaultTeam] of Object.entries(defaults)) {
    const prev = getOwnRecordValue(existing, teamId);
    nextTeams[teamId] = prev
      ? {
          id: teamId,
          name: prev.name.trim() ? prev.name : defaultTeam.name,
          color: prev.color ?? defaultTeam.color,
        }
      : defaultTeam;
  }

  room.teams = nextTeams;

  for (const player of Object.values(room.players)) {
    if (!player.teamId || !getOwnRecordValue(nextTeams, player.teamId)) {
      player.teamId = pickSmallestTeamId(room);
    }
  }
}

/**
 * Assigns a player to a specific squad ID if both exist in the room.
 */
export function assignPlayerToTeam(room: RoomState, playerId: string, teamId: string): boolean {
  if (!room.teams) return false;
  const player = getOwnRecordValue(room.players, playerId);
  const team = getOwnRecordValue(room.teams, teamId);
  if (!player || !team) return false;
  if (player.teamId === teamId) return true;
  player.teamId = teamId;
  return true;
}

/**
 * Returns the next squad ID in order for single-click squad cycling.
 */
export function getNextTeamId(
  room: Pick<RoomState, "teams">,
  currentTeamId?: string,
): string | undefined {
  const teams = getOrderedTeams(room);
  if (teams.length === 0) return undefined;
  const currentIdx = currentTeamId ? teams.findIndex((team) => team.id === currentTeamId) : -1;
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % teams.length : 0;
  return teams[nextIdx]?.id;
}

/**
 * Renames a squad after trimming whitespace and clamping length.
 */
export function renameTeam(room: RoomState, teamId: string, rawName: string): boolean {
  if (!room.teams) return false;
  const team = getOwnRecordValue(room.teams, teamId);
  if (!team) return false;
  const cleaned = rawName.trim().replace(/\s+/g, " ").slice(0, MAX_TEAM_NAME_LENGTH);
  if (cleaned.length < 1) return false;
  team.name = cleaned;
  return true;
}

/**
 * Evenly distributes active players (`connected || isBot`) across squads first,
 * followed by disconnected players, so squad sizes differ by at most 1 and
 * `canStartTeamGame(room).canStart` becomes true whenever >= 2 active players exist.
 */
export function autoBalanceTeams(room: RoomState, locale: UiLocale = DEFAULT_UI_LOCALE): void {
  ensureRoomTeams(room, locale);
  const teams = getOrderedTeams(room);
  if (teams.length === 0) return;

  const players = Object.values(room.players);
  const activePlayers = players.filter((p) => p.connected || p.isBot);
  const disconnectedPlayers = players.filter((p) => !p.connected && !p.isBot);
  const orderedPlayers = [...activePlayers, ...disconnectedPlayers];
  for (let i = 0; i < orderedPlayers.length; i += 1) {
    const player = orderedPlayers[i];
    const targetTeam = teams[i % teams.length];
    if (player && targetTeam) {
      player.teamId = targetTeam.id;
    }
  }
}

/**
 * Validates Team Mode start-game eligibility:
 * requires at least 2 active players across at least 2 non-empty squads.
 */
export function canStartTeamGame(room: Pick<RoomState, "players" | "settings" | "teams">): {
  canStart: boolean;
  activePlayers: number;
  nonEmptySquads: number;
} {
  const activePlayersList = Object.values(room.players).filter((p) => p.connected || p.isBot);
  const activePlayers = activePlayersList.length;

  if (!room.settings.teamMode) {
    return {
      canStart: activePlayers >= 2,
      activePlayers,
      nonEmptySquads: 0,
    };
  }

  const validTeamIds = new Set(Object.keys(room.teams ?? {}));
  const populatedSquads = new Set<string>();
  for (const player of activePlayersList) {
    if (player.teamId && validTeamIds.has(player.teamId)) {
      populatedSquads.add(player.teamId);
    }
  }

  const nonEmptySquads = populatedSquads.size;
  return {
    canStart: activePlayers >= 2 && nonEmptySquads >= 2,
    activePlayers,
    nonEmptySquads,
  };
}
