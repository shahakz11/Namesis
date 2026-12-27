import { describe, expect, it } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import {
  getConstraintById,
  matchesConstraint,
  ROUND_CONSTRAINTS,
  selectNextConstraint,
  validateLiveInput,
} from "./constraints";
import { lettersOnly, unifyFinalLetters } from "./normalize";
import { createRoomState } from "./room";

describe("constraints", () => {
  it("defines exactly 18 constraints: none + 10 classic + 7 spicy", () => {
    expect(ROUND_CONSTRAINTS).toHaveLength(18);
    expect(ROUND_CONSTRAINTS[0]?.id).toBe("none");

    const classicActive = ROUND_CONSTRAINTS.filter((c) => c.tier === "classic" && c.id !== "none");
    const spicyActive = ROUND_CONSTRAINTS.filter((c) => c.tier === "spicy");

    expect(classicActive).toHaveLength(10);
    expect(spicyActive).toHaveLength(7);

    // All IDs unique
    const ids = new Set(ROUND_CONSTRAINTS.map((c) => c.id));
    expect(ids.size).toBe(18);
  });

  it("verifies EVERY SINGLE constraint matches >= 90 names in NAMES_DB", () => {
    const dbKeys = Object.keys(NAMES_DB);
    for (const constraint of ROUND_CONSTRAINTS) {
      const matchCount = dbKeys.filter((name) => constraint.matcher(name)).length;
      expect(
        matchCount,
        `Constraint "${constraint.id}" matched only ${matchCount} names (expected >= 90)`,
      ).toBeGreaterThanOrEqual(90);
    }
  });

  it("matches individual constraint predicates accurately", () => {
    expect(matchesConstraint("אברהם", "starts_alef")).toBe(true);
    expect(matchesConstraint("דוד", "starts_alef")).toBe(false);

    expect(matchesConstraint("יעל", "starts_yod")).toBe(true);
    expect(matchesConstraint("שירה", "starts_shin")).toBe(true);
    expect(matchesConstraint("משה", "starts_mem")).toBe(true);
    expect(matchesConstraint("עומר", "starts_ayin")).toBe(true);

    expect(matchesConstraint("ים", "short_3")).toBe(true);
    expect(matchesConstraint("דוד", "short_3")).toBe(true);
    expect(matchesConstraint("נועם", "short_3")).toBe(false);

    expect(matchesConstraint("בת-שבע", "long_5")).toBe(true); // 5 letters excluding hyphen
    expect(matchesConstraint("אור-אל", "long_5")).toBe(true); // 5 letters excluding hyphen
    expect(matchesConstraint("אור-י", "long_5")).toBe(false); // 4 letters

    expect(matchesConstraint("נועה", "ends_he")).toBe(true);
    expect(matchesConstraint("דוד", "ends_he")).toBe(false);

    expect(matchesConstraint("אורי", "ends_vowel")).toBe(true);
    expect(matchesConstraint("עידו", "ends_vowel")).toBe(true);
    expect(matchesConstraint("נועה", "ends_vowel")).toBe(true);
    expect(matchesConstraint("גיא", "ends_vowel")).toBe(true);
    expect(matchesConstraint("דוד", "ends_vowel")).toBe(false);

    // Unisex (including space-to-hyphen & final letter variants)
    expect(matchesConstraint("נועם", "unisex")).toBe(true);
    expect(matchesConstraint("נועמ", "unisex")).toBe(true);
    expect(matchesConstraint("לי אור", "unisex")).toBe(true);
    expect(matchesConstraint("דוד", "unisex")).toBe(false);

    // Spicy
    expect(matchesConstraint("אברהם", "ends_final_letter")).toBe(true);
    expect(matchesConstraint("אברהמ", "ends_final_letter")).toBe(false);

    expect(matchesConstraint("תומר", "no_repeated_letters")).toBe(true);
    expect(matchesConstraint("דוד", "no_repeated_letters")).toBe(false); // < 4 & repeated ד
    expect(matchesConstraint("מרים", "no_repeated_letters")).toBe(false); // מ and ם unify!

    expect(matchesConstraint("דוד", "has_repeated_letter")).toBe(true);
    expect(matchesConstraint("מרים", "has_repeated_letter")).toBe(true); // מ + ם
    expect(matchesConstraint("תומר", "has_repeated_letter")).toBe(false);

    expect(matchesConstraint("תמר", "no_yod_vav")).toBe(true);
    expect(matchesConstraint("דוד", "no_yod_vav")).toBe(false);
    expect(matchesConstraint("יעל", "no_yod_vav")).toBe(false);

    expect(matchesConstraint("חנה", "contains_het_or_tet")).toBe(true);
    expect(matchesConstraint("טל", "contains_het_or_tet")).toBe(true);
    expect(matchesConstraint("דוד", "contains_het_or_tet")).toBe(false);

    expect(matchesConstraint("דניאל", "contains_el_or_yah")).toBe(true);
    expect(matchesConstraint("הודיה", "contains_el_or_yah")).toBe(true);
    expect(matchesConstraint("דוד", "contains_el_or_yah")).toBe(false);

    expect(matchesConstraint("הילה", "starts_rare_letter")).toBe(true);
    expect(matchesConstraint("זוהר", "starts_rare_letter")).toBe(true);
    expect(matchesConstraint("קרן", "starts_rare_letter")).toBe(true);
    expect(matchesConstraint("דוד", "starts_rare_letter")).toBe(false);
  });

  it("falls back to none for unknown constraint IDs", () => {
    expect(getConstraintById("unknown_id").id).toBe("none");
  });

  it("matches reference lettersOnly/unifyFinalLetters/Set logic across all NAMES_DB keys and edge inputs", () => {
    const short3 = getConstraintById("short_3").matcher;
    const long5 = getConstraintById("long_5").matcher;
    const noRepeated = getConstraintById("no_repeated_letters").matcher;
    const hasRepeated = getConstraintById("has_repeated_letter").matcher;

    const refShort3 = (norm: string): boolean => {
      const len = lettersOnly(norm).length;
      return len >= 2 && len <= 3;
    };
    const refLong5 = (norm: string): boolean => lettersOnly(norm).length >= 5;
    const refNoRepeated = (norm: string): boolean => {
      const s = unifyFinalLetters(lettersOnly(norm));
      return s.length >= 4 && new Set(s).size === s.length;
    };
    const refHasRepeated = (norm: string): boolean => {
      const s = unifyFinalLetters(lettersOnly(norm));
      return s.length >= 2 && new Set(s).size < s.length;
    };

    const edgeInputs = [
      "",
      " ",
      " - \" '",
      "א",
      "אב",
      "אבג",
      "אבגד",
      "אבגדה",
      "א-ב-ג",
      'א"ב"ג"ד',
      "א'ב'ג'ד'ה",
      "א\tב\nג\u00a0ד\u2003ה",
      "א\u3000ב\ufeffג",
      "כך",
      "מם",
      "נן",
      "פף",
      "צץ",
      "מרים",
      "מרימ",
      "ריף",
      "ריפ",
      "תומר",
      "דוד",
      "a",
      "ab",
      "aa",
      "abc",
      "abcd",
      "abcde",
      "Mary-Ann",
      "Mary Ann",
      "O'Connor",
      "אבגA",
      "אאA",
      "אבגדה1",
      "123",
      "11234",
      "😀",
      "😀😀",
      "אבג😀",
      "😀😁😂😃",
    ];

    const allInputs = [...Object.keys(NAMES_DB), ...edgeInputs];
    expect(Object.keys(NAMES_DB)).toHaveLength(19734);

    for (const input of allInputs) {
      expect(short3(input), `short_3 mismatch for "${input}"`).toBe(refShort3(input));
      expect(long5(input), `long_5 mismatch for "${input}"`).toBe(refLong5(input));
      expect(noRepeated(input), `no_repeated_letters mismatch for "${input}"`).toBe(
        refNoRepeated(input),
      );
      expect(hasRepeated(input), `has_repeated_letter mismatch for "${input}"`).toBe(
        refHasRepeated(input),
      );
    }
  });

  describe("validateLiveInput (spoiler-free)", () => {
    it("returns neutral state for empty or 1-letter input", () => {
      const empty = validateLiveInput("", "starts_alef");
      expect(empty.canSubmit).toBe(false);
      expect(empty.level).toBe("neutral");

      const oneChar = validateLiveInput("א", "starts_alef");
      expect(oneChar.canSubmit).toBe(false);
      expect(oneChar.validSyntax).toBe(false);
    });

    it("rejects Latin letters, digits, and malicious payloads", () => {
      const latin = validateLiveInput("David", "none");
      expect(latin.canSubmit).toBe(false);
      expect(latin.level).toBe("error");

      const xss = validateLiveInput("<img src=x>", "none");
      expect(xss.canSubmit).toBe(false);
      expect(xss.level).toBe("error");
    });

    it("warns and blocks when deterministic constraint fails, allows when it passes", () => {
      const fail = validateLiveInput("דוד", "starts_alef");
      expect(fail.validSyntax).toBe(true);
      expect(fail.matchesConstraint).toBe(false);
      expect(fail.level).toBe("warning");
      expect(fail.canSubmit).toBe(false);

      // Even a totally invented non-DB Hebrew word passes live check (NO DB SPOILING!)
      const passInvented = validateLiveInput("אבגדהוז", "starts_alef");
      expect(passInvented.validSyntax).toBe(true);
      expect(passInvented.matchesConstraint).toBe(true);
      expect(passInvented.level).toBe("valid");
      expect(passInvented.canSubmit).toBe(true);
    });

    it("NEVER leaks unisex dictionary membership during live typing", () => {
      const unisexValid = validateLiveInput("נועם", "unisex");
      const nonUnisex = validateLiveInput("דוד", "unisex");
      const invented = validateLiveInput("זזזזז", "unisex");

      for (const result of [unisexValid, nonUnisex, invented]) {
        expect(result.validSyntax).toBe(true);
        expect(result.matchesConstraint).toBe("deferred");
        expect(result.canSubmit).toBe(true);
        expect(result.level).toBe("valid");
      }
      // Identical feedback regardless of unisex membership!
      expect(unisexValid.message).toBe(nonUnisex.message);
      expect(nonUnisex.message).toBe(invented.message);
    });

    it("validates US English inputs with SSA folding and returns English syntax errors", () => {
      for (const valid of ["José", "Mary-Ann", "Mary Ann", "O'Connor", "LIAM"]) {
        const res = validateLiveInput(valid, "none", "US");
        expect(res.validSyntax).toBe(true);
        expect(res.canSubmit).toBe(true);
        expect(res.level).toBe("valid");
      }

      const empty = validateLiveInput("   ", "none", "US");
      expect(empty.canSubmit).toBe(false);
      expect(empty.level).toBe("neutral");

      const tooShort = validateLiveInput("A", "none", "US");
      expect(tooShort.canSubmit).toBe(false);
      expect(tooShort.level).toBe("neutral");

      const digits = validateLiveInput("Liam123", "none", "US");
      expect(digits.validSyntax).toBe(false);
      expect(digits.canSubmit).toBe(false);
      expect(digits.level).toBe("error");
      expect(digits.message).toMatch(/English letters/i);

      const hebrew = validateLiveInput("דוד", "none", "US");
      expect(hebrew.validSyntax).toBe(false);
      expect(hebrew.canSubmit).toBe(false);
      expect(hebrew.level).toBe("error");
      expect(hebrew.message).toMatch(/English letters/i);

      const tooManyLetters = validateLiveInput("A".repeat(16), "none", "US");
      expect(tooManyLetters.validSyntax).toBe(false);
      expect(tooManyLetters.canSubmit).toBe(false);
      expect(tooManyLetters.level).toBe("error");
      expect(tooManyLetters.message).toMatch(/15/);

      const rawTooLong = validateLiveInput(`Mary${"-".repeat(25)}Ann`, "none", "US");
      expect(rawTooLong.validSyntax).toBe(false);
      expect(rawTooLong.canSubmit).toBe(false);
      expect(rawTooLong.level).toBe("error");
      expect(rawTooLong.message).toMatch(/30/);
    });
  });

  describe("selectNextConstraint", () => {
    it("gives Round 1 warm-up 'none' in classic mode and non-repeating classic constraints afterwards", () => {
      const room = createRoomState("ABCDE", { constraintMode: "classic" });
      expect(selectNextConstraint(room, 1)).toBe("none");

      const seen = new Set<string>();
      for (let round = 2; round <= 11; round++) {
        const next = selectNextConstraint(room, round);
        expect(next).not.toBe("none");
        expect(getConstraintById(next).tier).toBe("classic");
        expect(seen.has(next)).toBe(false);
        seen.add(next);
        room.usedConstraints.push(next);
      }
      expect(seen.size).toBe(10);
    });

    it("always returns 'none' in none mode", () => {
      const room = createRoomState("ABCDE", { constraintMode: "none" });
      for (let round = 1; round <= 5; round++) {
        expect(selectNextConstraint(room, round)).toBe("none");
      }
    });

    it("selects non-repeating constraints from Round 1 in spicy mode (preferring spicy at 70%)", () => {
      const room = createRoomState("ABCDE", { constraintMode: "spicy" });
      // Deterministic rng < 0.7 -> spicy
      const r1 = selectNextConstraint(room, 1, () => 0.1);
      expect(getConstraintById(r1).tier).toBe("spicy");
      room.usedConstraints.push(r1);

      // Deterministic rng >= 0.7 -> classic active
      const r2 = selectNextConstraint(room, 2, () => 0.9);
      expect(getConstraintById(r2).tier).toBe("classic");
      expect(r2).not.toBe("none");
    });

    it("honors customConstraintId on Round 1 and customConstraintPool on subsequent rounds", () => {
      const room = createRoomState("ABCDE", {
        constraintMode: "custom",
        customConstraintId: "contains_el_or_yah",
        customConstraintPool: ["starts_alef", "ends_he"],
      });

      const r1 = selectNextConstraint(room, 1);
      expect(r1).toBe("contains_el_or_yah");
      room.usedConstraints.push(r1);

      const r2 = selectNextConstraint(room, 2);
      expect(["starts_alef", "ends_he"]).toContain(r2);
      room.usedConstraints.push(r2);

      const r3 = selectNextConstraint(room, 3);
      expect(["starts_alef", "ends_he"]).toContain(r3);
      expect(r3).not.toBe(r2);
    });

    it("draws round 1 and later rounds strictly from customConstraintPool without repeating until exhausted", () => {
      const pool = ["starts_alef", "ends_he", "no_yod_vav"] as const;
      const room = createRoomState("CUST1", {
        constraintMode: "custom",
        customConstraintId: "none",
        customConstraintPool: [...pool, "none", "starts_alef"],
      });

      const seen = new Set<string>();
      for (let round = 1; round <= pool.length; round++) {
        const picked = selectNextConstraint(room, round);
        expect(pool).toContain(picked);
        expect(seen.has(picked)).toBe(false);
        seen.add(picked);
        room.usedConstraints.push(picked);
      }
      expect(seen.size).toBe(pool.length);

      // Once exhausted, next round still draws strictly from the pool
      const r4 = selectNextConstraint(room, 4);
      expect(pool).toContain(r4);
    });
  });
});
