import { describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import {
  foldLatinForMatching,
  getCountryNormalizer,
  getFuzzyHebrewNameVariants,
  getHebrewNameVariants,
  hasFinalEligibleLetter,
  hasInvalidEnglishChars,
  hasInvalidHebrewChars,
  isValidEnglishName,
  isValidHebrewName,
  latinLettersOnly,
  lettersOnly,
  normalizeEnglishName,
  normalizeHebrewName,
  resolveHebrewName,
  unifyFinalLetters,
} from "./normalize";

describe("normalize", () => {
  describe("normalizeHebrewName", () => {
    it("strips Hebrew nikud and cantillation marks", () => {
      expect(normalizeHebrewName("דָּוִד")).toBe("דוד");
      expect(normalizeHebrewName("שָׁלוֹם")).toBe("שלום");
      expect(normalizeHebrewName("נֹעַם")).toBe("נעם");
    });

    it("normalizes maqaf, en-dash, and em-dash to ASCII hyphen and trims spaces around it", () => {
      expect(normalizeHebrewName("בת־שבע")).toBe("בת-שבע");
      expect(normalizeHebrewName("בת–שבע")).toBe("בת-שבע");
      expect(normalizeHebrewName("בת—שבע")).toBe("בת-שבע");
      expect(normalizeHebrewName("בת - שבע")).toBe("בת-שבע");
      expect(normalizeHebrewName("  אור ־ אל  ")).toBe("אור-אל");
    });

    it("normalizes gershayim and geresh variants", () => {
      expect(normalizeHebrewName("רמב״ם")).toBe('רמב"ם');
      expect(normalizeHebrewName("פלמ“ח")).toBe('פלמ"ח');
      expect(normalizeHebrewName("ג׳ון")).toBe("ג'ון");
      expect(normalizeHebrewName("ג’ון")).toBe("ג'ון");
    });

    it("collapses multiple whitespace characters", () => {
      expect(normalizeHebrewName("   בן   ציון   ")).toBe("בן ציון");
      expect(normalizeHebrewName("\tבת\n\tשבע ")).toBe("בת שבע");
    });

    it("handles empty or whitespace-only inputs cleanly", () => {
      expect(normalizeHebrewName("")).toBe("");
      expect(normalizeHebrewName("   ")).toBe("");
    });
  });

  describe("unifyFinalLetters", () => {
    it("maps all five Hebrew final letters to their medial forms", () => {
      expect(unifyFinalLetters("ךםןףץ")).toBe("כמנפצ");
      expect(unifyFinalLetters("אברהם")).toBe("אברהמ");
      expect(unifyFinalLetters("יונתן")).toBe("יונתנ");
      expect(unifyFinalLetters("מלך")).toBe("מלכ");
      expect(unifyFinalLetters("יוסף")).toBe("יוספ");
      expect(unifyFinalLetters("עץ")).toBe("עצ");
      expect(unifyFinalLetters("בן-ציון")).toBe("בנ-ציונ");
    });

    it("returns strings without final letters unchanged", () => {
      expect(unifyFinalLetters("")).toBe("");
      expect(unifyFinalLetters("דוד")).toBe("דוד");
      expect(unifyFinalLetters("כמנפצ")).toBe("כמנפצ");
      expect(unifyFinalLetters("אבגדהוזחטי")).toBe("אבגדהוזחטי");
      expect(unifyFinalLetters("בת-שבע")).toBe("בת-שבע");
    });
  });

  describe("hasFinalEligibleLetter", () => {
    it("returns true for all five final letters and all five medial equivalents", () => {
      for (const ch of ["ך", "ם", "ן", "ף", "ץ", "כ", "מ", "נ", "פ", "צ"]) {
        expect(hasFinalEligibleLetter(ch)).toBe(true);
        expect(hasFinalEligibleLetter(`אב${ch}גד`)).toBe(true);
      }
      expect(hasFinalEligibleLetter("אברהם")).toBe(true);
      expect(hasFinalEligibleLetter("מיכל")).toBe(true);
      expect(hasFinalEligibleLetter("נועה")).toBe(true);
      expect(hasFinalEligibleLetter("ריף")).toBe(true);
      expect(hasFinalEligibleLetter("ציון")).toBe(true);
    });

    it("returns false for Hebrew strings without final-eligible letters and non-Hebrew inputs", () => {
      expect(hasFinalEligibleLetter("")).toBe(false);
      expect(hasFinalEligibleLetter("אבג")).toBe(false);
      expect(hasFinalEligibleLetter("דוד")).toBe(false);
      expect(hasFinalEligibleLetter("אבגדהוזחטילסעקרשת")).toBe(false);
      expect(hasFinalEligibleLetter("בת-שבע")).toBe(false);
      expect(hasFinalEligibleLetter("David-123")).toBe(false);
    });
  });

  describe("getHebrewNameVariants", () => {
    it("returns an empty array for empty input", () => {
      expect(getHebrewNameVariants("")).toEqual([]);
    });

    it("returns only the normalized name when neither space nor hyphen is present", () => {
      expect(getHebrewNameVariants("דוד")).toEqual(["דוד"]);
    });

    it("returns exact, then space-to-hyphen for spaced names", () => {
      expect(getHebrewNameVariants("טל יה")).toEqual(["טל יה", "טל-יה"]);
    });

    it("returns exact, then hyphen-to-space for hyphenated names", () => {
      expect(getHebrewNameVariants("בת-שבע")).toEqual(["בת-שבע", "בת שבע"]);
    });

    it("preserves exact, space-to-hyphen, then hyphen-to-space order for mixed inputs", () => {
      expect(getHebrewNameVariants("בן-ציון דוד")).toEqual([
        "בן-ציון דוד",
        "בן-ציון-דוד",
        "בן ציון דוד",
      ]);
    });
  });

  describe("getFuzzyHebrewNameVariants", () => {
    it("returns an empty array for empty input", () => {
      expect(getFuzzyHebrewNameVariants("")).toEqual([]);
    });

    it("applies unifyFinalLetters to each exact variant in the same order", () => {
      expect(getFuzzyHebrewNameVariants("אברהם")).toEqual(["אברהמ"]);
      expect(getFuzzyHebrewNameVariants("בן ציון")).toEqual(["בנ ציונ", "בנ-ציונ"]);
      expect(getFuzzyHebrewNameVariants("בן-ציון")).toEqual(["בנ-ציונ", "בנ ציונ"]);
      expect(getFuzzyHebrewNameVariants("בן-ציון דוד")).toEqual([
        "בנ-ציונ דוד",
        "בנ-ציונ-דוד",
        "בנ ציונ דוד",
      ]);
    });
  });

  describe("resolveHebrewName", () => {
    it("returns null for empty input without invoking lookup callbacks", () => {
      const exactLookup = vi.fn();
      const fuzzyLookup = vi.fn();
      expect(resolveHebrewName("", exactLookup, fuzzyLookup)).toBeNull();
      expect(exactLookup).not.toHaveBeenCalled();
      expect(fuzzyLookup).not.toHaveBeenCalled();
    });

    it("enforces full 6-step precedence and tie-breaking for mixed space-hyphen inputs", () => {
      const input = "בן-ציון דוד";
      const exactEntries = new Map<string, string>([
        ["בן-ציון דוד", "stage1-exact"],
        ["בן-ציון-דוד", "stage2a-space-to-hyphen"],
        ["בן ציון דוד", "stage2b-hyphen-to-space"],
      ]);
      const fuzzyEntries = new Map<string, string>([
        ["בנ-ציונ דוד", "stage3-fuzzy"],
        ["בנ-ציונ-דוד", "stage4a-space-to-hyphen-fuzzy"],
        ["בנ ציונ דוד", "stage4b-hyphen-to-space-fuzzy"],
      ]);

      const fuzzySpy = vi.fn((variant: string) => fuzzyEntries.get(variant));

      // Stage 1: exact normalized match wins without invoking fuzzyLookup
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe("stage1-exact");
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 2a: space-to-hyphen exact wins over hyphen-to-space exact without invoking fuzzyLookup
      exactEntries.delete("בן-ציון דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage2a-space-to-hyphen",
      );
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 2b: hyphen-to-space exact wins over fuzzy stages without invoking fuzzyLookup
      exactEntries.delete("בן-ציון-דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage2b-hyphen-to-space",
      );
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 3: fuzzy normalized match wins over space-hyphen fuzzy variants
      exactEntries.delete("בן ציון דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe("stage3-fuzzy");
      expect(fuzzySpy).toHaveBeenCalledTimes(1);

      // Stage 4a: space-to-hyphen fuzzy wins over hyphen-to-space fuzzy
      fuzzyEntries.delete("בנ-ציונ דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage4a-space-to-hyphen-fuzzy",
      );

      // Stage 4b: hyphen-to-space fuzzy resolves when earlier stages miss
      fuzzyEntries.delete("בנ-ציונ-דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage4b-hyphen-to-space-fuzzy",
      );

      // Miss across all stages returns null
      fuzzyEntries.delete("בנ ציונ דוד");
      expect(resolveHebrewName(input, (v) => exactEntries.get(v), fuzzySpy)).toBeNull();
    });

    it("treats falsy non-nullish values (such as 0 or empty string) as valid hits", () => {
      const fuzzySpy = vi.fn(() => 99);
      expect(resolveHebrewName("דוד", () => 0, fuzzySpy)).toBe(0);
      expect(fuzzySpy).not.toHaveBeenCalled();
      expect(
        resolveHebrewName(
          "דוד",
          () => undefined,
          () => "",
        ),
      ).toBe("");
    });
  });

  describe("lettersOnly", () => {
    it("strips spaces, hyphens, and quotes while keeping Hebrew letters", () => {
      expect(lettersOnly("בת-שבע")).toBe("בתשבע");
      expect(lettersOnly("בן ציון")).toBe("בןציון");
      expect(lettersOnly('רמב"ם')).toBe("רמבם");
      expect(lettersOnly("ג'ון")).toBe("גון");
    });
  });

  describe("foldLatinForMatching & latinLettersOnly", () => {
    const refFoldLatin = (input: string): string =>
      String(input ?? "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
    const refLatinLettersOnly = (input: string): string =>
      refFoldLatin(input).replace(/[^a-z]/g, "");

    it("handles lowercase, Title Case, and uppercase ASCII inputs", () => {
      expect(foldLatinForMatching("alice")).toBe("alice");
      expect(foldLatinForMatching("Alice")).toBe("alice");
      expect(foldLatinForMatching("ALICE")).toBe("alice");

      expect(latinLettersOnly("alice")).toBe("alice");
      expect(latinLettersOnly("Alice")).toBe("alice");
      expect(latinLettersOnly("ALICE")).toBe("alice");
    });

    it("folds accented Latin names identically to NFD decomposition", () => {
      expect(foldLatinForMatching("Zoë")).toBe("zoe");
      expect(foldLatinForMatching("José")).toBe("jose");
      expect(foldLatinForMatching("Ángel")).toBe("angel");
      expect(foldLatinForMatching("Élodie")).toBe("elodie");
      expect(foldLatinForMatching("François")).toBe("francois");

      expect(latinLettersOnly("Zoë")).toBe("zoe");
      expect(latinLettersOnly("José")).toBe("jose");
      expect(latinLettersOnly("Ángel")).toBe("angel");
      expect(latinLettersOnly("Élodie")).toBe("elodie");
      expect(latinLettersOnly("François")).toBe("francois");
    });

    it("preserves separators in foldLatinForMatching and strips them in latinLettersOnly", () => {
      expect(foldLatinForMatching("Mary-Ann")).toBe("mary-ann");
      expect(foldLatinForMatching("O'Brien")).toBe("o'brien");
      expect(foldLatinForMatching("Anne Marie")).toBe("anne marie");

      expect(latinLettersOnly("Mary-Ann")).toBe("maryann");
      expect(latinLettersOnly("O'Brien")).toBe("obrien");
      expect(latinLettersOnly("Anne Marie")).toBe("annemarie");
    });

    it("matches reference NFD behavior on empty, punctuation, decomposed, and non-Latin inputs", () => {
      const samples = [
        "",
        "   ",
        "---",
        "'",
        "123",
        "alice",
        "Alice",
        "ALICE",
        "Mary-Ann",
        "O'Brien",
        "Anne Marie",
        "   Alice ",
        "-Aaron",
        "Zoë",
        "José",
        "Ángel",
        "Élodie",
        "a\u0301",
        "e\u0301lodie",
        "Ægir",
        "Straße",
        "דוד",
        "😀",
      ];

      for (const sample of samples) {
        expect(foldLatinForMatching(sample), `fold mismatch for "${sample}"`).toBe(
          refFoldLatin(sample),
        );
        expect(latinLettersOnly(sample), `lettersOnly mismatch for "${sample}"`).toBe(
          refLatinLettersOnly(sample),
        );
      }
    });
  });

  describe("isValidHebrewName", () => {
    it("accepts valid Israeli Hebrew names including hyphens, spaces, and quotes", () => {
      expect(isValidHebrewName("דוד")).toBe(true);
      expect(isValidHebrewName("דָּוִד")).toBe(true);
      expect(isValidHebrewName("בת-שבע")).toBe(true);
      expect(isValidHebrewName("בת שבע")).toBe(true);
      expect(isValidHebrewName('רמב"ם')).toBe(true);
      expect(isValidHebrewName("ג׳ון")).toBe(true);
      expect(isValidHebrewName("ים")).toBe(true);
    });

    it("rejects non-Hebrew characters, digits, HTML payloads, too short, and malformed separators", () => {
      expect(isValidHebrewName("")).toBe(false);
      expect(isValidHebrewName("א")).toBe(false);
      expect(isValidHebrewName("David")).toBe(false);
      expect(isValidHebrewName("דוד123")).toBe(false);
      expect(isValidHebrewName("<script>alert(1)</script>")).toBe(false);
      expect(isValidHebrewName("-דוד")).toBe(false);
      expect(isValidHebrewName("דוד-")).toBe(false);
      expect(isValidHebrewName("דוד--משה")).toBe(false);
      expect(isValidHebrewName("א".repeat(31))).toBe(false);
    });

    it("validates every single entry in NAMES_DB", () => {
      const keys = Object.keys(NAMES_DB);
      expect(keys.length).toBe(NAMES_DB_COUNT);
      expect(keys.length).toBeGreaterThanOrEqual(19734);
      const invalid = keys.filter((k) => !isValidHebrewName(k));
      expect(invalid).toEqual([]);
    });
  });

  describe("getCountryNormalizer", () => {
    it("defaults to IL and matches existing Hebrew helpers identically", () => {
      const defaultNorm = getCountryNormalizer();
      const ilNorm = getCountryNormalizer("IL");

      expect(defaultNorm).toBe(ilNorm);
      expect(ilNorm.country).toBe("IL");

      const samples = ["דָּוִד", "בת־שבע", "  בן   ציון ", "אברהם", "ג׳ון", 'רמב"ם', "David", ""];
      for (const sample of samples) {
        const normalized = normalizeHebrewName(sample);
        expect(ilNorm.normalize(sample)).toBe(normalized);
        expect(ilNorm.toDedupeKey(sample)).toBe(unifyFinalLetters(normalized));
        expect(ilNorm.lettersOnly(normalized)).toBe(lettersOnly(normalized));
        expect(ilNorm.hasInvalidChars(normalized)).toBe(hasInvalidHebrewChars(normalized));
        expect(ilNorm.isValid(sample)).toBe(isValidHebrewName(sample));
      }

      const exact = new Map([["בת-שבע", 120]]);
      const fuzzy = new Map([["אברהמ", 500]]);
      expect(
        ilNorm.resolve(
          "בת שבע",
          (v) => exact.get(v),
          (v) => fuzzy.get(v),
        ),
      ).toBe(120);
      expect(
        ilNorm.resolve(
          "אברהם",
          (v) => exact.get(v),
          (v) => fuzzy.get(v),
        ),
      ).toBe(500);
    });

    it("normalizes US SSA English names with NFD diacritic folding, separator stripping, and Title Case", () => {
      const us = getCountryNormalizer("US");
      expect(us.country).toBe("US");

      expect(us.normalize("José")).toBe("Jose");
      expect(us.normalize("  José  ")).toBe("Jose");
      expect(us.normalize("Mary-Ann")).toBe("Maryann");
      expect(us.normalize("Mary Ann")).toBe("Maryann");
      expect(us.normalize("Mary   Ann")).toBe("Maryann");
      expect(us.normalize("Mary—Ann")).toBe("Maryann");
      expect(us.normalize("O'Connor")).toBe("Oconnor");
      expect(us.normalize("O’Connor")).toBe("Oconnor");
      expect(us.normalize("LIAM")).toBe("Liam");
      expect(us.normalize("lIaM")).toBe("Liam");
      expect(us.normalize("François")).toBe("Francois");
      expect(us.normalize("Zoë")).toBe("Zoe");
      expect(normalizeEnglishName("   ")).toBe("");
    });

    it("produces lowercase deduplication keys collapsing case, accents, and punctuation variants", () => {
      const us = getCountryNormalizer("US");
      expect(us.toDedupeKey("Mary-Ann")).toBe("maryann");
      expect(us.toDedupeKey("Mary Ann")).toBe("maryann");
      expect(us.toDedupeKey("maryann")).toBe("maryann");
      expect(us.toDedupeKey("MARYANN")).toBe("maryann");
      expect(us.toDedupeKey("José")).toBe("jose");
      expect(us.toDedupeKey("O'Connor")).toBe("oconnor");
    });

    it("validates legal US SSA names (2-15 ASCII letters after folding) and rejects invalid inputs", () => {
      const us = getCountryNormalizer("US");

      // Valid US SSA inputs
      expect(us.isValid("Jo")).toBe(true);
      expect(us.isValid("José")).toBe(true);
      expect(us.isValid("Mary-Ann")).toBe(true);
      expect(us.isValid("Mary Ann")).toBe(true);
      expect(us.isValid("O'Connor")).toBe(true);
      expect(us.isValid("O’Connor")).toBe(true);
      expect(us.isValid("LIAM")).toBe(true);
      expect(us.isValid("A".repeat(15))).toBe(true);
      expect(isValidEnglishName("Christopherjohn")).toBe(true);

      // Invalid US SSA inputs: length bounds, digits, Hebrew, symbols, non-NFD ligatures, raw > 30
      expect(us.isValid("")).toBe(false);
      expect(us.isValid("   ")).toBe(false);
      expect(us.isValid("---")).toBe(false);
      expect(us.isValid("A")).toBe(false);
      expect(us.isValid("A".repeat(16))).toBe(false);
      expect(us.isValid("Liam2")).toBe(false);
      expect(us.isValid("12345")).toBe(false);
      expect(us.isValid("דוד")).toBe(false);
      expect(us.isValid("Mary@Ann")).toBe(false);
      expect(us.isValid("<script>")).toBe(false);
      expect(us.isValid("Ægir")).toBe(false);
      expect(us.isValid("Straße")).toBe(false);
      // Raw length > 30 rejected before stripping separators
      expect(us.isValid(`A${"-".repeat(29)}B`)).toBe(false);
      expect(us.isValid(`${" ".repeat(31)}Jo`)).toBe(false);
      expect(us.isValid(`Mary${" ".repeat(25)}Ann`)).toBe(false);

      expect(hasInvalidEnglishChars("José")).toBe(false);
      expect(hasInvalidEnglishChars("Mary-Ann")).toBe(false);
      expect(hasInvalidEnglishChars("O’Connor")).toBe(false);
      expect(hasInvalidEnglishChars("Liam2")).toBe(true);
      expect(hasInvalidEnglishChars("דוד")).toBe(true);
    });

    it("resolves exact and fuzzy US lookup variants without invoking fuzzyLookup on exact hit", () => {
      const us = getCountryNormalizer("US");
      const exact = new Map([["Maryann", 4200]]);
      const fuzzy = new Map([["oconnor", 85]]);
      const fuzzySpy = vi.fn((v: string) => fuzzy.get(v));

      expect(us.resolve("Maryann", (v) => exact.get(v), fuzzySpy)).toBe(4200);
      expect(fuzzySpy).not.toHaveBeenCalled();

      expect(us.resolve("Oconnor", (v) => exact.get(v), fuzzySpy)).toBe(85);
      expect(fuzzySpy).toHaveBeenCalledWith("oconnor");

      expect(us.resolve("", (v) => exact.get(v), fuzzySpy)).toBeNull();
    });
  });
});
