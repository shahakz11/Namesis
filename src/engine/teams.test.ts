import { describe, expect, it, vi } from "vitest";
import { createNameDatabase } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import {
  computeTeamPodium,
  computeTeamRoundStandings,
  rankTeamLeaderboard,
  scoreRound,
} from "@/engine/scoring";
import {
  assignPlayerToTeam,
  autoBalanceTeams,
  canStartTeamGame,
  createDefaultTeams,
  ensureRoomTeams,
  getNextTeamId,
  getOrderedTeams,
  pickSmallestTeamId,
  relocalizeDefaultTeams,
  renameTeam,
} from "@/engine/teams";
import { createHostMessageRouter } from "@/network/hostMessageRouter";
import { isValidRoomState, type Player, type RoomState, type RoundResult } from "@/types";

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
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

function makeTeamRoom(playerCount = 4, teamCount: 2 | 3 | 4 = 2): RoomState {
  const room = createRoomState("TEAM", {
    teamMode: true,
    teamCount,
  });
  ensureRoomTeams(room, "en");
  for (let i = 1; i <= playerCount; i += 1) {
    const id = `p${i}`;
    room.players[id] = makePlayer({
      id,
      nickname: `Player ${i}`,
      teamId: pickSmallestTeamId(room),
    });
  }
  return room;
}

