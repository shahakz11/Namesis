import { describe, expect, it } from "vitest";
import { loadNameInsights, preloadNameInsights } from "@/data/nameInsights";
import rawInsights from "@/data/nameInsightsData.json";
import { NAMES_DB } from "@/data/namesDb";

describe("CBS Name Insights (lazy-loaded 1949-2024 dataset)", () => {
  it("loads accurate CBS demographic & trend insights for דוד, נועה, מוחמד, and unisex נועם", async () => {
    preloadNameInsights();

    const david = await loadNameInsights("דוד");
    expect(david).not.toBeNull();
    expect(david!.name).toBe("דוד");
    expect(david!.total).toBe(NAMES_DB["דוד"]);
    expect(david!.gender.male).toBeGreaterThan(90000);
    expect(david!.gender.female).toBeLessThan(100);
    expect(david!.sectors.jewish).toBeGreaterThan(90000);
    expect(david!.decades).toHaveLength(8);
    expect(david!.decades.map((d) => d.shortLabel)).toEqual([
      "50׳",
      "60׳",
      "70׳",
      "80׳",
      "90׳",
      "2000׳",
      "2010׳",
      "2020+",
    ]);
    expect(david!.decades[0]).toMatchObject({
      label: "שנות ה-50",
      shortLabel: "50׳",
      startYear: 1949,
      endYear: 1959,
    });
    expect(david!.decades[7]).toMatchObject({
      label: "2020–2024",
      shortLabel: "2020+",
      startYear: 2020,
      endYear: 2024,
    });
    expect(david!.peakYear).toBeGreaterThanOrEqual(1949);
    expect(david!.peakYear).toBeLessThanOrEqual(2024);
    expect(david!.peakYearCount).toBeGreaterThan(1000);

    const noa = await loadNameInsights("נועה");
    expect(noa).not.toBeNull();
    expect(noa!.total).toBe(NAMES_DB["נועה"]);
    expect(noa!.gender.female).toBeGreaterThan(50000);
    expect(noa!.gender.male).toBeLessThan(100);
    expect(noa!.sectors.jewish).toBeGreaterThan(50000);
    expect(noa!.peakYear).toBe(2009);
    expect(noa!.peakYearCount).toBeGreaterThan(2000);

    const mohammad = await loadNameInsights("מוחמד");
    expect(mohammad).not.toBeNull();
    expect(mohammad!.total).toBe(NAMES_DB["מוחמד"]);
    expect(mohammad!.gender.male).toBeGreaterThan(120000);
    expect(mohammad!.sectors.muslim).toBeGreaterThan(120000);
    expect(mohammad!.peakYear).toBe(2001);
    expect(mohammad!.peakYearCount).toBeGreaterThan(3000);

    const noam = await loadNameInsights("נועם");
    expect(noam).not.toBeNull();
    expect(noam!.total).toBe(NAMES_DB["נועם"]);
    expect(noam!.gender.male).toBeGreaterThan(10000);
    expect(noam!.gender.female).toBeGreaterThan(10000);
    expect(noam!.peakYear).toBe(2008);
  });

  it("normalizes nikud, maqaf/dashes, bidirectional space<->hyphen, and final letters", async () => {
    const batShevaSpaced = await loadNameInsights("בת שבע");
    const batShevaHyphen = await loadNameInsights("בת-שבע");
    const batShevaMaqaf = await loadNameInsights("בַּת־שֶׁבַע");

    expect(batShevaSpaced).not.toBeNull();
    expect(batShevaHyphen).toEqual(batShevaSpaced);
    expect(batShevaMaqaf).toEqual(batShevaSpaced);
    expect(batShevaSpaced!.total).toBe(NAMES_DB["בת שבע"]);

    // Final-letter lookup (e.g. "אברהמ" -> "אברהם")
    const avraham = await loadNameInsights("אברהם");
    const avrahamFuzzy = await loadNameInsights("אברהמ");
    expect(avraham).not.toBeNull();
    expect(avrahamFuzzy).toEqual(avraham);

    // Unknown and empty names return null
    expect(await loadNameInsights("שםשלאקייםבכלל")).toBeNull();
    expect(await loadNameInsights("   ")).toBeNull();
    expect(await loadNameInsights("")).toBeNull();
  });

  it("maintains strict mathematical consistency across all 19,734 CBS entries", () => {
    const entries = Object.entries(rawInsights as Record<string, number[]>);
    const dbKeys = Object.keys(NAMES_DB);
    expect(entries.length).toBe(dbKeys.length);

    let suppressedPeakCount = 0;

    for (const [name, row] of entries) {
      expect(row).toHaveLength(16);
      const [
        male = 0,
        female = 0,
        jewish = 0,
        muslim = 0,
        christian = 0,
        druze = 0,
        peakYearOr0 = 0,
        peakYearCount = 0,
      ] = row;

      const total = male + female;
      expect(total).toBe(NAMES_DB[name]);
      expect(jewish + muslim + christian + druze).toBe(total);

      if (peakYearOr0 === 0) {
        expect(peakYearCount).toBe(0);
        suppressedPeakCount += 1;
      } else {
        expect(peakYearOr0).toBeGreaterThanOrEqual(1949);
        expect(peakYearOr0).toBeLessThanOrEqual(2024);
        expect(peakYearCount).toBeGreaterThan(0);
      }

      for (let i = 8; i < 16; i += 1) {
        expect(row[i]).toBeGreaterThanOrEqual(0);
      }
    }

    // Rare names with < 5 births in every single year have CBS privacy-suppressed yearly cells
    expect(suppressedPeakCount).toBeGreaterThan(0);
  }, 15000);

  it("returns null peakYear and 0 peakYearCount for privacy-suppressed rare names", async () => {
    const suppressedEntry = Object.entries(rawInsights as Record<string, number[]>).find(
      ([, row]) => row[6] === 0,
    );
    expect(suppressedEntry).toBeDefined();

    const insights = await loadNameInsights(suppressedEntry![0]);
    expect(insights).not.toBeNull();
    expect(insights!.peakYear).toBeNull();
    expect(insights!.peakYearCount).toBe(0);
    expect(insights!.total).toBeGreaterThanOrEqual(5);
  });
});
