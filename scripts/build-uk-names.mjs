#!/usr/bin/env node
/**
 * Reproducible United Kingdom (ONS + NRS + NISRA) baby names dataset builder for Namesis.
 *
 * Thin UK source adapter delegating ZIP reading, front-coding, NFCB v1 binary
 * encoding, round-trip verification, unisex derivation, Brotli insights compression,
 * and metadata rendering to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official United Kingdom baby first-names sources across 1996–2025:
 *   - Office for National Statistics (ONS) — England & Wales (1996–2025, `babynames1996to2025.xlsx`)
 *   - National Records of Scotland (NRS) — Scotland (1974–2025 archive filtered to 1996–2025)
 *   - Northern Ireland Statistics and Research Agency (NISRA) — Northern Ireland (1997–2025, `Full_Name_List_NI_97_25.xlsx`)
 *
 * Excludes non-name rows and placeholder tokens, merges case/diacritic variants under
 * their dominant canonical spelling, enforces a consistent cumulative `count >= 3`
 * threshold across combined UK records, aggregates male + female counts, and emits:
 *   - `src/data/uk/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/uk/namesMeta.ts`: counts, attribution, OGL v3.0 / Crown Copyright license, and unisex re-exports
 *   - `src/data/ukUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/uk/nameInsightsData.json.br`: Brotli-compressed demographic insights
 *
 * Sources:
 *   - ONS: https://www.ons.gov.uk/peoplepopulationandcommunity/birthsdeathsandmarriages/livebirths/datasets/babynamesinenglandandwalesfrom1996
 *   - NRS: https://www.nrscotland.gov.uk/publications/babies-first-names-2025/
 *   - NISRA: https://www.nisra.gov.uk/publications/baby-names-2025
 * License: Open Government Licence v3.0 (OGL v3.0) & Crown Copyright
 *
 * Usage:
 *   node scripts/build-uk-names.mjs \
 *     --ons /path/to/babynames1996to2025.xlsx \
 *     --nrs /path/to/all-names-given-to-babies-between-1974-to-2025.zip \
 *     --nisra /path/to/Full_Name_List_NI_97_25.xlsx
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressInsightsBrotli,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  deriveUnisexNames,
  packageFrontCodedBinary,
  readZipEntries,
  renderNamesMetaTs,
  renderUnisexNamesTs,
  sortLexicographically,
  writeOutputFile,
} from "./lib/dataset-packager.mjs";

export const UK_SOURCE_NAME =
  "Office for National Statistics (ONS), National Records of Scotland (NRS), and Northern Ireland Statistics and Research Agency (NISRA)";
export const UK_SOURCE_LABEL =
  "Office for National Statistics (ONS — England & Wales, 1996–2025), National Records of Scotland (NRS — Scotland, 1996–2025), and Northern Ireland Statistics and Research Agency (NISRA — Northern Ireland, 1997–2025)";
export const UK_SOURCE_URL =
  "https://www.ons.gov.uk/peoplepopulationandcommunity/birthsdeathsandmarriages/livebirths/datasets/babynamesinenglandandwalesfrom1996";
export const UK_NRS_SOURCE_URL =
  "https://www.nrscotland.gov.uk/publications/babies-first-names-2025/";
export const UK_NISRA_SOURCE_URL = "https://www.nisra.gov.uk/publications/baby-names-2025";
export const UK_LICENSE = "Open Government Licence v3.0 (OGL v3.0) & Crown Copyright";

// Backward-compatible aliases for existing imports
export const UK_ONS_SOURCE_NAME = UK_SOURCE_NAME;
export const UK_ONS_SOURCE_LABEL = UK_SOURCE_LABEL;
export const UK_ONS_SOURCE_URL = UK_SOURCE_URL;
export const UK_ONS_LICENSE = UK_LICENSE;

export const UK_MIN_YEAR = 1996;
export const UK_MAX_YEAR = 2025;
export const UK_MIN_CUMULATIVE_COUNT = 3;

export const UK_PLACEHOLDER_LIST = Object.freeze([
  "Anon",
  "Baby",
  "Babyboy",
  "Babygirl",
  "Boy",
  "Child",
  "Childnotnamed",
  "Female",
  "Fnu",
  "Girl",
  "Infant",
  "Infantboy",
  "Infantfemale",
  "Infantgirl",
  "Infantmale",
  "Male",
  "Newborn",
  "Noname",
  "Notnamed",
  "Unborn",
  "Unk",
  "Unknown",
  "Unnamed",
]);

const UK_PLACEHOLDER_SET = new Set(UK_PLACEHOLDER_LIST.map((name) => name.toLowerCase()));
const COMBINING_MARKS_REGEX = /[\u0300-\u036f]/g;
const LATIN_DASH_REGEX = /[־‐‑‒–—―]/g;
const LATIN_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const VALID_FOLDED_NAME_REGEX = /^[A-Za-z]+(?:[ \-'][A-Za-z]+)*$/;
const NON_NFD_FOLD_MAP = Object.freeze({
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
});

// 1996-2025 UK unisex criteria: >= 500 total births and >= 10% share in each sex
const UK_UNISEX_MIN_TOTAL = 500;
const UK_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const UK_DECADE_COUNT = 4; // 1996-1999, 2000s, 2010s, 2020-2025

function foldLatinForKey(input) {
  let preFolded = "";
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    preFolded += NON_NFD_FOLD_MAP[ch] ?? ch;
  }
  return preFolded.normalize("NFD").replace(COMBINING_MARKS_REGEX, "").toLowerCase();
}

/**
 * Normalizes and validates a raw UK baby name, returning `""` for non-name rows
 * (single-letter initials, punctuated abbreviations like `A.J.`, or invalid tokens).
 */