describe("Team engine helpers", () => {
  it("creates localized default teams with unique colors for 2, 3, and 4 squads", () => {
    const en3 = createDefaultTeams(3, "en");
    expect(Object.keys(en3)).toEqual(["team_1", "team_2", "team_3"]);
    expect(en3["team_1"]?.name).toBe("Team Crimson");
    expect(en3["team_2"]?.name).toBe("Team Cobalt");
    expect(en3["team_3"]?.name).toBe("Team Emerald");
    expect(new Set(Object.values(en3).map((t) => t.color)).size).toBe(3);

    const he4 = createDefaultTeams(4, "he");
    expect(Object.keys(he4)).toEqual(["team_1", "team_2", "team_3", "team_4"]);
    expect(he4["team_4"]?.color).toBe("amber");
    expect(he4["team_1"]?.name).not.toBe(en3["team_1"]?.name);
  });

  it("auto-assigns new players to the smallest squad and preserves custom names on resize", () => {
    const room = makeTeamRoom(5, 3);
    const counts = new Map<string, number>();
    for (const p of Object.values(room.players)) {
      expect(p.teamId).toBeDefined();
      counts.set(p.teamId!, (counts.get(p.teamId!) ?? 0) + 1);
    }
    expect(Math.max(...counts.values()) - Math.min(...counts.values())).toBeLessThanOrEqual(1);

    expect(renameTeam(room, "team_1", "Alpha Wolves")).toBe(true);
    room.settings.teamCount = 2;
    ensureRoomTeams(room, "en");

    expect(Object.keys(room.teams ?? {})).toEqual(["team_1", "team_2"]);
    expect(room.teams?.["team_1"]?.name).toBe("Alpha Wolves");
    for (const p of Object.values(room.players)) {
      expect(["team_1", "team_2"]).toContain(p.teamId);
    }
  });

  it("supports player reassignment, cycling via getNextTeamId, and rename validation", () => {
    const room = makeTeamRoom(4, 3);
    expect(assignPlayerToTeam(room, "p1", "team_2")).toBe(true);
    expect(room.players["p1"]?.teamId).toBe("team_2");
    expect(getNextTeamId(room, "team_2")).toBe("team_3");
    expect(getNextTeamId(room, "team_3")).toBe("team_1");

    expect(assignPlayerToTeam(room, "p1", "team_99")).toBe(false);
    expect(assignPlayerToTeam(room, "missing", "team_1")).toBe(false);
    expect(renameTeam(room, "team_1", "   ")).toBe(false);
    expect(renameTeam(room, "missing", "Valid")).toBe(false);
  });

  it("auto-balances uneven squads within +/- 1 player per squad", () => {
    const room = makeTeamRoom(6, 3);
    for (const p of Object.values(room.players)) {
      p.teamId = "team_1";
    }
    expect(canStartTeamGame(room).canStart).toBe(false);

    autoBalanceTeams(room);
    const ordered = getOrderedTeams(room);
    const sizes = ordered.map(
      (team) => Object.values(room.players).filter((p) => p.teamId === team.id).length,
    );
    expect(sizes).toEqual([2, 2, 2]);
    expect(canStartTeamGame(room).canStart).toBe(true);
  });

  it("distributes active (connected || isBot) players across squads before disconnected players", () => {
    const room = makeTeamRoom(4, 3);
    room.players["p1"]!.connected = false;
    room.players["p1"]!.teamId = "team_1";
    room.players["p2"]!.connected = false;
    room.players["p2"]!.teamId = "team_2";
    room.players["p3"]!.connected = true;
    room.players["p3"]!.teamId = "team_1";
    room.players["p4"]!.connected = false;
    room.players["p4"]!.isBot = true;
    room.players["p4"]!.teamId = "team_1";

    expect(canStartTeamGame(room)).toEqual({
      canStart: false,
      activePlayers: 2,
      nonEmptySquads: 1,
    });

    autoBalanceTeams(room, "en");
    expect(room.players["p3"]!.teamId).not.toBe(room.players["p4"]!.teamId);
    expect(canStartTeamGame(room)).toEqual({
      canStart: true,
      activePlayers: 2,
      nonEmptySquads: 2,
    });
  });

  it("requires at least 2 active players across 2 non-empty squads in Team Mode, while allowing FFA", () => {
    const ffa = createRoomState("FFA1", { teamMode: false });
    ffa.players["p1"] = makePlayer({ id: "p1", nickname: "A" });
    ffa.players["p2"] = makePlayer({ id: "p2", nickname: "B" });
    expect(canStartTeamGame(ffa).canStart).toBe(true);

    const teamRoom = makeTeamRoom(2, 2);
    teamRoom.players["p1"]!.teamId = "team_1";
    teamRoom.players["p2"]!.teamId = "team_1";
    expect(canStartTeamGame(teamRoom).canStart).toBe(false);

    teamRoom.players["p2"]!.teamId = "team_2";
    expect(canStartTeamGame(teamRoom).canStart).toBe(true);
  });

  it("relocalizes untouched default squad names across locales while preserving custom names", () => {
    expect(relocalizeDefaultTeams(undefined, "en")).toBe(false);

    const teams = createDefaultTeams(4, "he");
    expect(teams["team_1"]?.name).toBe("קבוצת ארגמן");
    expect(teams["team_2"]?.name).toBe("קבוצת כחול");

    // Host customizes team_2 and even renames team_3 to another color's default name
    teams["team_2"]!.name = "Alpha Wolves";
    teams["team_3"]!.name = "Team Crimson";

    // Switching to same locale is a no-op
    expect(relocalizeDefaultTeams(teams, "he")).toBe(false);

    // Switching Hebrew -> English updates only untouched defaults matching each team's color
    expect(relocalizeDefaultTeams(teams, "en")).toBe(true);
    expect(teams["team_1"]?.name).toBe("Team Crimson");
    expect(teams["team_2"]?.name).toBe("Alpha Wolves");
    expect(teams["team_3"]?.name).toBe("Team Crimson");
    expect(teams["team_4"]?.name).toBe("Team Amber");

    // Re-running in English is a no-op
    expect(relocalizeDefaultTeams(teams, "en")).toBe(false);

    // Switching English -> Hebrew relocalizes untouched defaults back to Hebrew
    expect(relocalizeDefaultTeams(teams, "he")).toBe(true);
    expect(teams["team_1"]?.name).toBe("קבוצת ארגמן");
    expect(teams["team_2"]?.name).toBe("Alpha Wolves");
    expect(teams["team_3"]?.name).toBe("Team Crimson");
    expect(teams["team_4"]?.name).toBe("קבוצת ענבר");
  });
});

