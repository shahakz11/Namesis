import { describe, expect, it, vi } from "vitest";
import type { RoundResult } from "@/types";
import { createNameDatabase } from "./database";
import { evaluateShadowGuess } from "./shadowGuess";

function makeResult(overrides: Partial<RoundResult> & { playerId: string }): RoundResult {
  return {
    nickname: overrides.playerId,
    submittedName: "דניאל",
    canonicalName: "דניאל",
    count: 5000,
    status: "valid",
    rank: 1,
    basePoints: 100,
    rarityBonus: 0,
    points: 100,
    rarityTier: "familiar",
    rarityPct: 50,
    source: "local_db",
    ...overrides,
  };
}

describe("evaluateShadowGuess", () => {
  const ilDb = createNameDatabase(
    {
      אבישג: 12,
      אברהם: 18000,
      דניאל: 45000,
      נועה: 25000,
      תמר: 12000,
      אמיר: 12000,
      אוריאל: 420,
    },
    { country: "IL", skipNetwork: true },
  );

  it("computes hypothetical competition rank (1, 1, 3, 4) and ultra-rare bonus without mutating roundResults", async () => {
    const roundResults: RoundResult[] = [
      makeResult({
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אוריאל",
        canonicalName: "אוריאל",
        count: 420,
        rank: 1,
        basePoints: 100,
        points: 100,
      }),
      makeResult({
        playerId: "p2",
        nickname: "דן",
        submittedName: "תמר",
        canonicalName: "תמר",
        count: 12000,
        rank: 2,
        basePoints: 70,
        points: 70,
      }),
      makeResult({
        playerId: "p3",
        nickname: "מיכל",
        submittedName: "נועה",
        canonicalName: "נועה",
        count: 25000,
        rank: 3,
        basePoints: 50,
        points: 50,
      }),
    ];
    const snapshot = structuredClone(roundResults);

    // 1st place + ultra-rare bonus (< 15 in IL -> +20)
    const first = await evaluateShadowGuess("אבישג", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(first.status).toBe("valid");
    expect(first.hypotheticalRank).toBe(1);
    expect(first.basePoints).toBe(100);
    expect(first.rarityBonus).toBe(20);
    expect(first.points).toBe(120);
    expect(first.count).toBe(12);
    expect(first.rarityTier).toBe("legendary");

    // Tied for 2nd place (exact count tie with תמר = 12000 -> competition rank 2)
    const tiedSecond = await evaluateShadowGuess("אמיר", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(tiedSecond.status).toBe("valid");
    expect(tiedSecond.hypotheticalRank).toBe(2);
    expect(tiedSecond.basePoints).toBe(70);
    expect(tiedSecond.points).toBe(70);

    // 3rd place (18000 is between 12000 and 25000 -> 2 strictly rarer active entries -> rank 3)
    const third = await evaluateShadowGuess("אברהם", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(third.status).toBe("valid");
    expect(third.hypotheticalRank).toBe(3);
    expect(third.basePoints).toBe(50);
    expect(third.points).toBe(50);

    // 4th place (45000 -> 3 strictly rarer active entries -> rank 4 -> 25 pts)
    const fourth = await evaluateShadowGuess("דניאל", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(fourth.status).toBe("valid");
    expect(fourth.hypotheticalRank).toBe(4);
    expect(fourth.basePoints).toBe(25);
    expect(fourth.points).toBe(25);

    // Official roundResults must never be mutated
    expect(roundResults).toEqual(snapshot);
  });

  it("detects duplicate collisions against both valid and already-duplicated active results (including final-letter unification)", async () => {
    const roundResults: RoundResult[] = [
      makeResult({
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אברהם",
        canonicalName: "אברהם",
        count: 18000,
        status: "valid",
        rank: 1,
      }),
      makeResult({
        playerId: "p2",
        nickname: "דן",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 45000,
        status: "duplicate",
        rank: null,
        points: 0,
      }),
      makeResult({
        playerId: "p3",
        nickname: "נועם",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 45000,
        status: "duplicate",
        rank: null,
        points: 0,
      }),
    ];

    // Non-final mem collides with canonical אברהם
    const dupSingle = await evaluateShadowGuess("אברהמ", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(dupSingle.status).toBe("duplicate");
    expect(dupSingle.duplicateWithNicknames).toEqual(["יעל"]);
    expect(dupSingle.hypotheticalRank).toBeNull();
    expect(dupSingle.points).toBe(0);
    expect(dupSingle.count).toBe(18000);
    expect(dupSingle.rarityTier).not.toBeNull();

    // Collides with already-duplicated active players
    const dupMulti = await evaluateShadowGuess("דניאל", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
    });
    expect(dupMulti.status).toBe("duplicate");
    expect(dupMulti.duplicateWithNicknames).toEqual(["דן", "נועם"]);
    expect(dupMulti.points).toBe(0);
  });

  it("checks constraint before remote lookup and returns invalid_constraint or not_found cleanly", async () => {
    const lookupWithFallbackSpy = vi.spyOn(ilDb, "lookupWithFallback");

    const invalidRule = await evaluateShadowGuess("דניאל", "starts_alef", [], ilDb, "IL");
    expect(invalidRule.status).toBe("invalid_constraint");
    expect(invalidRule.hypotheticalRank).toBeNull();
    expect(invalidRule.points).toBe(0);
    expect(lookupWithFallbackSpy).not.toHaveBeenCalled();

    const notFound = await evaluateShadowGuess("אבגדהוז", "starts_alef", [], ilDb, "IL", {
      skipNetwork: true,
    });
    expect(notFound.status).toBe("not_found");
    expect(notFound.count).toBe(0);
    expect(notFound.points).toBe(0);
    expect(lookupWithFallbackSpy).not.toHaveBeenCalled();

    lookupWithFallbackSpy.mockRestore();
  });

  it("ranks #1 when no active players had a valid submission", async () => {
    const usDb = createNameDatabase({ Miriam: 950, Zephyr: 18 }, { country: "US" });
    const noValidResults: RoundResult[] = [
      makeResult({
        playerId: "p1",
        nickname: "Alex",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        rank: null,
        basePoints: 0,
        points: 0,
        rarityTier: null,
      }),
    ];

    const res = await evaluateShadowGuess("Miriam", "starts_m", noValidResults, usDb, "US");
    expect(res.status).toBe("valid");
    expect(res.hypotheticalRank).toBe(1);
    expect(res.multiplier).toBe(1);
    expect(res.points).toBe(100);
    expect(res.count).toBe(950);
  });

  it("applies 2x final round multiplier to valid shadow guesses with and without rarityBonus", async () => {
    const roundResults: RoundResult[] = [
      makeResult({
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אוריאל",
        canonicalName: "אוריאל",
        count: 420,
        rank: 1,
        basePoints: 100,
        multiplier: 2,
        points: 200,
      }),
      makeResult({
        playerId: "p2",
        nickname: "דן",
        submittedName: "תמר",
        canonicalName: "תמר",
        count: 12000,
        rank: 2,
        basePoints: 70,
        multiplier: 2,
        points: 140,
      }),
    ];

    // 1st place + ultra-rare bonus (< 15 in IL -> +20) doubled: (100 + 20) * 2 = 240
    const withBonus = await evaluateShadowGuess("אבישג", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(withBonus.status).toBe("valid");
    expect(withBonus.hypotheticalRank).toBe(1);
    expect(withBonus.basePoints).toBe(100);
    expect(withBonus.rarityBonus).toBe(20);
    expect(withBonus.multiplier).toBe(2);
    expect(withBonus.points).toBe(240);

    // 2nd place without rarity bonus doubled: 70 * 2 = 140
    const withoutBonus = await evaluateShadowGuess("אמיר", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(withoutBonus.status).toBe("valid");
    expect(withoutBonus.hypotheticalRank).toBe(2);
    expect(withoutBonus.basePoints).toBe(70);
    expect(withoutBonus.rarityBonus).toBe(0);
    expect(withoutBonus.multiplier).toBe(2);
    expect(withoutBonus.points).toBe(140);

    // Explicit 1x multiplier stays unmultiplied
    const standard = await evaluateShadowGuess("אבישג", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 1,
    });
    expect(standard.multiplier).toBe(1);
    expect(standard.points).toBe(120);
  });

  it("keeps duplicate, invalid_constraint, and not_found shadow outcomes at 0 points under 2x multiplier", async () => {
    const roundResults: RoundResult[] = [
      makeResult({
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אברהם",
        canonicalName: "אברהם",
        count: 18000,
        status: "valid",
        rank: 1,
        multiplier: 2,
        points: 200,
      }),
    ];

    const duplicate = await evaluateShadowGuess("אברהם", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.multiplier).toBe(2);
    expect(duplicate.basePoints).toBe(0);
    expect(duplicate.rarityBonus).toBe(0);
    expect(duplicate.points).toBe(0);

    const invalid = await evaluateShadowGuess("דניאל", "starts_alef", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(invalid.status).toBe("invalid_constraint");
    expect(invalid.multiplier).toBe(2);
    expect(invalid.basePoints).toBe(0);
    expect(invalid.rarityBonus).toBe(0);
    expect(invalid.points).toBe(0);

    const notFound = await evaluateShadowGuess("אבגדהוז", "starts_alef", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(notFound.status).toBe("not_found");
    expect(notFound.multiplier).toBe(2);
    expect(notFound.basePoints).toBe(0);
    expect(notFound.rarityBonus).toBe(0);
    expect(notFound.points).toBe(0);

    const empty = await evaluateShadowGuess("   ", "none", roundResults, ilDb, "IL", {
      skipNetwork: true,
      multiplier: 2,
    });
    expect(empty.status).toBe("not_found");
    expect(empty.multiplier).toBe(2);
    expect(empty.points).toBe(0);
  });
});
