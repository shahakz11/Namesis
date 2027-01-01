import { describe, expect, it } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import { loadNamesDb } from "@/data/namesMeta";
import { UNISEX_NAMES, USA_UNISEX_NAMES } from "@/data/unisexNames";
import { SSA_PLACEHOLDER_NAMES } from "@/data/usa/namesMeta";
import {
  getAllActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getLocalizedConstraint,
  matchesConstraint,
  ROUND_CONSTRAINTS,
  reconcileCustomConstraintPoolForCountrySwitch,
  selectNextConstraint,
  US_ROUND_CONSTRAINTS,
  validateLiveInput,
} from "./constraints";
import {
  createContainsLatinLetterPredicate,
  createLowerAsciiCodePredicate,
} from "./constraints/matchers";
import { validateLiveInputWithConstraint } from "./constraints/validation";
import { createLatinNormalizer, lettersOnly, unifyFinalLetters } from "./normalize";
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

    it("normalizes IL whitespace/nikud and evaluates Hebrew final-letter repeated-letter edge cases", () => {
      const whitespaceOnly = validateLiveInput("   ", "none", "IL");
      expect(whitespaceOnly.validSyntax).toBe(false);
      expect(whitespaceOnly.canSubmit).toBe(false);
      expect(whitespaceOnly.level).toBe("neutral");

      const withNikudAndSpaces = validateLiveInput("  שָׁלוֹם  ", "ends_final_letter", "IL");
      expect(withNikudAndSpaces.validSyntax).toBe(true);
      expect(withNikudAndSpaces.matchesConstraint).toBe(true);
      expect(withNikudAndSpaces.canSubmit).toBe(true);
      expect(withNikudAndSpaces.level).toBe("valid");

      // Final letter ם unifies with medial מ -> fails no_repeated_letters, passes has_repeated_letter
      const repeatedFinalNo = validateLiveInput("מרים", "no_repeated_letters", "IL");
      expect(repeatedFinalNo.validSyntax).toBe(true);
      expect(repeatedFinalNo.matchesConstraint).toBe(false);
      expect(repeatedFinalNo.canSubmit).toBe(false);
      expect(repeatedFinalNo.level).toBe("warning");

      const repeatedFinalYes = validateLiveInput("מרים", "has_repeated_letter", "IL");
      expect(repeatedFinalYes.validSyntax).toBe(true);
      expect(repeatedFinalYes.matchesConstraint).toBe(true);
      expect(repeatedFinalYes.canSubmit).toBe(true);
      expect(repeatedFinalYes.level).toBe("valid");

      // Distinct letters with final letter ן -> passes no_repeated_letters, fails has_repeated_letter
      const uniqueFinalYes = validateLiveInput("אלון", "no_repeated_letters", "IL");
      expect(uniqueFinalYes.validSyntax).toBe(true);
      expect(uniqueFinalYes.matchesConstraint).toBe(true);
      expect(uniqueFinalYes.canSubmit).toBe(true);
      expect(uniqueFinalYes.level).toBe("valid");

      const uniqueFinalNo = validateLiveInput("אלון", "has_repeated_letter", "IL");
      expect(uniqueFinalNo.validSyntax).toBe(true);
      expect(uniqueFinalNo.matchesConstraint).toBe(false);
      expect(uniqueFinalNo.canSubmit).toBe(false);
      expect(uniqueFinalNo.level).toBe("warning");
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

  describe("US English constraint pack & SSA unisex list", () => {
    it("partitions constraints cleanly between IL (18 Hebrew) and US (18 English: none + 10 classic + 7 spicy)", () => {
      expect(getConstraintsForCountry("IL")).toBe(ROUND_CONSTRAINTS);
      expect(getConstraintsForCountry("US")).toBe(US_ROUND_CONSTRAINTS);
      expect(getConstraintsForCountry("IL")).toHaveLength(18);
      expect(getConstraintsForCountry("US")).toHaveLength(18);
      expect(UNISEX_NAMES.size).toBe(333);

      expect(US_ROUND_CONSTRAINTS[0]?.id).toBe("none");
      const usClassic = US_ROUND_CONSTRAINTS.filter((c) => c.tier === "classic" && c.id !== "none");
      const usSpicy = US_ROUND_CONSTRAINTS.filter((c) => c.tier === "spicy");
      expect(usClassic).toHaveLength(10);
      expect(usSpicy).toHaveLength(7);

      const ids = new Set(US_ROUND_CONSTRAINTS.map((c) => c.id));
      expect(ids.size).toBe(18);
    });

    it("provides an SSA-derived USA_UNISEX_NAMES set of 868 to 1,447 verified names excluding all 26 placeholders", async () => {
      expect(USA_UNISEX_NAMES.size).toBeGreaterThanOrEqual(868);
      expect(USA_UNISEX_NAMES.size).toBeLessThanOrEqual(1447);

      for (const placeholder of SSA_PLACEHOLDER_NAMES) {
        expect(USA_UNISEX_NAMES.has(placeholder)).toBe(false);
        expect(matchesConstraint(placeholder, "unisex", "US")).toBe(false);
      }

      const usaDb = await loadNamesDb("US");
      for (const name of USA_UNISEX_NAMES) {
        expect(usaDb[name]).toBeGreaterThan(0);
      }
    });

    it("verifies EVERY SINGLE US constraint matches >= 100 names in the official SSA dataset", async () => {
      const usaDb = await loadNamesDb("US");
      const dbKeys = Object.keys(usaDb);

      for (const constraint of US_ROUND_CONSTRAINTS) {
        const matchCount = dbKeys.filter((name) => constraint.matcher(name)).length;
        expect(
          matchCount,
          `US constraint "${constraint.id}" matched only ${matchCount} names (expected >= 100)`,
        ).toBeGreaterThanOrEqual(100);
      }
    });

    it("matches reference NFD/regex/Set logic across all 16 non-unisex US matchers on all SSA keys and edge cases", async () => {
      const nonNfdFold: Record<string, string> = {
        æ: "ae",
        Æ: "AE",
        œ: "oe",
        Œ: "OE",
        ø: "o",
        Ø: "O",
        ł: "l",
        Ł: "L",
        ß: "ss",
        ẞ: "SS",
        ð: "d",
        Ð: "D",
        þ: "th",
        Þ: "TH",
        đ: "d",
        Đ: "D",
      };
      const refLatinLettersOnly = (norm: string): string =>
        String(norm ?? "")
          .replace(/[æÆœŒøØłŁßẞðÐþÞđĐ]/g, (ch) => nonNfdFold[ch] ?? ch)
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/[^a-z]/g, "");

      const referenceMatchers: Readonly<Record<string, (norm: string) => boolean>> = {
        starts_a: (norm) => refLatinLettersOnly(norm).startsWith("a"),
        starts_j: (norm) => refLatinLettersOnly(norm).startsWith("j"),
        starts_m: (norm) => refLatinLettersOnly(norm).startsWith("m"),
        starts_s: (norm) => refLatinLettersOnly(norm).startsWith("s"),
        starts_c: (norm) => refLatinLettersOnly(norm).startsWith("c"),
        short_4: (norm) => {
          const len = refLatinLettersOnly(norm).length;
          return len >= 2 && len <= 4;
        },
        long_7: (norm) => refLatinLettersOnly(norm).length >= 7,
        ends_a: (norm) => refLatinLettersOnly(norm).endsWith("a"),
        ends_vowel: (norm) => /[aeiou]$/.test(refLatinLettersOnly(norm)),
        ends_consonant: (norm) => {
          const s = refLatinLettersOnly(norm);
          return s.length > 0 && /[^aeiou]$/.test(s);
        },
        no_repeated_letters: (norm) => {
          const s = refLatinLettersOnly(norm);
          return s.length >= 5 && new Set(s).size === s.length;
        },
        has_double_letter: (norm) => /([a-z])\1/.test(refLatinLettersOnly(norm)),
        no_e_or_a: (norm) => {
          const s = refLatinLettersOnly(norm);
          return s.length > 0 && !/[ae]/.test(s);
        },
        contains_rare_letter: (norm) => /[qxzv]/.test(refLatinLettersOnly(norm)),
        ends_y: (norm) => refLatinLettersOnly(norm).endsWith("y"),
        starts_rare_letter: (norm) => /^[quvxyz]/.test(refLatinLettersOnly(norm)),
      };

      const nonUnisexUs = US_ROUND_CONSTRAINTS.filter((c) => c.id !== "none" && c.id !== "unisex");
      expect(nonUnisexUs).toHaveLength(16);
      expect(Object.keys(referenceMatchers)).toHaveLength(16);

      const edgeInputs = [
        "",
        " ",
        "   ",
        "-",
        "---",
        "'",
        "123",
        "a",
        "A",
        "aa",
        "Aa",
        "aA",
        "AA",
        "z",
        "Z",
        "alice",
        "Alice",
        "ALICE",
        "   Alice ",
        "-Aaron",
        "'Quincy",
        "  Zoe",
        "123Alice",
        "Alice123",
        "Ángel",
        "Zoë",
        "José",
        "Élodie",
        "Élodía",
        "François",
        "Renée",
        "Noël",
        "Chloé",
        "Inés",
        "Ürsula",
        "Ömer",
        "a\u0301",
        "a\u0301a",
        "e\u0301lodie",
        "aaÉ",
        "Mary-Ann",
        "O'Brien",
        "Anne Marie",
        "A-J",
        "A-a",
        "a - A",
        "a'A",
        "B  b",
        "O’Connor",
        "Ægir",
        "Straße",
        "דוד",
        "😀",
        "😀Alice",
      ];

      const usaDb = await loadNamesDb("US");
      const dbKeys = Object.keys(usaDb);
      expect(dbKeys).toHaveLength(105940);

      const allInputs = [...dbKeys, ...edgeInputs];

      for (const constraint of nonUnisexUs) {
        const refMatcher = referenceMatchers[constraint.id];
        expect(refMatcher, `Missing reference matcher for ${constraint.id}`).toBeDefined();
        if (!refMatcher) continue;

        for (let i = 0; i < allInputs.length; i += 1) {
          const input = allInputs[i]!;
          const actual = constraint.matcher(input);
          const expected = refMatcher(input);
          if (actual !== expected) {
            expect(actual, `US "${constraint.id}" mismatch for "${input}"`).toBe(expected);
          }
        }
      }
    });

    it("matches all 18 US constraints accurately across positive, negative, case-folded, and diacritic inputs", () => {
      // Open
      expect(matchesConstraint("Emily", "none", "US")).toBe(true);
      expect(matchesConstraint("unknown_id", "unknown_id", "US")).toBe(true);
      expect(getConstraintById("unknown_id", "US").id).toBe("none");
      expect(getConstraintById("starts_alef", "US").id).toBe("none");

      // Classic starting letters
      expect(matchesConstraint("Alice", "starts_a", "US")).toBe(true);
      expect(matchesConstraint("aaron", "starts_a", "US")).toBe(true);
      expect(matchesConstraint("Ángel", "starts_a", "US")).toBe(true);
      expect(matchesConstraint("Bob", "starts_a", "US")).toBe(false);

      expect(matchesConstraint("James", "starts_j", "US")).toBe(true);
      expect(matchesConstraint("josé", "starts_j", "US")).toBe(true);
      expect(matchesConstraint("Alice", "starts_j", "US")).toBe(false);

      expect(matchesConstraint("Mary", "starts_m", "US")).toBe(true);
      expect(matchesConstraint("MICHAEL", "starts_m", "US")).toBe(true);
      expect(matchesConstraint("Sarah", "starts_m", "US")).toBe(false);

      expect(matchesConstraint("Sarah", "starts_s", "US")).toBe(true);
      expect(matchesConstraint("sam", "starts_s", "US")).toBe(true);
      expect(matchesConstraint("Mary", "starts_s", "US")).toBe(false);

      expect(matchesConstraint("Chloe", "starts_c", "US")).toBe(true);
      expect(matchesConstraint("CHARLOTTE", "starts_c", "US")).toBe(true);
      expect(matchesConstraint("David", "starts_c", "US")).toBe(false);

      // Length bounds (ignoring hyphens/apostrophes/spaces)
      expect(matchesConstraint("Zoë", "short_4", "US")).toBe(true);
      expect(matchesConstraint("Liam", "short_4", "US")).toBe(true);
      expect(matchesConstraint("A-J", "short_4", "US")).toBe(true);
      expect(matchesConstraint("Emily", "short_4", "US")).toBe(false);

      expect(matchesConstraint("Abigail", "long_7", "US")).toBe(true);
      expect(matchesConstraint("Mary-Ann", "long_7", "US")).toBe(true);
      expect(matchesConstraint("O'Brien", "long_7", "US")).toBe(false);
      expect(matchesConstraint("Hannah", "long_7", "US")).toBe(false);

      // Endings
      expect(matchesConstraint("Olivia", "ends_a", "US")).toBe(true);
      expect(matchesConstraint("EMMA", "ends_a", "US")).toBe(true);
      expect(matchesConstraint("Liam", "ends_a", "US")).toBe(false);

      expect(matchesConstraint("Zoë", "ends_vowel", "US")).toBe(true);
      expect(matchesConstraint("José", "ends_vowel", "US")).toBe(true);
      expect(matchesConstraint("NAOMI", "ends_vowel", "US")).toBe(true);
      expect(matchesConstraint("Noah", "ends_vowel", "US")).toBe(false);

      // US Unisex (routed to SSA list, not Hebrew list)
      expect(matchesConstraint("Jordan", "unisex", "US")).toBe(true);
      expect(matchesConstraint("jordan", "unisex", "US")).toBe(true);
      expect(matchesConstraint("TAYLOR", "unisex", "US")).toBe(true);
      expect(matchesConstraint("Mary", "unisex", "US")).toBe(false);
      expect(matchesConstraint("נועם", "unisex", "US")).toBe(false);

      // Spicy
      expect(matchesConstraint("Noah", "ends_consonant", "US")).toBe(true);
      expect(matchesConstraint("EMILY", "ends_consonant", "US")).toBe(true);
      expect(matchesConstraint("Olivia", "ends_consonant", "US")).toBe(false);

      expect(matchesConstraint("Emily", "no_repeated_letters", "US")).toBe(true);
      expect(matchesConstraint("CLAIRE", "no_repeated_letters", "US")).toBe(true);
      expect(matchesConstraint("Emma", "no_repeated_letters", "US")).toBe(false);
      expect(matchesConstraint("Aaron", "no_repeated_letters", "US")).toBe(false);

      expect(matchesConstraint("Emma", "has_double_letter", "US")).toBe(true);
      expect(matchesConstraint("AARON", "has_double_letter", "US")).toBe(true);
      expect(matchesConstraint("Emily", "has_double_letter", "US")).toBe(false);

      expect(matchesConstraint("John", "no_e_or_a", "US")).toBe(true);
      expect(matchesConstraint("ROBIN", "no_e_or_a", "US")).toBe(true);
      expect(matchesConstraint("Emily", "no_e_or_a", "US")).toBe(false);
      expect(matchesConstraint("Sarah", "no_e_or_a", "US")).toBe(false);

      expect(matchesConstraint("Quinn", "contains_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("XAVIER", "contains_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("Zoë", "contains_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("Olivia", "contains_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("Liam", "contains_rare_letter", "US")).toBe(false);

      expect(matchesConstraint("Emily", "ends_y", "US")).toBe(true);
      expect(matchesConstraint("RILEY", "ends_y", "US")).toBe(true);
      expect(matchesConstraint("Liam", "ends_y", "US")).toBe(false);

      expect(matchesConstraint("Quinn", "starts_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("zoe", "starts_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("VICTORIA", "starts_rare_letter", "US")).toBe(true);
      expect(matchesConstraint("James", "starts_rare_letter", "US")).toBe(false);
    });

    it("validates Latin live input in US mode without spoilers and rejects Hebrew/digits/XSS", () => {
      const empty = validateLiveInput("", "starts_a", "US");
      expect(empty.canSubmit).toBe(false);
      expect(empty.level).toBe("neutral");
      expect(empty.message).toMatch(/English/i);

      const oneLetter = validateLiveInput("A", "starts_a", "US");
      expect(oneLetter.canSubmit).toBe(false);
      expect(oneLetter.validSyntax).toBe(false);

      const hebrew = validateLiveInput("דוד", "none", "US");
      expect(hebrew.canSubmit).toBe(false);
      expect(hebrew.level).toBe("error");
      expect(hebrew.message).toMatch(/English letters only/i);

      const digits = validateLiveInput("John123", "none", "US");
      expect(digits.canSubmit).toBe(false);
      expect(digits.level).toBe("error");

      const xss = validateLiveInput("<script>", "none", "US");
      expect(xss.canSubmit).toBe(false);
      expect(xss.level).toBe("error");

      // Valid Latin names with diacritics, hyphens, apostrophes, and spaces
      for (const validName of ["Emily", "Zoë", "José", "Mary-Jane", "O'Connor", "Anne Marie"]) {
        const res = validateLiveInput(validName, "none", "US");
        expect(res.validSyntax, `Expected "${validName}" to pass US syntax`).toBe(true);
        expect(res.canSubmit).toBe(true);
        expect(res.level).toBe("valid");
      }

      // Deterministic constraint check
      const fail = validateLiveInput("Bob", "starts_a", "US");
      expect(fail.validSyntax).toBe(true);
      expect(fail.matchesConstraint).toBe(false);
      expect(fail.level).toBe("warning");
      expect(fail.canSubmit).toBe(false);

      // Invented Latin word passes live check (no DB spoiling)
      const invented = validateLiveInput("Azzzzz", "starts_a", "US");
      expect(invented.validSyntax).toBe(true);
      expect(invented.matchesConstraint).toBe(true);
      expect(invented.canSubmit).toBe(true);

      // Unisex is always deferred with identical feedback regardless of membership
      const u1 = validateLiveInput("Jordan", "unisex", "US");
      const u2 = validateLiveInput("Mary", "unisex", "US");
      const u3 = validateLiveInput("Xqzplm", "unisex", "US");
      for (const r of [u1, u2, u3]) {
        expect(r.validSyntax).toBe(true);
        expect(r.matchesConstraint).toBe("deferred");
        expect(r.canSubmit).toBe(true);
        expect(r.level).toBe("valid");
      }
      expect(u1.message).toBe(u2.message);
      expect(u2.message).toBe(u3.message);
    });

    it("selects non-repeating 7-round classic and spicy US constraint sequences", () => {
      const classicRoom = createRoomState("USCL7", {
        country: "US",
        roundsCount: 7,
        constraintMode: "classic",
      });
      expect(selectNextConstraint(classicRoom, 1)).toBe("none");

      const seenClassic = new Set<string>();
      for (let round = 2; round <= 7; round++) {
        const next = selectNextConstraint(classicRoom, round);
        expect(next).not.toBe("none");
        expect(getConstraintById(next, "US").tier).toBe("classic");
        expect(seenClassic.has(next)).toBe(false);
        seenClassic.add(next);
        classicRoom.usedConstraints.push(next);
      }
      expect(seenClassic.size).toBe(6);

      const spicyRoom = createRoomState("USSP7", {
        country: "US",
        roundsCount: 7,
        constraintMode: "spicy",
      });
      const seenSpicy = new Set<string>();
      for (let round = 1; round <= 7; round++) {
        const next = selectNextConstraint(spicyRoom, round);
        expect(next).not.toBe("none");
        expect(US_ROUND_CONSTRAINTS.some((c) => c.id === next)).toBe(true);
        expect(seenSpicy.has(next)).toBe(false);
        seenSpicy.add(next);
        spicyRoom.usedConstraints.push(next);
      }
      expect(seenSpicy.size).toBe(7);
    });
  });

  describe("UI locale decoupling across (IL | US) x (he | en)", () => {
    it("returns localized Hebrew and English labels and descriptions for all 18 IL and all 18 US constraints", () => {
      for (const country of ["IL", "US"] as const) {
        const heList = getConstraintsForCountry(country, "he");
        const enList = getConstraintsForCountry(country, "en");
        expect(heList).toHaveLength(18);
        expect(enList).toHaveLength(18);

        for (let i = 0; i < 18; i += 1) {
          const heConstraint = heList[i]!;
          const enConstraint = enList[i]!;
          expect(heConstraint.id).toBe(enConstraint.id);

          const byIdHe = getConstraintById(heConstraint.id, country, "he");
          const byIdEn = getConstraintById(enConstraint.id, country, "en");
          expect(byIdHe.label).toBe(heConstraint.label);
          expect(byIdHe.description).toBe(heConstraint.description);
          expect(byIdEn.label).toBe(enConstraint.label);
          expect(byIdEn.description).toBe(enConstraint.description);
          expect(byIdEn.labels?.en).toBe(byIdEn.label);
          expect(byIdEn.labels?.he).toBe(byIdHe.label);
          expect(byIdEn.descriptions?.en).toBe(byIdEn.description);
          expect(byIdEn.descriptions?.he).toBe(byIdHe.description);

          // English outputs must contain zero Hebrew characters
          expect(byIdEn.label).not.toMatch(/[\u0590-\u05FF]/);
          expect(byIdEn.description).not.toMatch(/[\u0590-\u05FF]/);
          expect(byIdEn.label.length).toBeGreaterThan(0);
          expect(byIdEn.description.length).toBeGreaterThan(0);

          // Hebrew outputs must contain Hebrew characters (and IL Hebrew has zero Latin letters)
          expect(byIdHe.label).toMatch(/[\u0590-\u05FF]/);
          expect(byIdHe.description).toMatch(/[\u0590-\u05FF]/);
          if (country === "IL") {
            expect(byIdHe.label).not.toMatch(/[A-Za-z]/);
            expect(byIdHe.description).not.toMatch(/[A-Za-z]/);
          }

          // getLocalizedConstraint defaults locale to "he" and honors explicit locale
          expect(getLocalizedConstraint(heConstraint.id, country).label).toBe(byIdHe.label);
          expect(getLocalizedConstraint(heConstraint.id, country, "en").label).toBe(byIdEn.label);
        }
      }
    });

    it("validates Hebrew script with English hints for (IL, en) while staying spoiler-free", () => {
      const empty = validateLiveInput("", "starts_alef", "IL", "en");
      expect(empty.canSubmit).toBe(false);
      expect(empty.level).toBe("neutral");
      expect(empty.message).not.toMatch(/[\u0590-\u05FF]/);
      expect(empty.message).toMatch(/Hebrew/i);

      const latin = validateLiveInput("David", "none", "IL", "en");
      expect(latin.validSyntax).toBe(false);
      expect(latin.canSubmit).toBe(false);
      expect(latin.level).toBe("error");
      expect(latin.message).not.toMatch(/[\u0590-\u05FF]/);
      expect(latin.message).toMatch(/Hebrew letters only/i);

      const oneChar = validateLiveInput("א", "none", "IL", "en");
      expect(oneChar.validSyntax).toBe(false);
      expect(oneChar.message).not.toMatch(/[\u0590-\u05FF]/);

      const tooLong = validateLiveInput("א".repeat(31), "none", "IL", "en");
      expect(tooLong.validSyntax).toBe(false);
      expect(tooLong.message).not.toMatch(/[\u0590-\u05FF]/);

      const badFormat = validateLiveInput("א--ב", "none", "IL", "en");
      expect(badFormat.validSyntax).toBe(false);
      expect(badFormat.message).not.toMatch(/[\u0590-\u05FF]/);

      const openValid = validateLiveInput("דוד", "none", "IL", "en");
      expect(openValid.validSyntax).toBe(true);
      expect(openValid.canSubmit).toBe(true);
      expect(openValid.message).not.toMatch(/[\u0590-\u05FF]/);
      expect(openValid.message).toMatch(/Valid Hebrew name/i);

      const constraintMatch = validateLiveInput("אברהם", "starts_alef", "IL", "en");
      expect(constraintMatch.canSubmit).toBe(true);
      expect(constraintMatch.message).not.toMatch(/[\u0590-\u05FF]/);
      expect(constraintMatch.message).toMatch(/Matches round constraint/i);

      const constraintFail = validateLiveInput("דוד", "starts_alef", "IL", "en");
      expect(constraintFail.validSyntax).toBe(true);
      expect(constraintFail.matchesConstraint).toBe(false);
      expect(constraintFail.canSubmit).toBe(false);
      expect(constraintFail.message).not.toMatch(/[\u0590-\u05FF]/);
      expect(constraintFail.message).toContain("Alef");

      // Spoiler-free unisex in (IL, en)
      const u1 = validateLiveInput("נועם", "unisex", "IL", "en");
      const u2 = validateLiveInput("דוד", "unisex", "IL", "en");
      expect(u1.matchesConstraint).toBe("deferred");
      expect(u1.canSubmit).toBe(true);
      expect(u1.message).toBe(u2.message);
      expect(u1.message).not.toMatch(/[\u0590-\u05FF]/);
    });

    it("validates Latin script with Hebrew hints for (US, he) while staying spoiler-free", () => {
      const empty = validateLiveInput("", "starts_a", "US", "he");
      expect(empty.canSubmit).toBe(false);
      expect(empty.level).toBe("neutral");
      expect(empty.message).toMatch(/[\u0590-\u05FF]/);
      expect(empty.message).not.toMatch(/[A-Za-z]/);

      const hebrew = validateLiveInput("דוד", "none", "US", "he");
      expect(hebrew.validSyntax).toBe(false);
      expect(hebrew.canSubmit).toBe(false);
      expect(hebrew.level).toBe("error");
      expect(hebrew.message).toMatch(/[\u0590-\u05FF]/);
      expect(hebrew.message).not.toMatch(/[A-Za-z]/);

      const oneLetter = validateLiveInput("A", "none", "US", "he");
      expect(oneLetter.validSyntax).toBe(false);
      expect(oneLetter.message).toMatch(/[\u0590-\u05FF]/);
      expect(oneLetter.message).not.toMatch(/[A-Za-z]/);

      const tooManyLetters = validateLiveInput("A".repeat(16), "none", "US", "he");
      expect(tooManyLetters.validSyntax).toBe(false);
      expect(tooManyLetters.message).toMatch(/15/);
      expect(tooManyLetters.message).toMatch(/[\u0590-\u05FF]/);

      const openValid = validateLiveInput("Alice", "none", "US", "he");
      expect(openValid.validSyntax).toBe(true);
      expect(openValid.canSubmit).toBe(true);
      expect(openValid.message).toMatch(/[\u0590-\u05FF]/);
      expect(openValid.message).not.toMatch(/[A-Za-z]/);

      const constraintMatch = validateLiveInput("Alice", "starts_a", "US", "he");
      expect(constraintMatch.canSubmit).toBe(true);
      expect(constraintMatch.message).toMatch(/[\u0590-\u05FF]/);
      expect(constraintMatch.message).not.toMatch(/[A-Za-z]/);

      const constraintFail = validateLiveInput("Bob", "starts_a", "US", "he");
      expect(constraintFail.validSyntax).toBe(true);
      expect(constraintFail.matchesConstraint).toBe(false);
      expect(constraintFail.canSubmit).toBe(false);
      expect(constraintFail.message).toMatch(/[\u0590-\u05FF]/);

      // Spoiler-free unisex in (US, he)
      const u1 = validateLiveInput("Jordan", "unisex", "US", "he");
      const u2 = validateLiveInput("Mary", "unisex", "US", "he");
      expect(u1.matchesConstraint).toBe("deferred");
      expect(u1.canSubmit).toBe(true);
      expect(u1.message).toBe(u2.message);
      expect(u1.message).toMatch(/[\u0590-\u05FF]/);
      expect(u1.message).not.toMatch(/[A-Za-z]/);
    });

    it("strips invisible BiDi and zero-width marks in live validation for both IL and US", () => {
      // Invisible-only inputs are treated as empty (neutral prompt, cannot submit)
      const emptyIl = validateLiveInput("\u200F\u200E\u2066\u2069\u200B\uFEFF", "none", "IL", "he");
      expect(emptyIl.validSyntax).toBe(false);
      expect(emptyIl.canSubmit).toBe(false);
      expect(emptyIl.level).toBe("neutral");
      expect(emptyIl.message).toContain("הקלידו שם פרטי");

      const emptyUs = validateLiveInput("\u200F\u200E\u2066\u2069\u200B\uFEFF", "none", "US", "en");
      expect(emptyUs.validSyntax).toBe(false);
      expect(emptyUs.canSubmit).toBe(false);
      expect(emptyUs.level).toBe("neutral");
      expect(emptyUs.message).toMatch(/Enter an English first name/i);

      // Valid IL names with RLM, LRM, BiDi isolates, ZWSP, and BOM enable submission
      for (const sample of [
        "\u200Fאברהם\u200F",
        "\u200Eאברהם\u200E",
        "\u2067אברהם\u2069",
        "אב\u200Bרהם",
        "\uFEFFאברהם",
      ]) {
        const res = validateLiveInput(sample, "starts_alef", "IL", "he");
        expect(res.validSyntax, sample).toBe(true);
        expect(res.matchesConstraint, sample).toBe(true);
        expect(res.canSubmit, sample).toBe(true);
        expect(res.level, sample).toBe("valid");
      }

      // Valid US names with RLM, LRM, BiDi isolates, ZWSP, and BOM enable submission
      for (const sample of [
        "\u200FAlice\u200F",
        "\u200EAlice\u200E",
        "\u2066Alice\u2069",
        "Al\u200Bice",
        "\uFEFFAlice",
      ]) {
        const res = validateLiveInput(sample, "starts_a", "US", "en");
        expect(res.validSyntax, sample).toBe(true);
        expect(res.matchesConstraint, sample).toBe(true);
        expect(res.canSubmit, sample).toBe(true);
        expect(res.level, sample).toBe("valid");
      }

      // Invisible marks do not trigger maxRawLength overflow when visible length is within limit
      const paddedUs = validateLiveInput(
        `\u200EMary${" ".repeat(23)}Ann\u200F`,
        "none",
        "US",
        "en",
      );
      expect(paddedUs.validSyntax).toBe(true);
      expect(paddedUs.canSubmit).toBe(true);

      // Visually invalid characters wrapped in invisible marks remain rejected
      const badIl = validateLiveInput("\u200Fדוד123\u200E", "none", "IL", "he");
      expect(badIl.validSyntax).toBe(false);
      expect(badIl.canSubmit).toBe(false);
      expect(badIl.level).toBe("error");

      const badUs = validateLiveInput("\u2066Alice2\u2069", "none", "US", "en");
      expect(badUs.validSyntax).toBe(false);
      expect(badUs.canSubmit).toBe(false);
      expect(badUs.level).toBe("error");
    });
  });

  describe("reconcileCustomConstraintPoolForCountrySwitch", () => {
    it("preserves full-pool selection when switching IL -> US and US -> IL", () => {
      const allIl = getAllActiveConstraintIds("IL");
      const allUs = getAllActiveConstraintIds("US");

      const ilToUs = reconcileCustomConstraintPoolForCountrySwitch(allIl, "IL", "US");
      expect(ilToUs.kind).toBe("all_preserved");
      expect(ilToUs.nextPool).toEqual([...allUs]);
      expect(ilToUs.keptCount).toBe(allUs.length);
      expect(ilToUs.droppedCount).toBe(0);
      expect(ilToUs.totalNextCount).toBe(allUs.length);

      const usToIl = reconcileCustomConstraintPoolForCountrySwitch(allUs, "US", "IL");
      expect(usToIl.kind).toBe("all_preserved");
      expect(usToIl.nextPool).toEqual([...allIl]);
      expect(usToIl.keptCount).toBe(allIl.length);
      expect(usToIl.droppedCount).toBe(0);
      expect(usToIl.totalNextCount).toBe(allIl.length);
    });

    it("selects all active rules for nextCountry when previous pool is empty or undefined", () => {
      const allUs = getAllActiveConstraintIds("US");

      const fromUndefined = reconcileCustomConstraintPoolForCountrySwitch(undefined, "IL", "US");
      expect(fromUndefined.kind).toBe("all_preserved");
      expect(fromUndefined.nextPool).toEqual([...allUs]);

      const fromEmpty = reconcileCustomConstraintPoolForCountrySwitch([], "IL", "US");
      expect(fromEmpty.kind).toBe("all_preserved");
      expect(fromEmpty.nextPool).toEqual([...allUs]);
    });

    it("keeps shared rules and reports partial_adjusted when a partial subset drops country-only rules", () => {
      const res = reconcileCustomConstraintPoolForCountrySwitch(
        ["unisex", "ends_vowel", "no_yod_vav"],
        "IL",
        "US",
      );
      expect(res.kind).toBe("partial_adjusted");
      expect(res.nextPool).toEqual(["unisex", "ends_vowel"]);
      expect(res.keptCount).toBe(2);
      expect(res.droppedCount).toBe(1);
      expect(res.totalNextCount).toBe(getAllActiveConstraintIds("US").length);
    });

    it("keeps shared rules as unchanged when a partial subset contains only shared rules", () => {
      const res = reconcileCustomConstraintPoolForCountrySwitch(
        ["unisex", "ends_vowel"],
        "IL",
        "US",
      );
      expect(res.kind).toBe("unchanged");
      expect(res.nextPool).toEqual(["unisex", "ends_vowel"]);
      expect(res.keptCount).toBe(2);
      expect(res.droppedCount).toBe(0);
    });

    it("falls back to all active rules when a partial subset has zero rules valid in nextCountry", () => {
      const allUs = getAllActiveConstraintIds("US");
      const res = reconcileCustomConstraintPoolForCountrySwitch(["no_yod_vav"], "IL", "US");
      expect(res.kind).toBe("fallback_all");
      expect(res.nextPool).toEqual([...allUs]);
      expect(res.keptCount).toBe(0);
      expect(res.droppedCount).toBe(1);
      expect(res.totalNextCount).toBe(allUs.length);
    });
  });

  describe("European NFC Latin matchers & metadata-driven live validation", () => {
    it("evaluates Latin constraint matchers accurately on accented and non-NFD Latin names", () => {
      // Starting letters (including folded non-NFD starts)
      expect(getConstraintById("starts_a", "US").matcher("Ægir")).toBe(true);
      expect(getConstraintById("starts_c", "US").matcher("Chloé")).toBe(true);
      expect(getConstraintById("starts_j", "US").matcher("José")).toBe(true);
      expect(getConstraintById("starts_s", "US").matcher("Søren")).toBe(true);

      // Length bounds (ignoring hyphens/diacritics, counting folded letters)
      expect(getConstraintById("short_4", "US").matcher("Þór")).toBe(true); // thor (4)
      expect(getConstraintById("short_4", "US").matcher("José")).toBe(true); // jose (4)
      expect(getConstraintById("long_7", "US").matcher("Lætitia")).toBe(true); // laetitia (8)
      expect(getConstraintById("long_7", "US").matcher("Jean-Luc")).toBe(true); // jeanluc (7)
      expect(getConstraintById("long_7", "US").matcher("Straße")).toBe(true); // strasse (7)

      // Endings, unique letters, double letters, no A/E, rare letters
      expect(getConstraintById("ends_vowel", "US").matcher("Chloé")).toBe(true);
      expect(getConstraintById("ends_vowel", "US").matcher("Íñigo")).toBe(true);
      expect(getConstraintById("ends_vowel", "US").matcher("Ðorđe")).toBe(true);
      expect(getConstraintById("ends_consonant", "US").matcher("Weiß")).toBe(true);
      expect(getConstraintById("no_repeated_letters", "US").matcher("Søren")).toBe(true);
      expect(getConstraintById("no_repeated_letters", "US").matcher("Łukasz")).toBe(true);
      expect(getConstraintById("no_repeated_letters", "US").matcher("Weiß")).toBe(false);
      expect(getConstraintById("has_double_letter", "US").matcher("Weiß")).toBe(true);
      expect(getConstraintById("no_e_or_a", "US").matcher("Þór")).toBe(true);
      expect(getConstraintById("no_e_or_a", "US").matcher("Íñigo")).toBe(true);
      expect(getConstraintById("no_e_or_a", "US").matcher("Lætitia")).toBe(false);
      expect(getConstraintById("contains_rare_letter", "US").matcher("Łukasz")).toBe(true);
    });

    it("supports configurable vowel and rare-letter predicates per Latin country catalog", () => {
      const isFrenchVowel = createLowerAsciiCodePredicate("aeiouy");
      expect(isFrenchVowel("y".charCodeAt(0))).toBe(true);
      expect(isFrenchVowel("a".charCodeAt(0))).toBe(true);
      expect(isFrenchVowel("t".charCodeAt(0))).toBe(false);

      const hasNordicRare = createContainsLatinLetterPredicate("qwxz");
      expect(hasNordicRare("Łukasz")).toBe(true); // contains z
      expect(hasNordicRare("Weiß")).toBe(true); // contains w
      expect(hasNordicRare("Søren")).toBe(false);
    });

    it("drives validateLiveInputWithConstraint copy, separator rules, and maxLetters from normalizer metadata", () => {
      const euNormalizer = createLatinNormalizer({
        country: "FR",
        canonicalMode: "nfc",
        preserveSeparators: true,
        minLetters: 2,
        maxLetters: 20,
        maxRawLength: 30,
        scriptLabels: { en: "French", he: "בצרפתית" },
      });
      const openConstraint = getConstraintById("none", "US", "en");

      // Empty prompt adapts script label and article
      const emptyEn = validateLiveInputWithConstraint("", openConstraint, "US", "en", euNormalizer);
      expect(emptyEn.level).toBe("neutral");
      expect(emptyEn.message).toBe("Enter a French first name");

      const emptyHe = validateLiveInputWithConstraint("", openConstraint, "US", "he", euNormalizer);
      expect(emptyHe.level).toBe("neutral");
      expect(emptyHe.message).toBe("הקלידו שם פרטי בצרפתית");

      // Accented, hyphenated, compound (>15 letters), and non-NFD names pass live validation
      for (const name of [
        "Chloé",
        "José",
        "Íñigo",
        "Jean-Luc",
        "Marie-Antoinette",
        "Lætitia",
        "Søren",
        "Łukasz",
        "Þór",
        "Ðorđe",
        "Weiß",
      ]) {
        const validRes = validateLiveInputWithConstraint(
          name,
          openConstraint,
          "US",
          "en",
          euNormalizer,
        );
        expect(validRes.validSyntax, `validSyntax("${name}")`).toBe(true);
        expect(validRes.canSubmit, `canSubmit("${name}")`).toBe(true);
        expect(validRes.message).toContain("Valid French name");
      }

      // Enforces maxLetters (20 < maxRawLength 30) automatically from metadata
      const tooManyLetters = validateLiveInputWithConstraint(
        "A".repeat(21),
        openConstraint,
        "US",
        "en",
        euNormalizer,
      );
      expect(tooManyLetters.validSyntax).toBe(false);
      expect(tooManyLetters.level).toBe("error");
      expect(tooManyLetters.message).toBe("Name is too long (max 20 letters)");

      // Invalid chars and malformed separators adapt from metadata
      const invalidChars = validateLiveInputWithConstraint(
        "Chloé123",
        openConstraint,
        "US",
        "en",
        euNormalizer,
      );
      expect(invalidChars.validSyntax).toBe(false);
      expect(invalidChars.message).toBe("Use French letters only (no numbers or symbols)");

      const badSep = validateLiveInputWithConstraint(
        "Jean--Luc",
        openConstraint,
        "US",
        "en",
        euNormalizer,
      );
      expect(badSep.validSyntax).toBe(false);
      expect(badSep.message).toBe("Invalid name format — check spaces, hyphens, and apostrophes");
    });
  });
});
