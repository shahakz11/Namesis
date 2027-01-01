// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  aggregateFrRecords,
  canonicalizeFrName,
  parseInseeCsv,
} from "../../scripts/build-fr-names.mjs";
import {
  aggregateUkRecords,
  canonicalizeUkName,
  parseNisraXlsxBuffer,
  parseNrsCsv,
  parseNrsZipBuffer,
} from "../../scripts/build-uk-names.mjs";
import {
  compressInsightsBrotli,
  createLatinHygieneValidator,
  deriveUnisexNames,
  foldLatinForKey,
  mergeClericalPlaceholders,
  packageFrontCodedBinary,
  SHARED_CLERICAL_PLACEHOLDERS,
  sortLexicographically,
  validateLatinNameToken,
  verifyFrontCodedBinary,
} from "../../scripts/lib/dataset-packager.mjs";
import { createNameDatabase } from "../engine/database";
import { decodeFrontCodedBinaryNames, decodeFrontCodedBinaryTable } from "./binaryNamesCodec";
import {
  FR_NAMES_DB_COUNT,
  FR_NAMES_DB_META,
  FR_PLACEHOLDER_NAMES,
  FR_UNISEX_NAMES,
  FR_UNISEX_NAMES_COUNT,
} from "./fr/namesMeta";
import { __resetNameInsightsForTests, loadNameInsights } from "./nameInsights";
import { getNameInsightsShardIndex } from "./nameInsightsShard";
import { loadNamesTable } from "./namesLoader";
import { __resetLoadedNamesDbForTests, getLoadedNamesTable } from "./namesStore";
import {
  UK_NAMES_DB_COUNT,
  UK_NAMES_DB_META,
  UK_PLACEHOLDER_NAMES,
  UK_UNISEX_NAMES,
  UK_UNISEX_NAMES_COUNT,
} from "./uk/namesMeta";

const REPO_ROOT = resolve(__dirname, "../..");

