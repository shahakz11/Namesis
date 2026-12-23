import { describe, expect, it } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import {
  isValidHebrewName,
  lettersOnly,
  normalizeHebrewName,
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
});
