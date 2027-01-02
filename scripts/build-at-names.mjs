#!/usr/bin/env node
/**
 * Reproducible Austria Statistik Austria (`OGDEXT_VORNAMEN_1.csv`) dataset builder for Namesis.
 *
 * Thin Statistik Austria source adapter delegating ZIP reading, front-coding, NFCB v1
 * binary encoding, round-trip verification, unisex derivation, Brotli insights
 * compression, and metadata rendering to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official Statistik Austria `OGDEXT_VORNAMEN_1.csv` (1984–2025 newborn counts
 * by sex and district, semicolon-delimited) with optional supplementary ODS original-spelling
 * enrichment (`Vornamen_1984_bis_2025_original_Schreibweise.ods`, sheets `Tabelle_12` &
 * `Tabelle_13`) via pure-Node `readZipEntries`, excludes deterministic clerical placeholder
 * tokens and non-name entries, canonicalizes names to UTF-8 NFC Title Case, merges
 * diacritic-folded variants under the dominant canonical UTF-8 NFC spelling, and emits:
 *   - `src/data/at/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/at/namesMeta.ts`: counts, attribution, CC BY 4.0 license, and unisex re-exports
 *   - `src/data/atUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/at/nameInsightsData.json.br`: Brotli-compressed demographic insights (5 decades: 1984-1989, 1990s, 2000s, 2010s, 2020-2025)
 *
 * Source: Statistik Austria — Vornamen der Geborenen (OGDEXT_VORNAMEN_1, 1984–2025)
 *         https://data.statistik.gv.at/web/meta.jsp?dataset=OGDEXT_VORNAMEN_1
 * License: CC BY 4.0
 *
 * Usage:
 *   node scripts/build-at-names.mjs --input /path/to/OGDEXT_VORNAMEN_1.csv [--ods /path/to/Vornamen_1984_bis_2025_original_Schreibweise.ods]
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressInsightsBrotli,
  createLatinHygieneValidator,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  DEFAULT_UNISEX_MIN_TOTAL,
  deriveUnisexNames,
  foldLatinForKey,
  mergeClericalPlaceholders,
  packageFrontCodedBinary,
  readZipEntries,
  renderNamesMetaTs,
  renderUnisexNamesTs,
  sortLexicographically,
  validateLatinNameToken,
  writeOutputFile,
} from "./lib/dataset-packager.mjs";

export const AT_STATISTIK_SOURCE_NAME = "Statistik Austria — OGDEXT_VORNAMEN_1";
export const AT_STATISTIK_SOURCE_LABEL =
  "Statistik Austria — Vornamen der Geborenen (OGDEXT_VORNAMEN_1, 1984–2025)";
export const AT_STATISTIK_SOURCE_URL =
  "https://data.statistik.gv.at/web/meta.jsp?dataset=OGDEXT_VORNAMEN_1";
export const AT_STATISTIK_LICENSE = "CC BY 4.0";

const AT_EXTRA_PLACEHOLDERS = Object.freeze([
  "Kind",
  "Knabe",
  "Mädchen",
  "Ohne Vorname",
  "Säugling",
  "Unbekannt",
]);

export const AT_PLACEHOLDER_LIST = mergeClericalPlaceholders(AT_EXTRA_PLACEHOLDERS);

const LATIN_DASH_REGEX = /[־‐‑‒–—―]/g;
const LATIN_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const VALID_FOLDED_NAME_REGEX = /^[A-Za-z]+(?:[ \-'][A-Za-z]+)*$/;

const validateAtName = createLatinHygieneValidator({
  extraPlaceholders: AT_PLACEHOLDER_LIST,
});

const AT_UNISEX_MIN_TOTAL = DEFAULT_UNISEX_MIN_TOTAL;
const AT_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const AT_DECADE_COUNT = 5; // 1984-1989, 1990s, 2000s, 2010s, 2020-2025

function titleCaseSegment(segment) {
  if (!segment) return "";
  const chars = Array.from(segment);
  const first = chars[0].toLocaleUpperCase("de-AT");
  const rest = chars.slice(1).join("").toLocaleLowerCase("de-AT");
  return (first + rest).normalize("NFC");
}

/**
 * Canonicalizes a raw Statistik Austria first name to UTF-8 NFC Title Case per segment
 * while preserving German/diaspora accents, `ß`, hyphens, apostrophes, and spaces.
 * Returns `""` for non-name rows, single-letter initials, or invalid characters.
 */