describe("Team scoring & standings", () => {
  it("computes fair per-round and cumulative averages across uneven squads", () => {
    const room = makeTeamRoom(5, 2);
    // Team 1 has 2 players (p1, p2); Team 2 has 3 players (p3, p4, p5)
    room.players["p1"]!.teamId = "team_1";
    room.players["p2"]!.teamId = "team_1";
    room.players["p3"]!.teamId = "team_2";
    room.players["p4"]!.teamId = "team_2";
    room.players["p5"]!.teamId = "team_2";

    const round1: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "Player 1",
        submittedName: "A",
        canonicalName: "A",
        count: 50,
        rarityPct: 95,
        rarityTier: "rare",
        source: "local_db",
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
      },
      {
        playerId: "p2",
        nickname: "Player 2",
        submittedName: "B",
        canonicalName: "B",
        count: 500,
        rarityPct: 70,
        rarityTier: "familiar",
        source: "local_db",
        status: "valid",
        rank: 3,
        basePoints: 60,
        rarityBonus: 0,
        points: 60,
      },
      {
        playerId: "p3",
        nickname: "Player 3",
        submittedName: "C",
        canonicalName: "C",
        count: 200,
        rarityPct: 85,
        rarityTier: "rare",
        source: "local_db",
        status: "valid",
        rank: 2,
        basePoints: 80,
        rarityBonus: 10,
        points: 90,
      },
      {
        playerId: "p4",
        nickname: "Player 4",
        submittedName: "D",
        canonicalName: "D",
        count: 800,
        rarityPct: 60,
        rarityTier: "familiar",
        source: "local_db",
        status: "valid",
        rank: 4,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
      },
      {
        playerId: "p5",
        nickname: "Player 5",
        submittedName: "E",
        canonicalName: "E",
        count: 900,
        rarityPct: 55,
        rarityTier: "mainstream",
        source: "local_db",
        status: "valid",
        rank: 5,
        basePoints: 40,
        rarityBonus: 0,
        points: 40,
      },
    ];

    // Team 1: (120 + 60) / 2 = 90.0; Team 2: (90 + 50 + 40) / 3 = 60.0 (even though both have 180 total!)
    const standings = computeTeamRoundStandings(room.teams!, room.players, round1);
    expect(standings[0]?.team.id).toBe("team_1");
    expect(standings[0]?.averagePoints).toBe(90);
    expect(standings[0]?.rank).toBe(1);
    expect(standings[1]?.team.id).toBe("team_2");
    expect(standings[1]?.averagePoints).toBe(60);
    expect(standings[1]?.rank).toBe(2);

    room.roundResults[1] = round1;
    const leaderboard = rankTeamLeaderboard(room.teams!, room.players, {
      roundResults: room.roundResults,
      currentRound: 1,
    });
    expect(leaderboard[0]?.team.id).toBe("team_1");
    expect(leaderboard[0]?.averageScore).toBe(90);
    expect(leaderboard[0]?.roundAveragePoints).toBe(90);
    expect(leaderboard[1]?.team.id).toBe("team_2");
    expect(leaderboard[1]?.averageScore).toBe(60);

    const podium = computeTeamPodium(room.teams!, room.players, {
      roundResults: room.roundResults,
    });
    expect(podium.map((p) => p.team.id)).toEqual(["team_1", "team_2"]);
  });

  it("breaks ties by best team rarity count, then first-place finishes, and shares competition ranks", () => {
    const room = makeTeamRoom(3, 3);
    room.players["p1"]!.teamId = "team_1";
    room.players["p1"]!.score = 100;
    room.players["p1"]!.bestRarityCount = 120;
    room.players["p1"]!.firstPlaceCount = 1;

    room.players["p2"]!.teamId = "team_2";
    room.players["p2"]!.score = 100;
    room.players["p2"]!.bestRarityCount = 35; // rarer gem wins tie
    room.players["p2"]!.firstPlaceCount = 0;

    room.players["p3"]!.teamId = "team_3";
    room.players["p3"]!.score = 100;
    room.players["p3"]!.bestRarityCount = 120;
    room.players["p3"]!.firstPlaceCount = 1; // exact tie with team_1

    const standings = rankTeamLeaderboard(room.teams!, room.players);
    expect(standings[0]?.team.id).toBe("team_2");
    expect(standings[0]?.rank).toBe(1);
    expect(standings[1]?.rank).toBe(2);
    expect(standings[2]?.rank).toBe(2);
  });

  it("keeps duplicate detection global even when teammates submit the same name", async () => {
    const db = createNameDatabase({
      אלישבע: 42,
      אברהם: 5000,
    });
    const p1 = makePlayer({ id: "p1", nickname: "A", teamId: "team_1" });
    const p2 = makePlayer({ id: "p2", nickname: "B", teamId: "team_1" });
    const p3 = makePlayer({ id: "p3", nickname: "C", teamId: "team_2" });

    const results = await scoreRound(
      [p1, p2, p3],
      {
        p1: { playerId: "p1", rawName: "אלישבע", normalizedName: "אלישבע", submittedAt: 1 },
        p2: { playerId: "p2", rawName: "אלישבע", normalizedName: "אלישבע", submittedAt: 2 },
        p3: { playerId: "p3", rawName: "אברהם", normalizedName: "אברהם", submittedAt: 3 },
      },
      "none",
      db,
    );
    const byId = new Map(results.map((r) => [r.playerId, r]));
    expect(byId.get("p1")?.status).toBe("duplicate");
    expect(byId.get("p1")?.points).toBe(0);
    expect(byId.get("p2")?.status).toBe("duplicate");
    expect(byId.get("p2")?.points).toBe(0);
    expect(byId.get("p3")?.status).toBe("valid");
    expect(byId.get("p3")?.rank).toBe(1);
    expect(byId.get("p1")?.teamId).toBe("team_1");
    expect(byId.get("p3")?.teamId).toBe("team_2");
  });

  it("preserves historical round team attribution when players are rebalanced mid-match", async () => {
    const db = createNameDatabase({
      אלישבע: 12,
      איתמר: 420,
      אביגיל: 1200,
    });
    const room = makeTeamRoom(3, 2);
    room.players["p1"]!.teamId = "team_1";
    room.players["p2"]!.teamId = "team_1";
    room.players["p3"]!.teamId = "team_2";
    room.players["p3"]!.connected = false;

    const round1 = await scoreRound(
      Object.values(room.players),
      {
        p1: { playerId: "p1", rawName: "אלישבע", normalizedName: "אלישבע", submittedAt: 1 },
        p2: { playerId: "p2", rawName: "איתמר", normalizedName: "איתמר", submittedAt: 2 },
        p3: { playerId: "p3", rawName: "אביגיל", normalizedName: "אביגיל", submittedAt: 3 },
      },
      "none",
      db,
    );
    room.roundResults[1] = round1;

    const beforeStandings = computeTeamRoundStandings(room.teams!, room.players, round1);
    const beforeLeaderboard = rankTeamLeaderboard(room.teams!, room.players, {
      roundResults: room.roundResults,
      currentRound: 1,
    });

    // Mid-match rebalance moves p2 from team_1 to team_2
    autoBalanceTeams(room, "en");
    expect(room.players["p1"]!.teamId).toBe("team_1");
    expect(room.players["p2"]!.teamId).toBe("team_2");

    const afterStandings = computeTeamRoundStandings(room.teams!, room.players, round1);
    const afterLeaderboard = rankTeamLeaderboard(room.teams!, room.players, {
      roundResults: room.roundResults,
      currentRound: 1,
    });

    expect(afterStandings.map((s) => [s.team.id, s.averagePoints, s.firstPlaceCount])).toEqual(
      beforeStandings.map((s) => [s.team.id, s.averagePoints, s.firstPlaceCount]),
    );
    expect(
      afterLeaderboard.map((e) => [
        e.team.id,
        e.averageScore,
        e.bestRarityCount,
        e.firstPlaceCount,
      ]),
    ).toEqual(
      beforeLeaderboard.map((e) => [
        e.team.id,
        e.averageScore,
        e.bestRarityCount,
        e.firstPlaceCount,
      ]),
    );
  });
});