export function canonicalizeUkName(rawName) {
  const cleaned = String(rawName ?? "")
    .normalize("NFC")
    .trim()
    .replace(LATIN_DASH_REGEX, "-")
    .replace(LATIN_APOSTROPHE_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");

  if (!cleaned || cleaned.length > 30) {
    return "";
  }

  const folded = foldLatinForKey(cleaned);
  if (!VALID_FOLDED_NAME_REGEX.test(folded)) {
    return "";
  }
  const letters = folded.replace(/[^a-z]/g, "");
  if (letters.length < 2) {
    return "";
  }

  return cleaned;
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
  });
}

function colRefToIndex(cellRef) {
  let idx = 0;
  for (let i = 0; i < cellRef.length; i += 1) {
    const code = cellRef.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else {
      break;
    }
  }
  return idx - 1;
}

function parseSharedStrings(xmlText) {
  const strings = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  for (const siMatch of xmlText.matchAll(siRegex)) {
    let combined = "";
    for (const tMatch of siMatch[1].matchAll(tRegex)) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function parseWorksheetRows(xmlText, sharedStrings) {
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
  const rAttrRegex = /\br="([A-Z]+)\d+"/;
  const tAttrRegex = /\bt="([^"]+)"/;
  const vTagRegex = /<v>([\s\S]*?)<\/v>/;
  const tTagRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;

  for (const rowMatch of xmlText.matchAll(rowRegex)) {
    const rowValues = [];
    for (const cellMatch of rowMatch[1].matchAll(cellRegex)) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const rMatch = rAttrRegex.exec(attrs);
      const colIdx = rMatch ? colRefToIndex(rMatch[1]) : rowValues.length;
      const tMatch = tAttrRegex.exec(attrs);
      const cellType = tMatch ? tMatch[1] : "";

      let value = "";
      if (cellType === "s") {
        const vMatch = vTagRegex.exec(body);
        if (vMatch) {
          value = sharedStrings[Number.parseInt(vMatch[1], 10)] ?? "";
        }
      } else if (cellType === "inlineStr") {
        for (const tm of body.matchAll(tTagRegex)) {
          value += decodeXmlEntities(tm[1]);
        }
      } else {
        const vMatch = vTagRegex.exec(body);
        if (vMatch) {
          value = decodeXmlEntities(vMatch[1]);
        }
      }
      rowValues[colIdx] = value;
    }
    if (rowValues.length > 0) {
      rows.push(rowValues);
    }
  }
  return rows;
}