export function canonicalizeAtName(rawName) {
  const cleaned = String(rawName ?? "")
    .normalize("NFC")
    .trim()
    .replace(LATIN_DASH_REGEX, "-")
    .replace(LATIN_APOSTROPHE_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");

  if (!cleaned || cleaned.length > 30 || cleaned.includes("_")) {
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
  if (!validateLatinNameToken(folded, { checkPlaceholders: false }).valid) {
    return "";
  }

  return cleaned
    .split(/([ \-'])/)
    .map((part) => (part === " " || part === "-" || part === "'" ? part : titleCaseSegment(part)))
    .join("")
    .normalize("NFC");
}

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function hasNonAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 128) return true;
  }
  return false;
}

/**
 * Extracts original-spelling enrichment mappings (`foldedKey -> dominantOriginalSpelling`)
 * from Statistik Austria's supplementary ODS workbook (`Tabelle_12` boys and `Tabelle_13`
 * girls) using pure-Node ZIP extraction (`readZipEntries`).
 */
export function parseAtOriginalSpellingOds(odsBuffer) {
  const entries = readZipEntries(odsBuffer, (fileName) => fileName === "content.xml");
  if (entries.length === 0) {
    throw new Error("Invalid Statistik Austria ODS archive: content.xml not found");
  }
  const xml = entries[0].data.toString("utf8");
  const candidateTotals = new Map();

  for (const sheetName of ["Tabelle_12", "Tabelle_13"]) {
    const marker = `table:name="${sheetName}"`;
    const tableStart = xml.indexOf(marker);
    if (tableStart === -1) continue;
    const tableEnd = xml.indexOf("</table:table>", tableStart);
    if (tableEnd === -1) continue;

    let pos = tableStart;
    while (pos < tableEnd) {
      const rowStart = xml.indexOf("<table:table-row", pos);
      if (rowStart === -1 || rowStart >= tableEnd) break;
      const rowEnd = xml.indexOf("</table:table-row>", rowStart);
      if (rowEnd === -1 || rowEnd > tableEnd) break;
      pos = rowEnd + 18;

      // Extract first two <text:p> cells: [originalName, cumulativeCount1984_2025]
      const p1Start = xml.indexOf("<text:p", rowStart);
      if (p1Start === -1 || p1Start >= rowEnd) continue;
      const p1OpenEnd = xml.indexOf(">", p1Start);
      const p1Close = xml.indexOf("</text:p>", p1OpenEnd);
      if (p1OpenEnd === -1 || p1Close === -1 || p1Close > rowEnd) continue;

      const p2Start = xml.indexOf("<text:p", p1Close + 9);
      if (p2Start === -1 || p2Start >= rowEnd) continue;
      const p2OpenEnd = xml.indexOf(">", p2Start);
      const p2Close = xml.indexOf("</text:p>", p2OpenEnd);
      if (p2OpenEnd === -1 || p2Close === -1 || p2Close > rowEnd) continue;

      const rawName = decodeXmlEntities(xml.slice(p1OpenEnd + 1, p1Close)).trim();
      const rawCount = decodeXmlEntities(xml.slice(p2OpenEnd + 1, p2Close))
        .replace(/[\s\u00A0.,]/g, "")
        .trim();
      const count = Number.parseInt(rawCount, 10);
      if (!rawName || !Number.isInteger(count) || count < 1) continue;

      const canonical = canonicalizeAtName(rawName);
      if (!canonical) continue;
      const folded = foldLatinForKey(canonical);

      let variants = candidateTotals.get(folded);
      if (!variants) {
        variants = new Map();
        candidateTotals.set(folded, variants);
      }
      variants.set(canonical, (variants.get(canonical) ?? 0) + count);
    }
  }

  const spellingMap = new Map();
  for (const [folded, variants] of candidateTotals.entries()) {
    let bestVariant = "";
    let bestCount = -1;
    for (const [variant, vCount] of variants.entries()) {
      if (
        vCount > bestCount ||
        (vCount === bestCount &&
          ((hasNonAscii(variant) && !hasNonAscii(bestVariant)) ||
            (hasNonAscii(variant) === hasNonAscii(bestVariant) &&
              (bestVariant === "" || variant < bestVariant))))
      ) {
        bestVariant = variant;
        bestCount = vCount;
      }
    }
    if (bestVariant && hasNonAscii(bestVariant)) {
      spellingMap.set(folded, bestVariant);
    }
  }

  return spellingMap;
}

function resolveStatistikAustriaColumns(headerLine) {
  const cleanedHeader = headerLine.replace(/^\uFEFF/, "").trim();
  const cols = cleanedHeader.split(";").map((col) => col.trim().toLowerCase());
  const yearIdx = cols.findIndex((c) => c.includes("jahr"));
  const sexIdx = cols.findIndex((c) => c.includes("geschlecht"));
  const nameIdx = cols.findIndex((c) => c.includes("vorname"));
  const valueIdx = cols.findIndex((c) => c.includes("anzahl"));

  if (yearIdx === -1 || sexIdx === -1 || nameIdx === -1 || valueIdx === -1) {
    throw new Error(`Unrecognized Statistik Austria CSV header: "${cleanedHeader}"`);
  }
  return { yearIdx, sexIdx, nameIdx, valueIdx };
}

/**
 * Parses Statistik Austria `OGDEXT_VORNAMEN_1.csv` (semicolon-delimited) into
 * normalized `{ name, sex, year, count }` records.
 */
export function parseStatistikAustriaCsv(csvText) {
  const text = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("Statistik Austria CSV input is empty or missing data rows");
  }

  const cols = resolveStatistikAustriaColumns(lines[0]);
  const maxIdx = Math.max(cols.yearIdx, cols.sexIdx, cols.nameIdx, cols.valueIdx);
  const records = [];

  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const parts = trimmed.split(";");
    if (parts.length <= maxIdx) continue;

    const rawSex = parts[cols.sexIdx].trim().toUpperCase();
    const sex =
      rawSex === "1" || rawSex === "M" ? "M" : rawSex === "2" || rawSex === "F" ? "F" : "";
    if (!sex) continue;

    const rawName = parts[cols.nameIdx].trim();
    if (!rawName) continue;

    const count = Number.parseInt(parts[cols.valueIdx].trim(), 10);
    if (!Number.isInteger(count) || count < 1) continue;

    const rawYear = parts[cols.yearIdx].trim();
    const year = /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : null;

    records.push({ name: rawName, sex, year, count });
  }

  return records;
}