describe("shared dataset packager (scripts/lib/dataset-packager.mjs)", () => {
  it("packages and verifies NFCB v1 binary payloads deterministically and rejects corruption", () => {
    const counts = new Map<string, number>([
      ["Chloé", 167_330],
      ["Gabriel", 410_200],
      ["Léo", 125_400],
      ["Oliver", 190_333],
      ["Élodie", 92_150],
    ]);
    const sorted = sortLexicographically(Array.from(counts.keys()));
    const { binary } = packageFrontCodedBinary(sorted, counts);

    // Must round-trip cleanly through both the Node verifier and runtime decoder
    expect(() => verifyFrontCodedBinary(binary, sorted, counts)).not.toThrow();
    const decoded = decodeFrontCodedBinaryNames(binary);
    expect(Object.keys(decoded)).toEqual(sorted);
    for (const [name, count] of counts) {
      expect(decoded[name]).toBe(count);
    }

    // Corrupting a payload byte must fail deterministic verification
    const corrupted = new Uint8Array(binary);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    expect(() => verifyFrontCodedBinary(corrupted, sorted, counts)).toThrow();
  });

  it("re-encodes the shipped USA binary dataset byte-for-byte identically", () => {
    const usaBinPath = resolve(REPO_ROOT, "src/data/usa/namesDbData.bin");
    const shippedBytes = new Uint8Array(readFileSync(usaBinPath));
    const table = decodeFrontCodedBinaryTable(shippedBytes);
    const counts = new Map<string, number>();
    const names: string[] = [];
    for (let i = 0; i < table.names.length; i++) {
      const name = table.names[i]!;
      names.push(name);
      counts.set(name, table.counts[i]!);
    }

    const { binary: repackaged } = packageFrontCodedBinary(names, counts);
    expect(repackaged.byteLength).toBe(shippedBytes.byteLength);
    expect(Buffer.compare(Buffer.from(repackaged), Buffer.from(shippedBytes))).toBe(0);
  });

  it("derives unisex names deterministically and round-trips Brotli insights", () => {
    const sorted = ["Alex", "Oliver", "Tiny"];
    const filteredCounts = new Map<string, number>([
      ["Alex", 9500],
      ["Oliver", 190120],
      ["Tiny", 400],
    ]);
    const maleCounts = new Map<string, number>([
      ["Alex", 5000],
      ["Oliver", 190000],
      ["Tiny", 200],
    ]);
    const femaleCounts = new Map<string, number>([
      ["Alex", 4500],
      ["Oliver", 120],
      ["Tiny", 200],
    ]);
    const unisex = deriveUnisexNames(sorted, filteredCounts, maleCounts, femaleCounts);
    expect(unisex).toEqual(["Alex"]);

    const insights: Record<string, number[]> = {
      Alex: [5000, 4500, 2005, 800, 1000, 3000, 3500, 2000],
      Oliver: [190000, 120, 2015, 7000, 20000, 60000, 70000, 40120],
    };
    const compressed = compressInsightsBrotli(insights);
    const parsed = JSON.parse(brotliDecompressSync(compressed).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(parsed.Alex).toEqual(insights.Alex);
    expect(parsed.Oliver).toEqual(insights.Oliver);
  });

  it("enforces shared Latin hygiene rules while preserving valid names and per-country allowlists", () => {
    expect(foldLatinForKey("Bébé")).toBe("bebe");
    expect(foldLatinForKey("Garçon")).toBe("garcon");
    expect(foldLatinForKey("Lætitia")).toBe("laetitia");
    expect(SHARED_CLERICAL_PLACEHOLDERS).toContain("Twin");
    expect(SHARED_CLERICAL_PLACEHOLDERS).toContain("Other");
    expect(SHARED_CLERICAL_PLACEHOLDERS).toContain("Bébé");
    expect(SHARED_CLERICAL_PLACEHOLDERS).toContain("Baby");
    expect(SHARED_CLERICAL_PLACEHOLDERS).toContain("Boy");

    // Repeated characters (4+ consecutive rejected; 2-3 consecutive accepted)
    expect(validateLatinNameToken("Olivierxxxxxxxxxxxxx")).toEqual({
      valid: false,
      reason: "repeated_chars",
      folded: "olivierxxxxxxxxxxxxx",
    });
    expect(validateLatinNameToken("Aaaaron").valid).toBe(false);
    expect(validateLatinNameToken("Aaron").valid).toBe(true);
    expect(validateLatinNameToken("Hannah").valid).toBe(true);
    expect(validateLatinNameToken("Aaa").valid).toBe(true);

    // Standalone Roman numerals rejected; substrings inside real names accepted
    expect(validateLatinNameToken("Ii").reason).toBe("roman_numeral");
    expect(validateLatinNameToken("Iii").reason).toBe("roman_numeral");
    expect(validateLatinNameToken("IV").reason).toBe("roman_numeral");
    expect(validateLatinNameToken("Liv").valid).toBe(true);
    expect(validateLatinNameToken("Ivan").valid).toBe(true);

    // Spaced single-letter pairs rejected; compact names accepted
    expect(validateLatinNameToken("A J").reason).toBe("spaced_initial_pair");
    expect(validateLatinNameToken("C J").reason).toBe("spaced_initial_pair");
    expect(validateLatinNameToken("Aj").valid).toBe(true);
    expect(validateLatinNameToken("Cj").valid).toBe(true);
    expect(validateLatinNameToken("Li").valid).toBe(true);
    expect(validateLatinNameToken("Bo").valid).toBe(true);
    expect(validateLatinNameToken("Mary Jo").valid).toBe(true);

    // Bilingual clerical placeholders rejected unless explicitly allowlisted
    expect(validateLatinNameToken("Twin").reason).toBe("placeholder");
    expect(validateLatinNameToken("Other").reason).toBe("placeholder");
    expect(validateLatinNameToken("Bebe").reason).toBe("placeholder");
    expect(validateLatinNameToken("Bébé").reason).toBe("placeholder");
    expect(validateLatinNameToken("Baby").reason).toBe("placeholder");
    expect(validateLatinNameToken("Boy").reason).toBe("placeholder");
    expect(validateLatinNameToken("Bebe", { allowlist: ["Bebe"] }).valid).toBe(true);

    // ASCII-only placeholder merging folds diacritics and omits multi-word/hyphenated entries
    const asciiPlaceholders = mergeClericalPlaceholders(["Infantof"], { asciiOnly: true });
    expect(asciiPlaceholders).toContain("Bebe");
    expect(asciiPlaceholders).toContain("Other");
    expect(asciiPlaceholders).toContain("Infantof");
    expect(asciiPlaceholders).not.toContain("Not Stated");
    expect(asciiPlaceholders).not.toContain("Nouveau-Né");
  });
});

/**
 * Minimal pure-Node stored (method 0) ZIP archive builder for deterministic unit tests
 * of `parseNrsZipBuffer` and `parseNisraXlsxBuffer` without external dependencies.
 */
function buildStoredZipBuffer(files: ReadonlyArray<{ name: string; content: string }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const dataBuf = Buffer.from(file.content, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(0, 8); // compression method: stored
    localHeader.writeUInt32LE(dataBuf.length, 18); // compressed size
    localHeader.writeUInt32LE(dataBuf.length, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26); // file name length
    localHeader.writeUInt16LE(0, 28); // extra length
    localChunks.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory header signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(0, 10); // compression method: stored
    centralHeader.writeUInt32LE(dataBuf.length, 20); // compressed size
    centralHeader.writeUInt32LE(dataBuf.length, 24); // uncompressed size
    centralHeader.writeUInt16LE(nameBuf.length, 28); // file name length
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header
    centralChunks.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(files.length, 8); // entries on this disk
  eocd.writeUInt16LE(files.length, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12); // central directory size
  eocd.writeUInt32LE(offset, 16); // central directory offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

describe("UK unified dataset adapter (ONS + NRS + NISRA) & shipped assets (GB)", () => {
  it("parses NRS Scotland CSV and ZIP archives while filtering pre-1996 rows", () => {
    const nrsCsv = [
      "Year,Sex,Name,Number,Rank",
      "1974,Boy,Hamish,95,40",
      "1995,Girl,Eilidh,120,35",
      "1996,Girl,Eilidh,210,20",
      "2020,Boy,Hamish,180,30",
      "2025,Girl,Fiadh,75,55",
    ].join("\n");

    const parsedCsv = parseNrsCsv(nrsCsv);
    expect(parsedCsv).toEqual([
      { name: "Eilidh", sex: "F", year: 1996, count: 210 },
      { name: "Hamish", sex: "M", year: 2020, count: 180 },
      { name: "Fiadh", sex: "F", year: 2025, count: 75 },
    ]);

    const zipBuf = buildStoredZipBuffer([
      { name: "metadata.csv", content: "Content,Scotland baby names\n" },
      { name: "full-list-1974-2025.csv", content: nrsCsv },
    ]);
    expect(parseNrsZipBuffer(zipBuf)).toEqual(parsedCsv);
  });

  it("parses NISRA Northern Ireland XLSX Table 1 (Boys) and Table 2 (Girls) skipping redacted cells", () => {
    const sharedStrings = [
      "1997 Name",
      "Number of Babies",
      "Rank",
      "2025 Name",
      "Conor",
      "Caolan",
      "..",
      "Niamh",
      "Fiadh",
    ];
    const sharedStringsXml = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sharedStrings
      .map((s) => `<si><t>${s}</t></si>`)
      .join("")}</sst>`;
    const workbookXml = [
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
      `<sheets>`,
      `<sheet name="Contents" sheetId="1" r:id="rId1"/>`,
      `<sheet name="Table 1" sheetId="2" r:id="rId2"/>`,
      `<sheet name="Table 2" sheetId="3" r:id="rId3"/>`,
      `</sheets></workbook>`,
    ].join("");
    const relsXml = [
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>`,
      `<Relationship Id="rId2" Target="worksheets/sheet2.xml"/>`,
      `<Relationship Id="rId3" Target="worksheets/sheet3.xml"/>`,
      `</Relationships>`,
    ].join("");
    const boysSheetXml = [
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`,
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>1</v></c><c r="F1" t="s"><v>2</v></c></row>`,
      `<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>312</v></c><c r="C2"><v>4</v></c><c r="D2" t="s"><v>5</v></c><c r="E2"><v>18</v></c><c r="F2"><v>110</v></c></row>`,
      `<row r="3"><c r="A3" t="s"><v>5</v></c><c r="B3" t="s"><v>6</v></c><c r="C3"><v>999</v></c></row>`,
      `</sheetData></worksheet>`,
    ].join("");
    const girlsSheetXml = [
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`,
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>1</v></c><c r="F1" t="s"><v>2</v></c></row>`,
      `<row r="2"><c r="A2" t="s"><v>7</v></c><c r="B2"><v>190</v></c><c r="C2"><v>10</v></c><c r="D2" t="s"><v>8</v></c><c r="E2"><v>145</v></c><c r="F2"><v>1</v></c></row>`,
      `</sheetData></worksheet>`,
    ].join("");

    const xlsxBuf = buildStoredZipBuffer([
      { name: "xl/workbook.xml", content: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", content: relsXml },
      { name: "xl/sharedStrings.xml", content: sharedStringsXml },
      { name: "xl/worksheets/sheet1.xml", content: "<worksheet><sheetData/></worksheet>" },
      { name: "xl/worksheets/sheet2.xml", content: boysSheetXml },
      { name: "xl/worksheets/sheet3.xml", content: girlsSheetXml },
    ]);

    expect(parseNisraXlsxBuffer(xlsxBuf)).toEqual([
      { name: "Conor", sex: "M", year: 1997, count: 312 },
      { name: "Caolan", sex: "M", year: 2025, count: 18 },
      { name: "Niamh", sex: "F", year: 1997, count: 190 },
      { name: "Fiadh", sex: "F", year: 2025, count: 145 },
    ]);
  });

  it("aggregates multi-source UK records, filters placeholders & counts < 3, derives unisex, and builds 8-element insights tuples", () => {
    expect(canonicalizeUkName("  Oliver  ")).toBe("Oliver");
    expect(canonicalizeUkName("Amelia-Rose")).toBe("Amelia-Rose");

    const agg = aggregateUkRecords([
      // Placeholders & non-names
      { name: "Baby", sex: "M", year: 2020, count: 500 },
      { name: "A", sex: "F", year: 2020, count: 10 },
      { name: "A.J.", sex: "M", year: 2020, count: 15 },
      { name: "Abdul-", sex: "M", year: 2020, count: 12 },
      // Single-occurrence / below cumulative threshold (< 3) must be excluded
      { name: "RareOne", sex: "M", year: 2021, count: 1 },
      { name: "RareTwo", sex: "F", year: 2022, count: 2 },
      // Cross-nation sum reaching threshold (1 + 2 = 3) must be retained
      { name: "CrossNation", sex: "F", year: 2019, count: 1 },
      { name: "CrossNation", sex: "F", year: 2020, count: 2 },
      // Case/diacritic variants merged across ONS + NRS + NISRA
      { name: "Oliver", sex: "M", year: 2015, count: 6941 },
      { name: "OLIVER", sex: "M", year: 2015, count: 500 },
      { name: "Oliver", sex: "M", year: 2016, count: 6623 },
      { name: "Eilidh", sex: "F", year: 1998, count: 250 },
      { name: "Eilidh", sex: "F", year: 2005, count: 310 },
      // Unisex name across sources (>= 500 total, >= 10% each sex)
      { name: "Charlie", sex: "M", year: 2015, count: 4000 },
      { name: "Charlie", sex: "F", year: 2015, count: 900 },
    ]);

    expect(agg.filteredCounts.has("Baby")).toBe(false);
    expect(agg.filteredCounts.has("A")).toBe(false);
    expect(agg.filteredCounts.has("A.J.")).toBe(false);
    expect(agg.filteredCounts.has("Abdul-")).toBe(false);
    expect(agg.filteredCounts.has("RareOne")).toBe(false);
    expect(agg.filteredCounts.has("RareTwo")).toBe(false);
    expect(agg.filteredCounts.get("CrossNation")).toBe(3);
    expect(agg.excludedPlaceholders).toContain("Baby");
    expect(agg.excludedNonNames.length).toBeGreaterThanOrEqual(3);
    expect(agg.filteredCounts.get("Oliver")).toBe(14_064);
    expect(agg.filteredCounts.get("Eilidh")).toBe(560);
    expect(agg.unisexNames).toEqual(["Charlie"]);
    expect(agg.stats.minCount).toBe(3);

    // 8-element insights tuple: [male, female, peakYear, peakCount, d1996_1999, d2000s, d2010s, d2020_2025]
    expect(agg.insights.Oliver).toEqual([14_064, 0, 2015, 7441, 0, 0, 14_064, 0]);
    expect(agg.insights.Eilidh).toEqual([0, 560, 2005, 310, 250, 310, 0, 0]);
    expect(agg.insights.CrossNation).toEqual([0, 3, 2020, 2, 0, 0, 1, 2]);
  });

  it("ships valid unified UK (ONS + NRS + NISRA) binary DB, OGL v3.0 & Crown Copyright metadata, unisex set, and Brotli insights", () => {
    const ukBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/uk/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(ukBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(UK_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(39_385);
    expect(UK_NAMES_DB_META.totalBirths).toBeGreaterThan(18_058_309);
    expect(UK_NAMES_DB_META.license).toContain("OGL v3.0");
    expect(UK_NAMES_DB_META.license).toContain("Crown Copyright");
    expect(UK_NAMES_DB_META.source).toContain("Office for National Statistics");
    expect(UK_NAMES_DB_META.source).toContain("National Records of Scotland");
    expect(UK_NAMES_DB_META.source).toContain("Northern Ireland Statistics and Research Agency");
    expect(UK_NAMES_DB_META.minCount).toBeGreaterThanOrEqual(3);
    expect(UK_PLACEHOLDER_NAMES.has("Baby")).toBe(true);
    expect(UK_UNISEX_NAMES.size).toBe(UK_UNISEX_NAMES_COUNT);
    expect(UK_UNISEX_NAMES.size).toBeGreaterThan(50);

    // Excluded placeholders & hygiene-rejected tokens must not exist in shipped binary
    expect(decoded.Baby).toBeUndefined();
    expect(decoded.Twin).toBeUndefined();
    expect(decoded.Bebe).toBeUndefined();
    expect(decoded.Jack).toBeGreaterThan(200_000);
    expect(decoded.Oliver).toBeGreaterThan(165_000);
    expect(decoded.Olivia).toBeGreaterThan(130_000);

    const validateUk = createLatinHygieneValidator({ extraPlaceholders: UK_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateUk(name).valid, `UK bundled name failed hygiene: "${name}"`).toBe(true);
    }
    // Scottish and Northern Irish names present with combined UK totals
    expect(decoded.Eilidh).toBeGreaterThan(5_000);
    expect(decoded.Struan).toBeGreaterThan(1_000);
    expect(decoded.Caolan).toBeGreaterThan(1_500);
    expect(decoded.Fiadh).toBeGreaterThan(2_000);

    // Verify UK NameDatabase lookup
    const ukDb = createNameDatabase(decoded, { country: "GB" });
    expect(ukDb.lookup("oliver")).toEqual({
      found: true,
      canonical: "Oliver",
      count: decoded.Oliver,
      source: "local_db",
    });
    expect(ukDb.lookup("eilidh")).toEqual({
      found: true,
      canonical: "Eilidh",
      count: decoded.Eilidh,
      source: "local_db",
    });

    // Verify UK Brotli insights payload (4 decade buckets: 1996-1999, 2000s, 2010s, 2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/uk/nameInsightsData.json.br"));
    const insights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(insights.Oliver).toBeDefined();
    expect(insights.Oliver).toHaveLength(8);
    expect(Object.keys(insights).length).toBe(UK_NAMES_DB_COUNT);
    expect(insights.Twin).toBeUndefined();
    expect(insights.Bebe).toBeUndefined();
    expect(insights.Eilidh).toBeDefined();
    expect(insights.Eilidh).toHaveLength(8);
    expect(insights.Caolan).toBeDefined();
    expect(insights.Caolan).toHaveLength(8);
  });
});

describe("France INSEE dataset adapter, UTF-8 NFC & diacritic matching (FR)", () => {
  it("filters INSEE placeholders (_PRENOMS_RARES, etc.) and parses both 2025 and classic CSV schemas", () => {
    expect(canonicalizeFrName("CHLOÉ")).toBe("Chloé");
    expect(canonicalizeFrName("JEAN-LUC")).toBe("Jean-Luc");
    expect(canonicalizeFrName("Chloe\u0301")).toBe("Chloé"); // NFD -> NFC

    // 2025 INSEE schema (sexe;prenom;periode;valeur;rang)
    const csv2025 = [
      "sexe;prenom;periode;valeur;rang",
      "2;CHLOÉ;2010;4200;5",
      "2;CHLOE;2010;150;120",
      "1;_PRENOMS_RARES;2010;99999;0",
      "2;CHLOÉ;XXXX;10;0",
    ].join("\n");
    const parsed2025 = parseInseeCsv(csv2025);
    expect(parsed2025).toHaveLength(4);
    expect(parsed2025[0]).toEqual({ name: "CHLOÉ", sex: "F", year: 2010, count: 4200 });
    expect(parsed2025[3]?.year).toBeNull();

    // Classic INSEE schema (sexe;preusuel;annais;nombre)
    const csvClassic = [
      "sexe;preusuel;annais;nombre",
      "1;LÉO;2020;3500",
      "1;LEO;2020;400",
      "2;_PRENOMS_RARES;2020;12000",
    ].join("\n");
    const parsedClassic = parseInseeCsv(csvClassic);
    expect(parsedClassic).toHaveLength(3);

    const agg = aggregateFrRecords([...parsed2025, ...parsedClassic]);
    expect(agg.filteredCounts.has("_PRENOMS_RARES")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("_PRENOMS_RARES");
    // Diacritic variants merge deterministically under the highest-frequency canonical UTF-8 NFC form
    expect(agg.filteredCounts.get("Chloé")).toBe(4360);
    expect(agg.filteredCounts.has("Chloe")).toBe(false);
    expect(agg.filteredCounts.get("Léo")).toBe(3900);
    expect(agg.filteredCounts.has("Leo")).toBe(false);
  });

  it("ships valid France INSEE binary DB, Licence Ouverte v2.0 metadata, and supports diacritic-insensitive lookup with canonical UTF-8 display", async () => {
    const frBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/fr/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(frBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(FR_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(35_000);
    expect(FR_NAMES_DB_META.license).toContain("Licence Ouverte v2.0");
    expect(FR_NAMES_DB_META.source).toContain("INSEE");
    expect(FR_PLACEHOLDER_NAMES.has("_PRENOMS_RARES")).toBe(true);
    expect(FR_UNISEX_NAMES.size).toBe(FR_UNISEX_NAMES_COUNT);
    expect(FR_UNISEX_NAMES.size).toBeGreaterThan(50);

    // Placeholders excluded (French + English shared clerical placeholders)
    expect(decoded._PRENOMS_RARES).toBeUndefined();
    expect(decoded.Baby).toBeUndefined();
    expect(decoded.Boy).toBeUndefined();
    expect(decoded.Malé).toBeUndefined();
    expect(decoded.Chloé).toBeGreaterThan(100_000);

    const validateFr = createLatinHygieneValidator({ extraPlaceholders: FR_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateFr(name).valid, `FR bundled name failed hygiene: "${name}"`).toBe(true);
    }

    // Deterministic diacritic-insensitive lookup in NameDatabase -> canonical UTF-8 NFC display
    const frDb = createNameDatabase(decoded, { country: "FR" });
    const expected = { found: true, canonical: "Chloé", count: decoded.Chloé, source: "local_db" };
    expect(frDb.lookup("Chloé")).toEqual(expected);
    expect(frDb.lookup("Chloe")).toEqual(expected);
    expect(frDb.lookup("chloe")).toEqual(expected);
    expect(frDb.lookup("CHLOÉ")).toEqual(expected);
    expect(frDb.lookup("Chloe\u0301")).toEqual(expected); // NFD decomposed acute accent

    // Verify sharded Name Insights diacritic-insensitive lookup resolves "Chloe" -> "Chloé"
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/fr/nameInsightsData.json.br"));
    const allFrInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allFrInsights.Chloé).toBeDefined();
    expect(allFrInsights.Chloé).toHaveLength(17); // 4 header fields + 13 decades (1900s..2020-2025)
    expect(Object.keys(allFrInsights).length).toBe(FR_NAMES_DB_COUNT);
    expect(allFrInsights.Baby).toBeUndefined();
    expect(allFrInsights.Boy).toBeUndefined();

    const chloeShardIndex = getNameInsightsShardIndex("Chloe", "FR");
    expect(chloeShardIndex).toBe(getNameInsightsShardIndex("Chloé", "FR"));

    __resetNameInsightsForTests(async (shardIndex, _url, country) => {
      if (country === "FR" && shardIndex === chloeShardIndex) {
        return { Chloé: allFrInsights.Chloé! };
      }
      return {} as Record<string, readonly number[]>;
    });

    try {
      const insight = await loadNameInsights("Chloe", "FR");
      expect(insight).not.toBeNull();
      expect(insight?.name).toBe("Chloé");
      expect(insight?.total).toBe(
        (allFrInsights.Chloé?.[0] ?? 0) + (allFrInsights.Chloé?.[1] ?? 0),
      );
      expect(insight?.decades).toHaveLength(13);
    } finally {
      __resetNameInsightsForTests();
    }
  });
});

describe("lazy loader isolation for GB and FR", () => {
  it("loads GB and FR tables lazily without cross-populating other countries", async () => {
    __resetLoadedNamesDbForTests();
    expect(getLoadedNamesTable("GB")).toBeNull();
    expect(getLoadedNamesTable("FR")).toBeNull();

    const gbTable = await loadNamesTable("GB");
    expect(gbTable.names.length).toBe(UK_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("GB")).toBe(gbTable);
    expect(getLoadedNamesTable("FR")).toBeNull();

    const frTable = await loadNamesTable("FR");
    expect(frTable.names.length).toBe(FR_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("FR")).toBe(frTable);

    __resetLoadedNamesDbForTests();
  });
});