function readXlsxWorkbook(xlsxBuffer, label) {
  const entries = readZipEntries(xlsxBuffer);
  const byName = new Map(entries.map((e) => [e.fileName, e.data]));

  const workbookXml = byName.get("xl/workbook.xml")?.toString("utf8");
  const relsXml = byName.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!workbookXml || !relsXml) {
    throw new Error(`Invalid ${label} XLSX workbook: missing xl/workbook.xml or relationships`);
  }

  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = m[1];
    const idMatch = /\bId="([^"]+)"/.exec(attrs);
    const targetMatch = /\bTarget="([^"]+)"/.exec(attrs);
    if (idMatch && targetMatch) {
      relMap.set(idMatch[1], targetMatch[1]);
    }
  }

  const sharedStringsXml = byName.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];

  const sheets = [];
  for (const m of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const attrs = m[1];
    const nameMatch = /\bname="([^"]+)"/.exec(attrs);
    const relIdMatch = /\br:id="([^"]+)"/.exec(attrs);
    if (!nameMatch || !relIdMatch) continue;
    const relTarget = relMap.get(relIdMatch[1]);
    if (!relTarget) continue;
    const sheetPath = relTarget.startsWith("xl/")
      ? relTarget
      : `xl/${relTarget.replace(/^\/+/, "")}`;
    sheets.push({
      sheetName: decodeXmlEntities(nameMatch[1]),
      sheetPath,
    });
  }

  return { byName, sharedStrings, sheets };
}

