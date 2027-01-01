import { describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import {
  createLatinNormalizer,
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
  normalizeLatinName,
  resolveHebrewName,
  stripInvisibleBidiMarks,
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
      ı: "i",
      Ħ: "H",
      ħ: "h",
      Ĳ: "IJ",
      ĳ: "ij",
      Ŀ: "L",
      ŀ: "l",
    };
    const refFoldLatin = (input: string): string =>
      String(input ?? "")
        .replace(/[æÆœŒøØłŁßẞðÐþÞđĐıĦħĲĳĿŀ]/g, (ch) => nonNfdFold[ch] ?? ch)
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

    it("folds non-NFD Latin ligatures and stroked letters (lowercase and uppercase)", () => {
      expect(foldLatinForMatching("Lætitia")).toBe("laetitia");
      expect(foldLatinForMatching("Ægir")).toBe("aegir");
      expect(foldLatinForMatching("Cœur")).toBe("coeur");
      expect(foldLatinForMatching("Œdipe")).toBe("oedipe");
      expect(foldLatinForMatching("Søren")).toBe("soren");
      expect(foldLatinForMatching("Øyvind")).toBe("oyvind");
      expect(foldLatinForMatching("Łukasz")).toBe("lukasz");
      expect(foldLatinForMatching("Michał")).toBe("michal");
      expect(foldLatinForMatching("Weiß")).toBe("weiss");
      expect(foldLatinForMatching("WEIẞ")).toBe("weiss");
      expect(foldLatinForMatching("Þór")).toBe("thor");
      expect(foldLatinForMatching("þór")).toBe("thor");
      expect(foldLatinForMatching("Ðorđe")).toBe("dorde");
      expect(foldLatinForMatching("Đorđe")).toBe("dorde");
      expect(foldLatinForMatching("Guðrún")).toBe("gudrun");
      expect(foldLatinForMatching("Pınar")).toBe("pinar");
      expect(foldLatinForMatching("İrem")).toBe("irem");
      expect(foldLatinForMatching("Ħelena")).toBe("helena");
      expect(foldLatinForMatching("ħelena")).toBe("helena");
      expect(foldLatinForMatching("Ĳsbrand")).toBe("ijsbrand");
      expect(foldLatinForMatching("ĳsbrand")).toBe("ijsbrand");
      expect(foldLatinForMatching("Aŀex")).toBe("alex");
      expect(foldLatinForMatching("AĿex")).toBe("alex");

      expect(latinLettersOnly("Lætitia")).toBe("laetitia");
      expect(latinLettersOnly("Søren")).toBe("soren");
      expect(latinLettersOnly("Łukasz")).toBe("lukasz");
      expect(latinLettersOnly("Þór")).toBe("thor");
      expect(latinLettersOnly("Ðorđe")).toBe("dorde");
      expect(latinLettersOnly("Weiß")).toBe("weiss");
      expect(latinLettersOnly("Pınar")).toBe("pinar");
      expect(latinLettersOnly("Ħelena")).toBe("helena");
      expect(latinLettersOnly("Ĳsbrand")).toBe("ijsbrand");
      expect(latinLettersOnly("Aŀex")).toBe("alex");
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
        "Pınar",
        "İrem",
        "Ħelena",
        "Ĳsbrand",
        "Aŀex",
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
      expect(us.normalize("Ægir")).toBe("Aegir");
      expect(us.normalize("Straße")).toBe("Strasse");
      expect(us.normalize("Søren")).toBe("Soren");
      expect(us.normalize("Lætitia")).toBe("Laetitia");
      expect(us.normalize("Łukasz")).toBe("Lukasz");
      expect(us.normalize("Þór")).toBe("Thor");
      expect(us.normalize("Guðrún")).toBe("Gudrun");
      expect(us.normalize("Pınar")).toBe("Pinar");
      expect(us.normalize("İrem")).toBe("Irem");
      expect(us.normalize("Ħelena")).toBe("Helena");
      expect(us.normalize("Ĳsbrand")).toBe("Ijsbrand");
      expect(us.normalize("Aŀex")).toBe("Alex");
      expect(normalizeEnglishName("Søren")).toBe("Soren");
      expect(normalizeEnglishName("Pınar")).toBe("Pinar");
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
      expect(us.toDedupeKey("Søren")).toBe("soren");
      expect(us.toDedupeKey("Lætitia")).toBe("laetitia");
      expect(us.toDedupeKey("Pınar")).toBe("pinar");
      expect(us.toDedupeKey("Ħelena")).toBe("helena");
      expect(us.toDedupeKey("Ĳsbrand")).toBe("ijsbrand");
      expect(us.toDedupeKey("Aŀex")).toBe("alex");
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

      // Valid US SSA inputs with non-NFD Latin letters folded to ASCII
      const nonNfdUsNames = [
        "Ægir",
        "Straße",
        "Søren",
        "Lætitia",
        "Łukasz",
        "Þór",
        "Guðrún",
        "Pınar",
        "İrem",
        "Ħelena",
        "Ĳsbrand",
        "Aŀex",
      ];
      for (const name of nonNfdUsNames) {
        expect(us.isValid(name), `us.isValid("${name}")`).toBe(true);
        expect(us.hasInvalidChars(name), `us.hasInvalidChars("${name}")`).toBe(false);
        expect(isValidEnglishName(name), `isValidEnglishName("${name}")`).toBe(true);
        expect(hasInvalidEnglishChars(name), `hasInvalidEnglishChars("${name}")`).toBe(false);
      }

      // Invalid US SSA inputs: length bounds (including ligature expansion), digits, Hebrew, symbols, raw > 30
      expect(us.isValid("")).toBe(false);
      expect(us.isValid("   ")).toBe(false);
      expect(us.isValid("---")).toBe(false);
      expect(us.isValid("A")).toBe(false);
      expect(us.isValid("A".repeat(16))).toBe(false);
      // 15 codepoints with `æ` expands to 16 ASCII letters, exceeding US_MAX_NAME_LETTERS (15)
      expect(us.isValid(`Æ${"a".repeat(14)}`)).toBe(false);
      expect(isValidEnglishName(`Æ${"a".repeat(14)}`)).toBe(false);
      expect(us.isValid("Liam2")).toBe(false);
      expect(us.isValid("12345")).toBe(false);
      expect(us.isValid("דוד")).toBe(false);
      expect(us.isValid("Mary@Ann")).toBe(false);
      expect(us.isValid("<script>")).toBe(false);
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

    it("exposes script and policy metadata on IL and US normalizers", () => {
      const il = getCountryNormalizer("IL");
      expect(il.script).toBe("hebrew");
      expect(il.scriptLabels).toEqual({ en: "Hebrew", he: "בעברית" });
      expect(il.preservesSeparators).toBe(true);
      expect(il.allowedSeparators).toEqual([" ", "-", "'", '"']);
      expect(il.maxRawLength).toBe(30);
      expect(il.maxLetters).toBe(30);

      const us = getCountryNormalizer("US");
      expect(us.script).toBe("latin");
      expect(us.scriptLabels).toEqual({ en: "English", he: "באנגלית" });
      expect(us.preservesSeparators).toBe(false);
      expect(us.allowedSeparators).toEqual([" ", "-", "'"]);
      expect(us.maxRawLength).toBe(30);
      expect(us.maxLetters).toBe(15);
    });
  });

  describe("createLatinNormalizer (NFC-preserving European profile)", () => {
    const euLatin = createLatinNormalizer({
      country: "EU",
      canonicalMode: "nfc",
      preserveSeparators: true,
      minLetters: 2,
      maxLetters: 30,
      maxRawLength: 35,
      scriptLabels: { en: "Latin", he: "בלטינית" },
    });

    it("preserves Unicode NFC diacritics, hyphens, apostrophes, and spaces", () => {
      expect(euLatin.country).toBe("EU");
      expect(euLatin.script).toBe("latin");
      expect(euLatin.preservesSeparators).toBe(true);
      expect(euLatin.maxLetters).toBe(30);
      expect(euLatin.maxRawLength).toBe(35);

      expect(euLatin.normalize("Chloé")).toBe("Chloé");
      expect(euLatin.normalize("Chlo\u0065\u0301")).toBe("Chloé");
      expect(euLatin.normalize("José")).toBe("José");
      expect(euLatin.normalize("Íñigo")).toBe("Íñigo");
      expect(euLatin.normalize("Jean-Luc")).toBe("Jean-Luc");
      expect(euLatin.normalize("  Jean — Luc  ")).toBe("Jean-Luc");
      expect(euLatin.normalize("Marie-Antoinette")).toBe("Marie-Antoinette");
      expect(euLatin.normalize("Lætitia")).toBe("Lætitia");
      expect(euLatin.normalize("Søren")).toBe("Søren");
      expect(euLatin.normalize("Łukasz")).toBe("Łukasz");
      expect(euLatin.normalize("Þór")).toBe("Þór");
      expect(euLatin.normalize("Ðorđe")).toBe("Ðorđe");
      expect(euLatin.normalize("Weiß")).toBe("Weiß");
      expect(euLatin.normalize("Guðrún")).toBe("Guðrún");
      expect(euLatin.normalize("Pınar")).toBe("Pınar");
      expect(euLatin.normalize("Ħelena")).toBe("Ħelena");
      expect(euLatin.normalize("Ĳsbrand")).toBe("Ĳsbrand");
      expect(euLatin.normalize("Aŀex")).toBe("Aŀex");
    });

    it("folds diacritics and non-NFD letters deterministically for dedupe keys and lettersOnly", () => {
      expect(euLatin.toDedupeKey("Chloé")).toBe("chloe");
      expect(euLatin.toDedupeKey("Chloe")).toBe("chloe");
      expect(euLatin.toDedupeKey("José")).toBe("jose");
      expect(euLatin.toDedupeKey("Íñigo")).toBe("inigo");
      expect(euLatin.toDedupeKey("Jean-Luc")).toBe("jean-luc");
      expect(euLatin.toDedupeKey("Marie-Antoinette")).toBe("marie-antoinette");
      expect(euLatin.toDedupeKey("Lætitia")).toBe("laetitia");
      expect(euLatin.toDedupeKey("Søren")).toBe("soren");
      expect(euLatin.toDedupeKey("Łukasz")).toBe("lukasz");
      expect(euLatin.toDedupeKey("Þór")).toBe("thor");
      expect(euLatin.toDedupeKey("Ðorđe")).toBe("dorde");
      expect(euLatin.toDedupeKey("Weiß")).toBe("weiss");
      expect(euLatin.toDedupeKey("Guðrún")).toBe("gudrun");
      expect(euLatin.toDedupeKey("Pınar")).toBe("pinar");
      expect(euLatin.toDedupeKey("Ħelena")).toBe("helena");
      expect(euLatin.toDedupeKey("Ĳsbrand")).toBe("ijsbrand");
      expect(euLatin.toDedupeKey("Aŀex")).toBe("alex");

      expect(euLatin.lettersOnly("Marie-Antoinette")).toBe("marieantoinette");
      expect(euLatin.lettersOnly("Lætitia")).toBe("laetitia");
      expect(euLatin.lettersOnly("Þór")).toBe("thor");
      expect(euLatin.lettersOnly("Pınar")).toBe("pinar");
      expect(euLatin.lettersOnly("Ħelena")).toBe("helena");
      expect(euLatin.lettersOnly("Ĳsbrand")).toBe("ijsbrand");
      expect(euLatin.lettersOnly("Aŀex")).toBe("alex");
    });

    it("validates accented, compound (>15 letters), and non-NFD Latin names while rejecting invalid inputs", () => {
      const validNames = [
        "Chloé",
        "José",
        "Íñigo",
        "Jean-Luc",
        "Marie-Antoinette",
        "Jean-Baptiste-Marie",
        "Lætitia",
        "Søren",
        "Łukasz",
        "Þór",
        "Guðrún",
        "Ðorđe",
        "Weiß",
        "Pınar",
        "İrem",
        "Ħelena",
        "Ĳsbrand",
        "Aŀex",
        "O'Connor",
        "\u200EChloé\u200F",
      ];

      for (const name of validNames) {
        expect(euLatin.hasInvalidChars(name), `hasInvalidChars("${name}")`).toBe(false);
        expect(euLatin.isValid(name), `isValid("${name}")`).toBe(true);
      }

      const invalidNames = [
        "",
        "   ",
        "A",
        "-Jean",
        "Jean-",
        "Jean--Luc",
        "Jean' 'Luc",
        "Chloé2",
        "12345",
        "דוד",
        "Иван",
        "Chloé@fr",
        "Chloé\u0007",
        "Chloé😀",
        "A".repeat(31),
      ];

      for (const name of invalidNames) {
        expect(euLatin.isValid(name), `expected invalid: "${name}"`).toBe(false);
      }

      expect(euLatin.hasInvalidChars("Chloé2")).toBe(true);
      expect(euLatin.hasInvalidChars("דוד")).toBe(true);
      expect(euLatin.hasInvalidChars("Chloé\u0000")).toBe(true);
    });

    it("resolves multi-stage NFC exact -> space/hyphen exact -> folded fuzzy without premature fuzzyLookup", () => {
      const input = "Jean-Luc André";
      const exactEntries = new Map<string, string>([
        ["Jean-Luc André", "stage1-exact-nfc"],
        ["Jean-Luc-André", "stage2a-space-to-hyphen"],
        ["Jean Luc André", "stage2b-hyphen-to-space"],
      ]);
      const fuzzyEntries = new Map<string, string>([
        ["jean-luc andre", "stage3a-folded-exact"],
        ["jean-luc-andre", "stage3b-folded-space-to-hyphen"],
        ["jean luc andre", "stage3c-folded-hyphen-to-space"],
      ]);

      const fuzzySpy = vi.fn((variant: string) => fuzzyEntries.get(variant));

      // Stage 1: exact NFC hit
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe("stage1-exact-nfc");
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 2a: space-to-hyphen exact hit
      exactEntries.delete("Jean-Luc André");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage2a-space-to-hyphen",
      );
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 2b: hyphen-to-space exact hit
      exactEntries.delete("Jean-Luc-André");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage2b-hyphen-to-space",
      );
      expect(fuzzySpy).not.toHaveBeenCalled();

      // Stage 3a: folded fuzzy match
      exactEntries.delete("Jean Luc André");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage3a-folded-exact",
      );
      expect(fuzzySpy).toHaveBeenCalledTimes(1);

      // Stage 3b: folded space-to-hyphen fuzzy match
      fuzzyEntries.delete("jean-luc andre");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage3b-folded-space-to-hyphen",
      );

      // Stage 3c: folded hyphen-to-space fuzzy match
      fuzzyEntries.delete("jean-luc-andre");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBe(
        "stage3c-folded-hyphen-to-space",
      );

      // All stages miss
      fuzzyEntries.delete("jean luc andre");
      expect(euLatin.resolve(input, (v) => exactEntries.get(v), fuzzySpy)).toBeNull();

      // Non-NFD ligature fuzzy resolution
      const ligatureFuzzy = new Map([
        ["laetitia", "Lætitia"],
        ["soren", "Søren"],
        ["lukasz", "Łukasz"],
        ["thor", "Þór"],
        ["gudrun", "Guðrún"],
        ["dorde", "Ðorđe"],
        ["weiss", "Weiß"],
        ["pinar", "Pınar"],
        ["helena", "Ħelena"],
        ["ijsbrand", "Ĳsbrand"],
        ["alex", "Aŀex"],
      ]);
      expect(
        euLatin.resolve(
          "Lætitia",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Lætitia");
      expect(
        euLatin.resolve(
          "Þór",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Þór");
      expect(
        euLatin.resolve(
          "Weiß",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Weiß");
      expect(
        euLatin.resolve(
          "Pınar",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Pınar");
      expect(
        euLatin.resolve(
          "Ħelena",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Ħelena");
      expect(
        euLatin.resolve(
          "Ĳsbrand",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Ĳsbrand");
      expect(
        euLatin.resolve(
          "Aŀex",
          () => undefined,
          (v) => ligatureFuzzy.get(v),
        ),
      ).toBe("Aŀex");

      // Empty input and falsy non-nullish hits
      expect(euLatin.resolve("", () => "hit", fuzzySpy)).toBeNull();
      const numericFuzzySpy = vi.fn(() => 99);
      expect(euLatin.resolve("Chloé", () => 0, numericFuzzySpy)).toBe(0);
      expect(numericFuzzySpy).not.toHaveBeenCalled();
      expect(
        euLatin.resolve(
          "Chloé",
          () => undefined,
          () => "",
        ),
      ).toBe("");
    });

    it("resolves lowercase, uppercase, mixed-case, hyphenated, apostrophe, and diacritic GB/FR queries via segment Title-Case exactLookup without invoking fuzzyLookup", () => {
      const gb = getCountryNormalizer("GB");
      const fr = getCountryNormalizer("FR");

      const exactTable = new Map<string, string>([
        ["Oliver", "Oliver"],
        ["Amelia-Rose", "Amelia-Rose"],
        ["O'Brien", "O'Brien"],
        ["Anne Marie", "Anne Marie"],
        ["Chloé", "Chloé"],
        ["Jean-Luc", "Jean-Luc"],
        ["D'Angelo", "D'Angelo"],
        ["Éloïse", "Éloïse"],
        ["Lætitia", "Lætitia"],
      ]);

      const gbCases: readonly [string, string][] = [
        ["oliver", "Oliver"],
        ["OLIVER", "Oliver"],
        ["oLiVeR", "Oliver"],
        ["amelia-rose", "Amelia-Rose"],
        ["AMELIA-ROSE", "Amelia-Rose"],
        ["amelia rose", "Amelia-Rose"],
        ["o'brien", "O'Brien"],
        ["O'BRIEN", "O'Brien"],
        ["anne marie", "Anne Marie"],
        ["anne-marie", "Anne Marie"],
      ];

      for (const [raw, expected] of gbCases) {
        const fuzzySpy = vi.fn(() => "should-not-be-called");
        expect(
          gb.resolve(gb.normalize(raw), (v) => exactTable.get(v), fuzzySpy),
          `GB resolve("${raw}")`,
        ).toBe(expected);
        expect(fuzzySpy, `GB fuzzyLookup for "${raw}"`).not.toHaveBeenCalled();
      }

      const frCases: readonly [string, string][] = [
        ["chloé", "Chloé"],
        ["CHLOÉ", "Chloé"],
        ["cHlOé", "Chloé"],
        ["jean-luc", "Jean-Luc"],
        ["JEAN-LUC", "Jean-Luc"],
        ["jean luc", "Jean-Luc"],
        ["d'angelo", "D'Angelo"],
        ["D'ANGELO", "D'Angelo"],
        ["éloïse", "Éloïse"],
        ["ÉLOÏSE", "Éloïse"],
        ["lætitia", "Lætitia"],
        ["LÆTITIA", "Lætitia"],
      ];

      for (const [raw, expected] of frCases) {
        const fuzzySpy = vi.fn(() => "should-not-be-called");
        expect(
          fr.resolve(fr.normalize(raw), (v) => exactTable.get(v), fuzzySpy),
          `FR resolve("${raw}")`,
        ).toBe(expected);
        expect(fuzzySpy, `FR fuzzyLookup for "${raw}"`).not.toHaveBeenCalled();
      }
    });

    it("skips redundant exactLookup calls when input is already Title-Case and still falls back to fuzzyLookup for accent-stripped or ligature-folded queries", () => {
      const fr = getCountryNormalizer("FR");

      // Already Title-Case input should not repeat exactLookup with the same strings
      const exactSpy = vi.fn((_variant: string) => undefined);
      const fuzzySpy = vi.fn((_variant: string) => undefined);
      expect(fr.resolve("Jean-Luc", exactSpy, fuzzySpy)).toBeNull();
      expect(exactSpy.mock.calls.map(([v]) => v)).toEqual(["Jean-Luc", "Jean Luc"]);
      expect(fuzzySpy.mock.calls.map(([v]) => v)).toEqual(["jean-luc", "jean luc"]);

      // Exact NFC match takes precedence over Title-Case fallback
      const exactWithLower = new Map<string, string>([
        ["de-la", "exact-lower"],
        ["De-La", "title-case"],
      ]);
      expect(fr.resolve("de-la", (v) => exactWithLower.get(v), fuzzySpy)).toBe("exact-lower");

      // Accent-stripped and ligature-folded queries miss exact Title-Case and resolve via fuzzyLookup
      const exactOnlyAccented = new Map<string, string>([
        ["Chloé", "Chloé"],
        ["Lætitia", "Lætitia"],
      ]);
      const fuzzyMap = new Map<string, string>([
        ["chloe", "Chloé"],
        ["laetitia", "Lætitia"],
      ]);
      const accentFuzzySpy = vi.fn((v: string) => fuzzyMap.get(v));
      expect(fr.resolve("chloe", (v) => exactOnlyAccented.get(v), accentFuzzySpy)).toBe("Chloé");
      expect(accentFuzzySpy).toHaveBeenCalledWith("chloe");

      accentFuzzySpy.mockClear();
      expect(fr.resolve("laetitia", (v) => exactOnlyAccented.get(v), accentFuzzySpy)).toBe(
        "Lætitia",
      );
      expect(accentFuzzySpy).toHaveBeenCalledWith("laetitia");
    });
  });

  describe("invisible BiDi and zero-width format characters", () => {
    const ALL_INVISIBLE_MARKS = [
      ["ALM (U+061C)", "\u061C"],
      ["ZWSP (U+200B)", "\u200B"],
      ["ZWNJ (U+200C)", "\u200C"],
      ["ZWJ (U+200D)", "\u200D"],
      ["LRM (U+200E)", "\u200E"],
      ["RLM (U+200F)", "\u200F"],
      ["LRE (U+202A)", "\u202A"],
      ["RLE (U+202B)", "\u202B"],
      ["PDF (U+202C)", "\u202C"],
      ["LRO (U+202D)", "\u202D"],
      ["RLO (U+202E)", "\u202E"],
      ["WJ (U+2060)", "\u2060"],
      ["LRI (U+2066)", "\u2066"],
      ["RLI (U+2067)", "\u2067"],
      ["FSI (U+2068)", "\u2068"],
      ["PDI (U+2069)", "\u2069"],
      ["BOM (U+FEFF)", "\uFEFF"],
    ] as const;

    it("stripInvisibleBidiMarks removes all BiDi control and zero-width format marks", () => {
      for (const [label, mark] of ALL_INVISIBLE_MARKS) {
        expect(stripInvisibleBidiMarks(`${mark}דוד${mark}`), label).toBe("דוד");
        expect(stripInvisibleBidiMarks(`ד${mark}וד`), label).toBe("דוד");
        expect(stripInvisibleBidiMarks(`${mark}Alice${mark}`), label).toBe("Alice");
        expect(stripInvisibleBidiMarks(`Al${mark}ice`), label).toBe("Alice");
        expect(stripInvisibleBidiMarks(mark), label).toBe("");
      }
      expect(stripInvisibleBidiMarks("\uFEFF\u2066\u200Fדוד\u200E\u2069\u200B")).toBe("דוד");
    });

    it("accepts Hebrew names wrapped in or split by invisible BiDi/zero-width marks", () => {
      const il = getCountryNormalizer("IL");
      const samples = [
        "\u200Fדוד\u200F",
        "\u200Eדוד\u200E",
        "\u2067דוד\u2069",
        "\u2066דוד\u2069",
        "\u2068דוד\u2069",
        "ד\u200Bוד",
        "\uFEFFדוד",
        "\u061Cד\u2060וד\u202B\u202C",
        "\u200F  דוד  \u200E",
      ];

      for (const sample of samples) {
        expect(normalizeHebrewName(sample)).toBe("דוד");
        expect(hasInvalidHebrewChars(sample)).toBe(false);
        expect(isValidHebrewName(sample)).toBe(true);
        expect(il.normalize(sample)).toBe("דוד");
        expect(il.hasInvalidChars(sample)).toBe(false);
        expect(il.isValid(sample)).toBe(true);
      }

      // Preserves existing nikud, punctuation, and whitespace rules alongside BiDi marks
      expect(normalizeHebrewName("\u200F  דָּוִד  \u200E")).toBe("דוד");
      expect(isValidHebrewName("\u200F  דָּוִד  \u200E")).toBe(true);
      expect(normalizeHebrewName("\u200Fבת \u200B־\u200E שבע\u2069")).toBe("בת-שבע");
      expect(normalizeHebrewName("\u200Fבן \u200F ציון\u200E")).toBe("בן ציון");
      expect(isValidHebrewName(`\u200F${"א".repeat(30)}\u200E`)).toBe(true);
    });

    it("accepts English names wrapped in or split by invisible BiDi/zero-width marks", () => {
      const us = getCountryNormalizer("US");
      const samples = [
        "\u200FAlice\u200F",
        "\u200EAlice\u200E",
        "\u2066Alice\u2069",
        "\u2067Alice\u2069",
        "\u2068Alice\u2069",
        "Al\u200Bice",
        "\uFEFFAlice",
        "\u061CAl\u2060ice\u202A\u202C",
        "\u200E  Alice  \u200F",
      ];

      for (const sample of samples) {
        expect(normalizeEnglishName(sample)).toBe("Alice");
        expect(normalizeLatinName(sample)).toBe("Alice");
        expect(hasInvalidEnglishChars(sample)).toBe(false);
        expect(isValidEnglishName(sample)).toBe(true);
        expect(us.normalize(sample)).toBe("Alice");
        expect(us.hasInvalidChars(sample)).toBe(false);
        expect(us.isValid(sample)).toBe(true);
      }

      // Preserves diacritics, apostrophes, and hyphens alongside BiDi marks
      expect(normalizeEnglishName("\u200EJosé\u200F")).toBe("Jose");
      expect(normalizeEnglishName("\u2066Mary\u200B-\u200EAnn\u2069")).toBe("Maryann");
      expect(normalizeLatinName("\u200FMary \u200B—\u200E Ann\u2069")).toBe("Mary-Ann");
      // Invisible marks do not push a 30-char raw string over MAX_NAME_LENGTH
      expect(isValidEnglishName(`\u200EMary${" ".repeat(23)}Ann\u200F`)).toBe(true);
    });

    it("treats invisible-only inputs as empty and still rejects digits, emojis, and cross-script letters", () => {
      const invisibleOnly = "\u200F\u200E\u2066\u2069\u200B\uFEFF\u061C\u2060";
      expect(normalizeHebrewName(invisibleOnly)).toBe("");
      expect(normalizeEnglishName(invisibleOnly)).toBe("");
      expect(isValidHebrewName(invisibleOnly)).toBe(false);
      expect(isValidEnglishName(invisibleOnly)).toBe(false);

      // Visually invalid characters remain rejected even when wrapped in BiDi marks
      expect(hasInvalidHebrewChars("\u200Fדוד123\u200E")).toBe(true);
      expect(hasInvalidHebrewChars("\u200FDavid\u200E")).toBe(true);
      expect(hasInvalidHebrewChars("\u200Fדוד😀\u200E")).toBe(true);
      expect(isValidHebrewName("\u200Fדוד123\u200E")).toBe(false);
      expect(isValidHebrewName("\u200FDavid\u200E")).toBe(false);

      expect(hasInvalidEnglishChars("\u200EAlice2\u200F")).toBe(true);
      expect(hasInvalidEnglishChars("\u200Eדוד\u200F")).toBe(true);
      expect(hasInvalidEnglishChars("\u200EAlice😀\u200F")).toBe(true);
      expect(isValidEnglishName("\u200EAlice2\u200F")).toBe(false);
      expect(isValidEnglishName("\u200Eדוד\u200F")).toBe(false);
    });
  });
});