describe("isValidRoomState & hostMessageRouter Team Mode validation", () => {
  it("accepts legacy FFA rooms and valid Team Mode rooms, and rejects malformed team fields", () => {
    const legacyFfa = createRoomState("FFA2");
    expect(isValidRoomState(legacyFfa)).toBe(true);

    const validTeamRoom = makeTeamRoom(4, 3);
    expect(isValidRoomState(validTeamRoom)).toBe(true);

    const badTeamCount = structuredClone(validTeamRoom);
    (badTeamCount.settings as unknown as { teamCount: number }).teamCount = 5;
    expect(isValidRoomState(badTeamCount)).toBe(false);

    const badTeamColor = structuredClone(validTeamRoom);
    (badTeamColor.teams!["team_1"] as unknown as { color: string }).color = "purple";
    expect(isValidRoomState(badTeamColor)).toBe(false);

    const badPlayerTeamId = structuredClone(validTeamRoom);
    (badPlayerTeamId.players["p1"] as unknown as { teamId: number }).teamId = 123;
    expect(isValidRoomState(badPlayerTeamId)).toBe(false);
  });

  it("routes ASSIGN_TEAM, RENAME_TEAM, and AUTO_BALANCE_TEAMS with phase and teamMode guards", () => {
    const room = makeTeamRoom(3, 2);
    const sendReply = vi.fn();
    const onClientAssignTeam = vi.fn();
    const onClientRenameTeam = vi.fn();
    const onClientAutoBalanceTeams = vi.fn();

    const router = createHostMessageRouter({
      callbacks: {
        onClientJoin: vi.fn(() => ({ accepted: true as const })),
        onClientSubmit: vi.fn(),
        onClientLeave: vi.fn(),
        onClientAssignTeam,
        onClientRenameTeam,
        onClientAutoBalanceTeams,
      },
      getLatestRoom: () => room,
      getActiveBoundPlayerIds: () => ["p1"],
    });

    const transportCtx = {
      sendReply,
      getBoundPlayerId: () => "p1",
      isHijackingPlayer: () => false,
      bindPlayer: vi.fn(),
      unbindLeavingPlayer: vi.fn(),
    };

    router.handleMessage(
      { type: "ASSIGN_TEAM", playerId: "p1", targetPlayerId: "p1", teamId: "team_2" },
      transportCtx,
    );
    expect(onClientAssignTeam).toHaveBeenCalledWith("p1", "p1", "team_2");

    router.handleMessage(
      { type: "RENAME_TEAM", playerId: "p1", teamId: "team_1", name: "Lions" },
      transportCtx,
    );
    expect(onClientRenameTeam).toHaveBeenCalledWith("p1", "team_1", "Lions");

    router.handleMessage({ type: "AUTO_BALANCE_TEAMS", playerId: "p1" }, transportCtx);
    expect(onClientAutoBalanceTeams).toHaveBeenCalledWith("p1");

    // Rejects when not in lobby
    room.phase = "input";
    router.handleMessage({ type: "AUTO_BALANCE_TEAMS", playerId: "p1" }, transportCtx);
    expect(sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ERROR", code: "TEAM_LOBBY_ONLY" }),
    );

    // Rejects when teamMode is inactive
    room.phase = "lobby";
    room.settings.teamMode = false;
    router.handleMessage(
      { type: "ASSIGN_TEAM", playerId: "p1", targetPlayerId: "p1", teamId: "team_2" },
      transportCtx,
    );
    expect(sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ type: "ERROR", code: "TEAM_MODE_INACTIVE" }),
    );
  });
});