function parsePositiveIntegerCount(rawVal) {
  const trimmed = String(rawVal ?? "").trim();
  if (!trimmed || trimmed === "[x]" || trimmed === ":" || trimmed === ".." || trimmed === "-") {
    return null;
  }
  const normalized = trimmed.replace(/,/g, "");
  if (!/^\d+$/.test(normalized)) {
    return null;
  }
  const parsed = Number.parseInt(normalized, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

/**
 * Extracts annual `{ name, sex, year, count }` records from an official ONS `.xlsx` buffer.
 */
export function parseOnsXlsxBuffer(xlsxBuffer, options = {}) {
  const minYear = options.minYear ?? UK_MIN_YEAR;
  const maxYear = options.maxYear ?? UK_MAX_YEAR;
  const { byName, sharedStrings, sheets } = readXlsxWorkbook(xlsxBuffer, "ONS");

  const targetSheets = sheets
    .filter((s) => s.sheetName === "Table_1" || s.sheetName === "Table_2")
    .map((s) => ({
      ...s,
      sex: s.sheetName === "Table_1" ? "F" : "M",
    }));

  if (targetSheets.length === 0) {
    throw new Error("No Table_1 / Table_2 sheets found in ONS XLSX workbook");
  }

  const records = [];
  for (const sheet of targetSheets) {
    const sheetData = byName.get(sheet.sheetPath)?.toString("utf8");
    if (!sheetData) {
      throw new Error(`Missing worksheet XML for ${sheet.sheetName} (${sheet.sheetPath})`);
    }
    const rows = parseWorksheetRows(sheetData, sharedStrings);
    const headerRowIndex = rows.findIndex(
      (r) =>
        String(r[0] ?? "")
          .trim()
          .toLowerCase() === "name",
    );
    if (headerRowIndex === -1) {
      throw new Error(`Missing header row with "Name" column in ${sheet.sheetName}`);
    }

    const headerRow = rows[headerRowIndex];
    const yearCountCols = [];
    for (let col = 1; col < headerRow.length; col += 1) {
      const headerText = String(headerRow[col] ?? "").trim();
      const match = /^(\d{4})\s+Count$/i.exec(headerText);
      if (match) {
        const year = Number.parseInt(match[1], 10);
        if (year >= minYear && year <= maxYear) {
          yearCountCols.push({ year, col });
        }
      }
    }

    if (yearCountCols.length === 0) {
      throw new Error(`No "YYYY Count" columns found in ${sheet.sheetName}`);
    }

    for (let r = headerRowIndex + 1; r < rows.length; r += 1) {
      const row = rows[r];
      const rawName = String(row[0] ?? "").trim();
      if (!rawName) continue;

      for (const { year, col } of yearCountCols) {
        const count = parsePositiveIntegerCount(row[col]);
        if (count === null || count < 3) continue;
        records.push({ name: rawName, sex: sheet.sex, year, count });
      }
    }
  }

  return records;
}

function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function normalizeNrsSex(rawSex) {
  const value = String(rawSex ?? "")
    .trim()
    .toLowerCase();
  if (value === "boy" || value === "boys" || value === "m" || value === "male") return "M";
  if (value === "girl" || value === "girls" || value === "f" || value === "female") return "F";
  return "";
}

/**
 * Extracts annual `{ name, sex, year, count }` records from an official NRS Scotland
 * CSV text (`Year,Sex,Name,Number,Rank`), filtered to `[minYear, maxYear]` (default 1996–2025).
 */
export function parseNrsCsv(csvText, options = {}) {
  const minYear = options.minYear ?? UK_MIN_YEAR;
  const maxYear = options.maxYear ?? UK_MAX_YEAR;
  const cleanedText = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = cleanedText.split(/\r?\n/);

  let headerIndex = -1;
  let yearCol = -1;
  let sexCol = -1;
  let nameCol = -1;
  let countCol = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const cols = parseCsvLine(trimmed).map((c) => c.trim().toLowerCase());
    const yIdx = cols.indexOf("year");
    const sIdx = cols.indexOf("sex");
    const nIdx = cols.indexOf("name");
    const cIdx = cols.findIndex((c) => c === "number" || c === "count");
    if (yIdx !== -1 && sIdx !== -1 && nIdx !== -1 && cIdx !== -1) {
      headerIndex = i;
      yearCol = yIdx;
      sexCol = sIdx;
      nameCol = nIdx;
      countCol = cIdx;
      break;
    }
  }

  if (headerIndex === -1) {
    throw new Error('Invalid NRS CSV: missing header row with "Year,Sex,Name,Number" columns');
  }

  const records = [];
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const fields = parseCsvLine(line);
    const year = Number.parseInt(String(fields[yearCol] ?? "").trim(), 10);
    if (!Number.isInteger(year) || year < minYear || year > maxYear) continue;

    const sex = normalizeNrsSex(fields[sexCol]);
    if (!sex) continue;

    const name = String(fields[nameCol] ?? "").trim();
    if (!name) continue;

    const count = parsePositiveIntegerCount(fields[countCol]);
    if (count === null) continue;

    records.push({ name, sex, year, count });
  }

  return records;
}

/**
 * Extracts annual `{ name, sex, year, count }` records from an official NRS Scotland
 * ZIP archive (`all-names-given-to-babies-between-1974-to-2025.zip`), filtered to 1996–2025.
 */
export function parseNrsZipBuffer(zipBuffer, options = {}) {
  const entries = readZipEntries(zipBuffer, (fileName) => {
    const lower = fileName.toLowerCase();
    return lower.endsWith(".csv") && !lower.includes("metadata") && !lower.startsWith("__macosx/");
  });

  if (entries.length === 0) {
    throw new Error("No data CSV entry found in NRS ZIP archive");
  }

  const records = [];
  for (const entry of entries) {
    for (const rec of parseNrsCsv(entry.data.toString("utf8"), options)) {
      records.push(rec);
    }
  }
  return records;
}

/**
 * Extracts annual `{ name, sex, year, count }` records from an official NISRA Northern Ireland
 * `.xlsx` workbook (`Full_Name_List_NI_97_25.xlsx`).
 *
 * `Table 1` holds Boys (`M`) and `Table 2` holds Girls (`F`), each organized as horizontal
 * 3-column year blocks (`YYYY Name`, `Number of Babies`, `Rank`). Redacted `".."` cells
 * are skipped.
 */