function getAtDecadeIndex(year) {
  if (year < 1990) return 0; // 1984-1989
  if (year < 2000) return 1; // 1990s
  if (year < 2010) return 2; // 2000s
  if (year < 2020) return 3; // 2010s
  return 4; // 2020-2025
}

/**
 * Aggregates Statistik Austria records across years (1984–2025) and sexes, filters
 * deterministic placeholders and non-names, merges diacritic-folded variants under
 * the dominant canonical UTF-8 NFC spelling (with optional ODS original-spelling
 * enrichment), and builds packed 9-integer insights tuples:
 * `[male, female, peakYear, peakCount, ...5 decades (1984-1989, 1990s, 2000s, 2010s, 2020-2025)]`.
 */
export function aggregateAtRecords(records, originalSpellingMap = null) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No Statistik Austria records provided");
  }

  const groups = new Map();
  const excludedPlaceholders = new Set();
  const excludedNonNames = new Set();
  let minYear = Infinity;
  let maxYear = -Infinity;
  let totalRawBirths = 0;

  for (const rec of records) {
    const rawName = String(rec.name ?? "").trim();
    const sex = String(rec.sex ?? "")
      .trim()
      .toUpperCase();
    const year = rec.year;
    const count = Number(rec.count);

    if ((sex !== "M" && sex !== "F") || !Number.isInteger(count) || count < 1) {
      continue;
    }

    totalRawBirths += count;

    const canonical = canonicalizeAtName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const hygiene = validateAtName(canonical);
    if (!hygiene.valid) {
      if (hygiene.reason === "placeholder") {
        excludedPlaceholders.add(canonical);
      } else {
        excludedNonNames.add(canonical);
      }
      continue;
    }
    const key = hygiene.folded;

    if (typeof year === "number" && Number.isInteger(year)) {
      if (year < minYear) minYear = year;
      if (year > maxYear) maxYear = year;
    }

    let group = groups.get(key);
    if (!group) {
      group = {
        variantTotals: new Map(),
        male: 0,
        female: 0,
        total: 0,
        decades: new Array(AT_DECADE_COUNT).fill(0),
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
    if (typeof year === "number" && Number.isInteger(year)) {
      group.decades[getAtDecadeIndex(year)] += count;
      group.yearTotals.set(year, (group.yearTotals.get(year) ?? 0) + count);
    }
  }

  const filteredCounts = new Map();
  const maleCounts = new Map();
  const femaleCounts = new Map();
  const insightsByName = new Map();
  let minCount = Infinity;
  let maxCount = 0;
  let totalBirths = 0;
  let enrichedSpellings = 0;

  for (const [key, group] of groups.entries()) {
    let bestVariant = "";
    let bestCount = -1;
    for (const [variant, vCount] of group.variantTotals.entries()) {
      if (
        vCount > bestCount ||
        (vCount === bestCount &&
          ((hasNonAscii(variant) && !hasNonAscii(bestVariant)) ||
            (hasNonAscii(variant) === hasNonAscii(bestVariant) &&
              (bestVariant === "" || variant < bestVariant))))
      ) {
        bestVariant = variant;
        bestCount = vCount;
      }
    }

    if (originalSpellingMap && !hasNonAscii(bestVariant)) {
      const odsSpelling = originalSpellingMap.get(key);
      if (odsSpelling) {
        bestVariant = odsSpelling;
        enrichedSpellings += 1;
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
    minTotal: AT_UNISEX_MIN_TOTAL,
    minMinorityRatio: AT_UNISEX_MIN_MINORITY_RATIO,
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
    enrichedSpellings,
    stats: {
      count: sortedNames.length,
      unisexCount: unisexNames.length,
      minCount: sortedNames.length > 0 ? minCount : 0,
      maxCount: sortedNames.length > 0 ? maxCount : 0,
      totalBirths,
      totalRawBirths,
      minYear: Number.isFinite(minYear) ? minYear : 1984,
      maxYear: Number.isFinite(maxYear) ? maxYear : 2025,
    },
  };
}

export function renderAtUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-at-names.mjs",
    description: `Official Austria Statistik Austria unisex first-names set (${yearRange}, >= ${AT_UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(AT_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: AT_STATISTIK_SOURCE_LABEL,
    sourceUrl: AT_STATISTIK_SOURCE_URL,
    license: AT_STATISTIK_LICENSE,
    exportName: "AT_UNISEX_NAMES",
    countExportName: "AT_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderAtNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-at-names.mjs",
    description: `Official Austria Statistik Austria OGDEXT_VORNAMEN_1 metadata (${yearRange}) and deterministically derived unisex reference set.`,
    sourceLabel: AT_STATISTIK_SOURCE_LABEL,
    sourceName: AT_STATISTIK_SOURCE_NAME,
    sourceUrl: AT_STATISTIK_SOURCE_URL,
    license: AT_STATISTIK_LICENSE,
    yearRange,
    unisexImportPath: "../atUnisexNames",
    unisexExportName: "AT_UNISEX_NAMES",
    unisexCountExportName: "AT_UNISEX_NAMES_COUNT",
    placeholderExportName: "AT_PLACEHOLDER_NAMES",
    placeholders: AT_PLACEHOLDER_LIST,
    countExportName: "AT_NAMES_DB_COUNT",
    metaExportName: "AT_NAMES_DB_META",
    stats,
  });
}

function parseCliArgs(argv) {
  let inputPath = "";
  let odsPath = "";
  let outDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input" || arg === "-i") {
      inputPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--ods") {
      odsPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--out-dir" || arg === "-o") {
      outDir = argv[i + 1] ?? "";
      i += 1;
    } else if (!arg.startsWith("-") && !inputPath) {
      inputPath = arg;
    }
  }
  return { inputPath, odsPath, outDir };
}

function runCli() {
  const { inputPath, odsPath, outDir } = parseCliArgs(process.argv.slice(2));
  if (!inputPath) {
    console.error(
      "Usage: node scripts/build-at-names.mjs --input <path/to/OGDEXT_VORNAMEN_1.csv> [--ods <path/to/original.ods>]",
    );
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/at");

  const records = parseStatistikAustriaCsv(readFileSync(resolve(inputPath), "utf8"));
  const originalSpellingMap = odsPath
    ? parseAtOriginalSpellingOds(readFileSync(resolve(odsPath)))
    : null;

  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    enrichedSpellings,
    stats,
  } = aggregateAtRecords(records, originalSpellingMap);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderAtUnisexNamesTs(stats, unisexNames);
  const metaTs = renderAtNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "atUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `Austria Statistik Austria ${stats.minYear}-${stats.maxYear}:`,
      `  Valid unique names:    ${stats.count.toLocaleString()}`,
      `  ODS enriched spellings:${enrichedSpellings.toLocaleString()}`,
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
