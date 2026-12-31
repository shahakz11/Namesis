import { describe, expect, it } from "vitest";
import { createRoomState } from "./room";
import { extractDailyRoundDetails, extractDailyRoundOutcomes } from "./scoring";

describe("extractDailyRoundDetails", () => {
  it("extracts only the local player's 5 round entries with constraints, names, counts, status, points, and outcomes", () => {
    const room = createRoomState("DAILY", {
      country: "US",
      roundsCount: 5,
    });
    room.roundConstraints = {
      1: "none",
      2: "starts_j",
      3: "long_7",
      4: "ends_vowel",
      5: "unisex",
    };
    room.roundResults = {
      1: [
        {
          playerId: "local-p1",
          nickname: "Alex",
          submittedName: "zephaniah",
          canonicalName: "Zephaniah",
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
          playerId: "bot-1",
          nickname: "Bot",
          submittedName: "Liam",
          canonicalName: "Liam",
          count: 90000,
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 0,
          points: 70,
          rarityTier: "mainstream",
          rarityPct: 12,
          source: "local_db",
        },
      ],
      2: [
        {
          playerId: "local-p1",
          nickname: "Alex",
          submittedName: "Jovanni",
          canonicalName: "Jovanni",
          count: 180,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "very_rare",
          rarityPct: 82,
          source: "local_db",
        },
      ],
      3: [
        {
          playerId: "local-p1",
          nickname: "Alex",
          submittedName: "Aurelius",
          canonicalName: "Aurelius",
          count: 1240,
          status: "duplicate",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "local_db",
        },
      ],
      4: [
        {
          playerId: "local-p1",
          nickname: "Alex",
          submittedName: "Bob",
          canonicalName: "",
          count: 0,
          status: "invalid_constraint",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
      ],
      // Round 5 missing/skipped
    };

    const details = extractDailyRoundDetails(room, "local-p1", 5);
    const outcomes = extractDailyRoundOutcomes(room, "local-p1", 5);

    expect(details).toHaveLength(5);
    expect(details.map((d) => d.outcome)).toEqual(outcomes);
    expect(details).toEqual([
      {
        constraintId: "none",
        submittedName: "zephaniah",
        canonicalName: "Zephaniah",
        count: 42,
        status: "valid",
        points: 120,
        outcome: outcomes[0],
      },
      {
        constraintId: "starts_j",
        submittedName: "Jovanni",
        canonicalName: "Jovanni",
        count: 180,
        status: "valid",
        points: 100,
        outcome: outcomes[1],
      },
      {
        constraintId: "long_7",
        submittedName: "Aurelius",
        canonicalName: "Aurelius",
        count: 1240,
        status: "duplicate",
        points: 0,
        outcome: "miss",
      },
      {
        constraintId: "ends_vowel",
        submittedName: "Bob",
        canonicalName: "",
        count: 0,
        status: "invalid_constraint",
        points: 0,
        outcome: "miss",
      },
      {
        constraintId: "unisex",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        points: 0,
        outcome: "miss",
      },
    ]);
    // Confirm bot submission ("Liam") is never included
    expect(JSON.stringify(details)).not.toContain("Liam");
  });

  it("extracts IL Hebrew dataset details and falls back to 'none' when roundConstraints is absent", () => {
    const room = createRoomState("IL123", {
      country: "IL",
      roundsCount: 5,
    });
    room.roundResults = {
      1: [
        {
          playerId: "p-il",
          nickname: "שחקן",
          submittedName: "בת שבע",
          canonicalName: "בת-שבע",
          count: 12,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityTier: "legendary",
          rarityPct: 96,
          source: "local_db",
        },
      ],
    };

    const details = extractDailyRoundDetails(room, "p-il", 5);
    expect(details).toHaveLength(5);
    expect(details[0]).toEqual({
      constraintId: "none",
      submittedName: "בת שבע",
      canonicalName: "בת-שבע",
      count: 12,
      status: "valid",
      points: 120,
      outcome: "legendary",
    });
    expect(details[1]?.status).toBe("no_submission");
  });
});