export function parseNisraXlsxBuffer(xlsxBuffer, options = {}) {
  const minYear = options.minYear ?? UK_MIN_YEAR;
  const maxYear = options.maxYear ?? UK_MAX_YEAR;
  const { byName, sharedStrings, sheets } = readXlsxWorkbook(xlsxBuffer, "NISRA");

  const targetSheets = sheets
    .filter((s) => s.sheetName === "Table 1" || s.sheetName === "Table 2")
    .map((s) => ({
      ...s,
      sex: s.sheetName === "Table 1" ? "M" : "F",
    }));

  if (targetSheets.length === 0) {
    throw new Error('No "Table 1" / "Table 2" sheets found in NISRA XLSX workbook');
  }

  const records = [];
  for (const sheet of targetSheets) {
    const sheetData = byName.get(sheet.sheetPath)?.toString("utf8");
    if (!sheetData) {
      throw new Error(`Missing worksheet XML for ${sheet.sheetName} (${sheet.sheetPath})`);
    }
    const rows = parseWorksheetRows(sheetData, sharedStrings);
    const headerRowIndex = rows.findIndex((r) =>
      r.some((cell) => /^\d{4}\s+Name$/i.test(String(cell ?? "").trim())),
    );
    if (headerRowIndex === -1) {
      throw new Error(`Missing header row with "YYYY Name" columns in NISRA ${sheet.sheetName}`);
    }

    const headerRow = rows[headerRowIndex];
    const yearBlocks = [];
    for (let col = 0; col < headerRow.length; col += 1) {
      const headerText = String(headerRow[col] ?? "").trim();
      const match = /^(\d{4})\s+Name$/i.exec(headerText);
      if (match) {
        const year = Number.parseInt(match[1], 10);
        if (year >= minYear && year <= maxYear) {
          yearBlocks.push({
            year,
            nameCol: col,
            countCol: col + 1,
          });
        }
      }
    }

    if (yearBlocks.length === 0) {
      throw new Error(`No "YYYY Name" year blocks found in NISRA ${sheet.sheetName}`);
    }

    for (let r = headerRowIndex + 1; r < rows.length; r += 1) {
      const row = rows[r];
      for (const { year, nameCol, countCol } of yearBlocks) {
        const rawName = String(row[nameCol] ?? "").trim();
        if (!rawName) continue;
        const count = parsePositiveIntegerCount(row[countCol]);
        if (count === null) continue;
        records.push({ name: rawName, sex: sheet.sex, year, count });
      }
    }
  }

  return records;
}

function getUkDecadeIndex(year) {
  if (year < 2000) return 0; // 1996-1999
  if (year < 2010) return 1; // 2000s
  if (year < 2020) return 2; // 2010s
  return 3; // 2020-2025
}

/**
 * Aggregates UK records (ONS + NRS + NISRA) across years and sexes, filters non-name rows
 * and placeholders, merges case/diacritic variants under their dominant canonical spelling,
 * enforces the cumulative minimum count threshold (`count >= 3`), and builds packed
 * 8-integer insights tuples:
 * `[male, female, peakYear, peakCount, d1996_1999, d2000s, d2010s, d2020_2025]`.
 */
export function aggregateUkRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No UK records provided");
  }

  const groups = new Map();
  const excludedNonNames = new Set();
  const excludedPlaceholders = new Set();
  let minYear = Infinity;
  let maxYear = -Infinity;
  let totalRawBirths = 0;

  for (const rec of records) {
    const rawName = String(rec.name ?? "").trim();
    const sex = String(rec.sex ?? "")
      .trim()
      .toUpperCase();
    const year = Number(rec.year);
    const count = Number(rec.count);

    if (
      (sex !== "M" && sex !== "F") ||
      !Number.isInteger(year) ||
      !Number.isInteger(count) ||
      count < 1
    ) {
      continue;
    }

    totalRawBirths += count;
    const canonical = canonicalizeUkName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const key = foldLatinForKey(canonical);
    if (UK_PLACEHOLDER_SET.has(key)) {
      excludedPlaceholders.add(canonical);
      continue;
    }

    if (year < minYear) minYear = year;
    if (year > maxYear) maxYear = year;

    let group = groups.get(key);
    if (!group) {
      group = {
        variantTotals: new Map(),
        male: 0,
        female: 0,
        total: 0,
        decades: new Array(UK_DECADE_COUNT).fill(0),
        yearTotals: new Map(),
      };
      groups.set(key, group);
    }

    group.variantTotals.set(canonical, (group.variantTotals.get(canonical) ?? 0) + count);
    group.total += count;
    if (sex === "M") {
      group.male += count;
    } else {
      group.female += count;
    }
    group.decades[getUkDecadeIndex(year)] += count;
    group.yearTotals.set(year, (group.yearTotals.get(year) ?? 0) + count);
  }

  const filteredCounts = new Map();
  const maleCounts = new Map();
  const femaleCounts = new Map();
  const insightsByName = new Map();
  let minCount = Infinity;
  let maxCount = 0;
  let totalBirths = 0;

  for (const group of groups.values()) {
    if (group.total < UK_MIN_CUMULATIVE_COUNT) {
      continue;
    }

    let bestVariant = "";
    let bestCount = -1;
    for (const [variant, vCount] of group.variantTotals.entries()) {
      if (
        vCount > bestCount ||
        (vCount === bestCount && (bestVariant === "" || variant < bestVariant))
      ) {
        bestVariant = variant;
        bestCount = vCount;
      }
    }

    filteredCounts.set(bestVariant, group.total);
    maleCounts.set(bestVariant, group.male);
    femaleCounts.set(bestVariant, group.female);
    totalBirths += group.total;
    if (group.total < minCount) minCount = group.total;
    if (group.total > maxCount) maxCount = group.total;

    let peakYear = 0;
    let peakCount = 0;
    for (const [yr, yTotal] of group.yearTotals.entries()) {
      if (yTotal > peakCount || (yTotal === peakCount && yr > peakYear)) {
        peakYear = yr;
        peakCount = yTotal;
      }
    }

    insightsByName.set(bestVariant, [
      group.male,
      group.female,
      peakYear,
      peakCount,
      ...group.decades,
    ]);
  }

  const sortedNames = sortLexicographically(filteredCounts.keys());
  const unisexNames = deriveUnisexNames(sortedNames, filteredCounts, maleCounts, femaleCounts, {
    minTotal: UK_UNISEX_MIN_TOTAL,
    minMinorityRatio: UK_UNISEX_MIN_MINORITY_RATIO,
  });

  const insights = {};
  for (const name of sortedNames) {
    insights[name] = insightsByName.get(name);
  }

  return {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders: sortLexicographically(excludedPlaceholders),
    excludedNonNames: sortLexicographically(excludedNonNames),
    insights,
    stats: {
      count: sortedNames.length,
      unisexCount: unisexNames.length,
      minCount: sortedNames.length > 0 ? minCount : 0,
      maxCount: sortedNames.length > 0 ? maxCount : 0,
      totalBirths,
      totalRawBirths,
      minYear: Number.isFinite(minYear) ? minYear : UK_MIN_YEAR,
      maxYear: Number.isFinite(maxYear) ? maxYear : UK_MAX_YEAR,
    },
  };
}

export function renderUkUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-uk-names.mjs",
    description: `Official United Kingdom (ONS, NRS, and NISRA) unisex first-names set (${yearRange}, Northern Ireland records from 1997; >= ${UK_UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(UK_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: UK_SOURCE_LABEL,
    sourceUrl: `${UK_SOURCE_URL} | ${UK_NRS_SOURCE_URL} | ${UK_NISRA_SOURCE_URL}`,
    license: UK_LICENSE,
    exportName: "UK_UNISEX_NAMES",
    countExportName: "UK_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderUkNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-uk-names.mjs",
    description: `Official United Kingdom (ONS, NRS, and NISRA) baby first-names metadata (${yearRange}; Northern Ireland records begin in 1997) and deterministically derived unisex reference set.`,
    sourceLabel: UK_SOURCE_LABEL,
    sourceName: UK_SOURCE_NAME,
    sourceUrl: UK_SOURCE_URL,
    license: UK_LICENSE,
    yearRange,
    unisexImportPath: "../ukUnisexNames",
    unisexExportName: "UK_UNISEX_NAMES",
    unisexCountExportName: "UK_UNISEX_NAMES_COUNT",
    placeholderExportName: "UK_PLACEHOLDER_NAMES",
    placeholders: UK_PLACEHOLDER_LIST,
    countExportName: "UK_NAMES_DB_COUNT",
    metaExportName: "UK_NAMES_DB_META",
    stats,
  });
}

function parseCliArgs(argv) {
  let onsPath = "";
  let nrsPath = "";
  let nisraPath = "";
  let outDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ons" || arg === "--input" || arg === "-i") {
      onsPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--nrs") {
      nrsPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--nisra") {
      nisraPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--out-dir" || arg === "-o") {
      outDir = argv[i + 1] ?? "";
      i += 1;
    } else if (!arg.startsWith("-") && !onsPath) {
      onsPath = arg;
    }
  }
  return { onsPath, nrsPath, nisraPath, outDir };
}

function runCli() {
  const { onsPath, nrsPath, nisraPath, outDir } = parseCliArgs(process.argv.slice(2));
  if (!onsPath && !nrsPath && !nisraPath) {
    console.error(
      "Usage: node scripts/build-uk-names.mjs --ons <babynames1996to2025.xlsx> [--nrs <nrs-1974-2025.zip>] [--nisra <Full_Name_List_NI_97_25.xlsx>] [--out-dir <dir>]",
    );
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/uk");

  const records = [];
  const sourceSummary = [];

  if (onsPath) {
    const onsRecords = parseOnsXlsxBuffer(readFileSync(resolve(onsPath)));
    for (const rec of onsRecords) records.push(rec);
    sourceSummary.push(`ONS (${onsRecords.length.toLocaleString()} rows)`);
  }
  if (nrsPath) {
    const nrsRecords = parseNrsZipBuffer(readFileSync(resolve(nrsPath)));
    for (const rec of nrsRecords) records.push(rec);
    sourceSummary.push(`NRS (${nrsRecords.length.toLocaleString()} rows)`);
  }
  if (nisraPath) {
    const nisraRecords = parseNisraXlsxBuffer(readFileSync(resolve(nisraPath)));
    for (const rec of nisraRecords) records.push(rec);
    sourceSummary.push(`NISRA (${nisraRecords.length.toLocaleString()} rows)`);
  }

  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    stats,
  } = aggregateUkRecords(records);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderUkUnisexNamesTs(stats, unisexNames);
  const metaTs = renderUkNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "ukUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `UK (${sourceSummary.join(" + ")}) ${stats.minYear}-${stats.maxYear}:`,
      `  Valid unique names:    ${stats.count.toLocaleString()}`,
      `  Excluded placeholders: ${excludedPlaceholders.length} (${excludedPlaceholders.join(", ")})`,
      `  Excluded non-names:    ${excludedNonNames.length} (${excludedNonNames.slice(0, 15).join(", ")})`,
      `  Derived unisex names:  ${stats.unisexCount.toLocaleString()}`,
      `  Count range:           ${stats.minCount} – ${stats.maxCount.toLocaleString()}`,
      `  Total births:          ${stats.totalBirths.toLocaleString()}`,
      `  Compact binary (.bin): ${(binaryPayload.byteLength / 1024).toFixed(1)} KB raw / ${(binGzipBytes / 1024).toFixed(1)} KB gzip (L6)`,
      `  Insights Brotli:       ${(insightsBrotli.byteLength / 1024).toFixed(1)} KB (${Object.keys(insights).length.toLocaleString()} names)`,
      `  Wrote: ${binPath}`,
      `  Wrote: ${unisexPath}`,
      `  Wrote: ${metaPath}`,
      `  Wrote: ${insightsPath}`,
    ].join("\n"),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
