import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, minifySync, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { configDefaults, type ViteUserConfig } from "vitest/config";
import { SHARED_COUNTRIES } from "./shared/countries.ts";
import { resolveCanonicalOrigin } from "./src/config/site.ts";
import {
  buildCountryCodeSplittingGroups,
  buildCountryInsightsWorkboxRuntimeCaching,
  buildCountryOfflinePackRules,
  buildCountryWorkboxGlobIgnores,
  buildCountryWorkboxRuntimeCaching,
  COUNTRY_DATASET_LIST,
  type CountryDatasetManifestEntry,
  computeLazyAssetsCacheMaxEntries,
  type InsightsSourceCompression,
} from "./src/data/countryDatasetManifest.ts";
import {
  formatShardId,
  getShardIdWidth,
  partitionNameInsightsData,
} from "./src/data/nameInsightsShard.ts";
import type { CountryCode } from "./src/engine/normalize.ts";

declare module "vite" {
  interface UserConfig {
    test?: ViteUserConfig["test"];
  }
}

const VIRTUAL_SHARDS_ID = "virtual:name-insights-shards";
const RESOLVED_VIRTUAL_SHARDS_ID = `\0${VIRTUAL_SHARDS_ID}`;
const VIRTUAL_COUNTRY_SHARDS_PREFIX = "virtual:name-insights-shards-";
const RESOLVED_VIRTUAL_COUNTRY_SHARDS_PREFIX = `\0${VIRTUAL_COUNTRY_SHARDS_PREFIX}`;
const DEV_SHARD_PREFIX = "__name-insights-shards/";
const DEV_NAMES_DB_PREFIX = "__names-db/";

interface CountryInsightsDatasetConfig {
  readonly country: CountryCode;
  readonly slug: string;
  readonly shardCount: number;
  readonly dataPath: string;
  readonly compression: InsightsSourceCompression;
}

const INSIGHTS_DATASETS: readonly CountryInsightsDatasetConfig[] = COUNTRY_DATASET_LIST.map(
  (entry) => ({
    country: entry.code,
    slug: entry.slug,
    shardCount: entry.insights.shardCount,
    dataPath: resolve(import.meta.dirname, entry.insights.sourceFilePath),
    compression: entry.insights.compression,
  }),
);

const DATASET_BY_SLUG = new Map(INSIGHTS_DATASETS.map((cfg) => [cfg.slug, cfg]));

function readCountryInsightsRaw(
  cfg: CountryInsightsDatasetConfig,
): Record<string, readonly number[]> {
  if (cfg.compression === "br") {
    const rawBuffer = readFileSync(cfg.dataPath);
    const jsonText = brotliDecompressSync(rawBuffer).toString("utf8");
    return JSON.parse(jsonText) as Record<string, readonly number[]>;
  }
  const rawText = readFileSync(cfg.dataPath, "utf8");
  return JSON.parse(rawText) as Record<string, readonly number[]>;
}

function nameInsightsShardsPlugin(): Plugin {
  let isBuild = false;
  let isTest = false;
  let normalizedBase = "/";
  const cachedShardStrings = new Map<CountryCode, string[]>();

  const getShardStrings = (cfg: CountryInsightsDatasetConfig): string[] => {
    const cached = cachedShardStrings.get(cfg.country);
    if (cached) {
      return cached;
    }
    const rawData = readCountryInsightsRaw(cfg);
    const shards = partitionNameInsightsData(rawData, cfg.country, cfg.shardCount);
    const serialized = shards.map((shard) => JSON.stringify(shard));
    cachedShardStrings.set(cfg.country, serialized);
    return serialized;
  };

  return {
    name: "namesis-name-insights-shards",

    configResolved(config) {
      isBuild = config.command === "build";
      isTest = Boolean(process.env.VITEST) || config.mode === "test";
      normalizedBase = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },

    resolveId(id) {
      if (id === VIRTUAL_SHARDS_ID) {
        return RESOLVED_VIRTUAL_SHARDS_ID;
      }
      if (id.startsWith(VIRTUAL_COUNTRY_SHARDS_PREFIX)) {
        const slug = id.slice(VIRTUAL_COUNTRY_SHARDS_PREFIX.length);
        if (DATASET_BY_SLUG.has(slug)) {
          return `\0${id}`;
        }
      }
      return null;
    },

    load(id) {
      if (id.startsWith(RESOLVED_VIRTUAL_COUNTRY_SHARDS_PREFIX)) {
        const slug = id.slice(RESOLVED_VIRTUAL_COUNTRY_SHARDS_PREFIX.length);
        const cfg = DATASET_BY_SLUG.get(slug);
        if (!cfg) {
          return null;
        }
        if (isBuild) {
          const shardStrings = getShardStrings(cfg);
          const urlExpressions = shardStrings.map((source, index) => {
            const refId = this.emitFile({
              type: "asset",
              name: `name-insights-${cfg.slug}-shard-${formatShardId(index, cfg.shardCount)}.json`,
              source,
            });
            return `import.meta.ROLLUP_FILE_URL_${refId}`;
          });
          return `export const SHARD_URLS = [${urlExpressions.join(", ")}];\n`;
        }
        const devUrls = Array.from(
          { length: cfg.shardCount },
          (_, index) =>
            `${normalizedBase}${DEV_SHARD_PREFIX}${cfg.slug}/${formatShardId(index, cfg.shardCount)}.json`,
        );
        return `export const SHARD_URLS = ${JSON.stringify(devUrls)};\n`;
      }

      if (id !== RESOLVED_VIRTUAL_SHARDS_ID) {
        return null;
      }

      const loaderEntries = INSIGHTS_DATASETS.map(
        (cfg) =>
          `  ${JSON.stringify(cfg.country)}: () => import(${JSON.stringify(`${VIRTUAL_COUNTRY_SHARDS_PREFIX}${cfg.slug}`)}).then((mod) => mod.SHARD_URLS)`,
      );
      const loaderCode = [
        `const SHARD_URL_LOADERS = {\n${loaderEntries.join(",\n")}\n};`,
        "export async function loadShardUrlsForCountry(country) {",
        "  const load = SHARD_URL_LOADERS[country];",
        "  if (!load) {",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: emits a runtime template literal into generated virtual module code
        "    throw new Error(`Invalid name insights country: ${country}`);",
        "  }",
        "  return load();",
        "}",
      ];

      if (isBuild) {
        return [...loaderCode, "export const loadShardInTest = undefined;"].join("\n");
      }

      if (isTest) {
        const datasetMetaLiteral = JSON.stringify(
          Object.fromEntries(
            INSIGHTS_DATASETS.map((cfg) => [
              cfg.country,
              {
                dataPath: cfg.dataPath,
                shardCount: cfg.shardCount,
                compression: cfg.compression,
              },
            ]),
          ),
        );
        const shardUtilLiteral = JSON.stringify(
          resolve(import.meta.dirname, "src/data/nameInsightsShard.ts"),
        );
        return [
          'import { readFileSync } from "node:fs";',
          'import { brotliDecompressSync } from "node:zlib";',
          `import { partitionNameInsightsData } from ${shardUtilLiteral};`,
          ...loaderCode,
          `const TEST_DATASETS = ${datasetMetaLiteral};`,
          "const testShardStringsByCountry = new Map();",
          "export async function loadShardInTest(countryOrIndex, maybeShardIndex) {",
          '  const country = typeof countryOrIndex === "string" ? countryOrIndex : "IL";',
          '  const shardIndex = typeof countryOrIndex === "string" ? maybeShardIndex : countryOrIndex;',
          "  const cfg = TEST_DATASETS[country];",
          "  if (!cfg) {",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: emits a runtime template literal into generated virtual module code
          "    throw new Error(`Invalid name insights country: ${country}`);",
          "  }",
          "  let testShardStrings = testShardStringsByCountry.get(country);",
          "  if (!testShardStrings) {",
          '    const rawText = cfg.compression === "br" ? brotliDecompressSync(readFileSync(cfg.dataPath)).toString("utf8") : readFileSync(cfg.dataPath, "utf8");',
          "    const raw = JSON.parse(rawText);",
          "    testShardStrings = partitionNameInsightsData(raw, country, cfg.shardCount).map((s) => JSON.stringify(s));",
          "    testShardStringsByCountry.set(country, testShardStrings);",
          "  }",
          "  const json = testShardStrings[shardIndex];",
          '  if (typeof json !== "string") {',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: emits a runtime template literal into generated virtual module code
          "    throw new Error(`Invalid name insights shard index: ${country}:${shardIndex}`);",
          "  }",
          "  return JSON.parse(json);",
          "}",
        ].join("\n");
      }

      return [...loaderCode, "export const loadShardInTest = undefined;"].join("\n");
    },

    configureServer(server) {
      const routePrefix = `${normalizedBase}${DEV_SHARD_PREFIX}`;
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (!reqPath.startsWith(routePrefix) || !reqPath.endsWith(".json")) {
          next();
          return;
        }
        const remainder = reqPath.slice(routePrefix.length, -".json".length);
        const slashIdx = remainder.indexOf("/");
        if (slashIdx <= 0) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const slug = remainder.slice(0, slashIdx);
        const idText = remainder.slice(slashIdx + 1);
        const cfg = DATASET_BY_SLUG.get(slug);
        if (!cfg) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const expectedWidth = getShardIdWidth(cfg.shardCount);
        if (idText.length !== expectedWidth || !/^\d+$/.test(idText)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const shardIndex = Number.parseInt(idText, 10);
        const shardStrings = getShardStrings(cfg);
        const body = shardStrings[shardIndex];
        if (body === undefined) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.end(body);
      });
    },

    handleHotUpdate(ctx) {
      const resolvedFile = resolve(ctx.file);
      for (const cfg of INSIGHTS_DATASETS) {
        if (resolvedFile === cfg.dataPath) {
          cachedShardStrings.delete(cfg.country);
        }
      }
    },
  };
}

interface ResolvedBinaryDatasetAsset {
  readonly slug: string;
  readonly virtualId: string;
  readonly resolvedVirtualId: string;
  readonly devPath: string;
  readonly binPath: string;
  readonly assetName: string;
}

function countryNamesDbAssetsPlugin(
  datasets: readonly CountryDatasetManifestEntry[] = COUNTRY_DATASET_LIST,
): Plugin {
  let isBuild = false;
  let isTest = false;
  let normalizedBase = "/";

  const binaryAssets: ResolvedBinaryDatasetAsset[] = datasets
    .filter((entry) => entry.datasetFormat === "binary")
    .map((entry) => ({
      slug: entry.slug,
      virtualId: entry.virtualModuleId,
      resolvedVirtualId: `\0${entry.virtualModuleId}`,
      devPath: `${DEV_NAMES_DB_PREFIX}${entry.slug}/${entry.binaryAssetName}`,
      binPath: resolve(import.meta.dirname, entry.sourceFilePath),
      assetName: entry.binaryAssetName,
    }));

  const byVirtualId = new Map(binaryAssets.map((asset) => [asset.virtualId, asset]));
  const byResolvedId = new Map(binaryAssets.map((asset) => [asset.resolvedVirtualId, asset]));
  const byBinPath = new Map(binaryAssets.map((asset) => [asset.binPath, asset]));
  const cachedBinaries = new Map<string, Uint8Array>();

  const getBinary = (asset: ResolvedBinaryDatasetAsset): Uint8Array => {
    let cached = cachedBinaries.get(asset.slug);
    if (!cached) {
      const buf = readFileSync(asset.binPath);
      cached = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      cachedBinaries.set(asset.slug, cached);
    }
    return cached;
  };

  return {
    name: "namesis-country-names-db-assets",

    configResolved(config) {
      isBuild = config.command === "build";
      isTest = Boolean(process.env.VITEST) || config.mode === "test";
      normalizedBase = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },

    resolveId(id) {
      return byVirtualId.get(id)?.resolvedVirtualId ?? null;
    },

    load(id) {
      const asset = byResolvedId.get(id);
      if (!asset) {
        return null;
      }

      if (isBuild) {
        const refId = this.emitFile({
          type: "asset",
          name: asset.assetName,
          source: getBinary(asset),
        });
        return [
          `export const NAMES_DB_URL = import.meta.ROLLUP_FILE_URL_${refId};`,
          "export const loadNamesDbBinaryInTest = undefined;",
        ].join("\n");
      }

      const devUrl = `${normalizedBase}${asset.devPath}`;

      if (isTest) {
        return [
          'import { readFileSync } from "node:fs";',
          `export const NAMES_DB_URL = ${JSON.stringify(devUrl)};`,
          `const NAMES_DB_PATH = ${JSON.stringify(asset.binPath)};`,
          "let cachedTestBinary;",
          "export async function loadNamesDbBinaryInTest() {",
          "  if (!cachedTestBinary) {",
          "    const buf = readFileSync(NAMES_DB_PATH);",
          "    cachedTestBinary = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);",
          "  }",
          "  return cachedTestBinary;",
          "}",
        ].join("\n");
      }

      return [
        `export const NAMES_DB_URL = ${JSON.stringify(devUrl)};`,
        "export const loadNamesDbBinaryInTest = undefined;",
      ].join("\n");
    },

    configureServer(server) {
      const byRoutePath = new Map(
        binaryAssets.map((asset) => [`${normalizedBase}${asset.devPath}`, asset]),
      );
      server.middlewares.use((req, res, next) => {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          next();
          return;
        }
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        const asset = byRoutePath.get(reqPath);
        if (!asset) {
          next();
          return;
        }
        const data = getBinary(asset);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", String(data.byteLength));
        res.setHeader("Cache-Control", "no-cache");
        if (method === "HEAD") {
          res.end();
          return;
        }
        res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      });
    },

    handleHotUpdate(ctx) {
      const asset = byBinPath.get(resolve(ctx.file));
      if (asset) {
        cachedBinaries.delete(asset.slug);
      }
    },
  };
}

function guardPwaForInMemoryBuild(plugins: readonly Plugin[]): Plugin[] {
  let writeEnabled = true;
  const tracker: Plugin = {
    name: "namesis-pwa-write-guard",
    configResolved(config) {
      writeEnabled = config.build.write !== false;
    },
  };

  return [
    tracker,
    ...plugins.map((plugin) => {
      const originalCloseBundle = plugin.closeBundle;
      if (!originalCloseBundle) {
        return plugin;
      }
      if (typeof originalCloseBundle === "function") {
        return {
          ...plugin,
          closeBundle(
            this: ThisParameterType<typeof originalCloseBundle>,
            ...args: Parameters<typeof originalCloseBundle>
          ) {
            if (!writeEnabled) {
              return;
            }
            return originalCloseBundle.apply(this, args);
          },
        };
      }
      return {
        ...plugin,
        closeBundle: {
          ...originalCloseBundle,
          handler(
            this: ThisParameterType<typeof originalCloseBundle.handler>,
            ...args: Parameters<typeof originalCloseBundle.handler>
          ) {
            if (!writeEnabled) {
              return;
            }
            return originalCloseBundle.handler.apply(this, args);
          },
        },
      };
    }),
  ];
}

function upsertHeadTag(html: string, pattern: RegExp, replacement: string): string {
  if (pattern.test(html)) {
    return html.replace(pattern, replacement);
  }
  return html.replace(/<\/head>/i, `  ${replacement}\n</head>`);
}

function replaceTagIfPresent(html: string, pattern: RegExp, replacement: string): string {
  return pattern.test(html) ? html.replace(pattern, replacement) : html;
}

export function transformCanonicalOriginHtml(html: string, rawOrigin?: string | null): string {
  const origin = resolveCanonicalOrigin(rawOrigin);
  const rootUrl = `${origin}/`;
  const ogImageUrl = `${origin}/og-image.jpg`;

  let next = html;
  next = upsertHeadTag(
    next,
    /<link\s+[^>]*rel=["']canonical["'][^>]*>/i,
    `<link rel="canonical" href="${rootUrl}" />`,
  );
  next = replaceTagIfPresent(
    next,
    /<link\s+[^>]*rel=["']alternate["'][^>]*hreflang=["']he-IL["'][^>]*>/i,
    `<link rel="alternate" hreflang="he-IL" href="${rootUrl}" />`,
  );
  next = replaceTagIfPresent(
    next,
    /<link\s+[^>]*rel=["']alternate["'][^>]*hreflang=["']en["'][^>]*>/i,
    `<link rel="alternate" hreflang="en" href="${rootUrl}?lang=en" />`,
  );
  next = replaceTagIfPresent(
    next,
    /<link\s+[^>]*rel=["']alternate["'][^>]*hreflang=["']x-default["'][^>]*>/i,
    `<link rel="alternate" hreflang="x-default" href="${rootUrl}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:url["'][^>]*>/i,
    `<meta property="og:url" content="${rootUrl}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:image["'][^>]*>/i,
    `<meta property="og:image" content="${ogImageUrl}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*property=["']og:image:secure_url["'][^>]*>/i,
    `<meta property="og:image:secure_url" content="${ogImageUrl}" />`,
  );
  next = upsertHeadTag(
    next,
    /<meta\s+[^>]*name=["']twitter:image["'][^>]*>/i,
    `<meta name="twitter:image" content="${ogImageUrl}" />`,
  );

  next = next.replace(
    /(<script\s+type=["']application\/ld\+json["'][^>]*>)([\s\S]*?)(<\/script>)/i,
    (fullMatch, openTag: string, jsonBody: string, closeTag: string) => {
      try {
        const parsed = JSON.parse(jsonBody) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return fullMatch;
        }
        const record = parsed as Record<string, unknown>;
        record["url"] = rootUrl;
        record["image"] = ogImageUrl;
        const formatted = JSON.stringify(record, null, 2)
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n");
        return `${openTag}\n${formatted}\n  ${closeTag}`;
      } catch {
        // benign-catch: preserve original JSON-LD block untouched if not valid JSON
        return fullMatch;
      }
    },
  );

  return next;
}

export function transformCanonicalOriginRobotsTxt(
  robotsTxt: string,
  rawOrigin?: string | null,
): string {
  const origin = resolveCanonicalOrigin(rawOrigin);
  return robotsTxt.replace(/^([ \t]*Sitemap:[ \t]*)https?:\/\/[^/\s?#]+/gim, `$1${origin}`);
}

export function transformCanonicalOriginSitemapXml(
  sitemapXml: string,
  rawOrigin?: string | null,
): string {
  const origin = resolveCanonicalOrigin(rawOrigin);
  return sitemapXml
    .replace(
      /(<loc(?:\s[^>]*)?>\s*)https?:\/\/[^/\s?#<]+([^<]*<\/loc>)/gi,
      (_match, prefix: string, suffix: string) => `${prefix}${origin}${suffix}`,
    )
    .replace(
      /(<xhtml:link\b[^>]*\bhref=["'])https?:\/\/[^/\s?#"']+/gi,
      (_match, prefix: string) => `${prefix}${origin}`,
    );
}

const CRAWL_ASSETS = [
  {
    fileName: "robots.txt",
    contentType: "text/plain; charset=utf-8",
    transform: transformCanonicalOriginRobotsTxt,
  },
  {
    fileName: "sitemap.xml",
    contentType: "application/xml; charset=utf-8",
    transform: transformCanonicalOriginSitemapXml,
  },
] as const;

export function canonicalOriginHtmlPlugin(explicitOrigin?: string | null): Plugin {
  let resolvedOrigin = resolveCanonicalOrigin(
    explicitOrigin ?? process.env["VITE_CANONICAL_ORIGIN"],
  );
  let publicDir: string | false = false;
  let normalizedBase = "/";

  return {
    name: "namesis-canonical-origin-html",
    configResolved(config) {
      resolvedOrigin = resolveCanonicalOrigin(
        explicitOrigin ??
          process.env["VITE_CANONICAL_ORIGIN"] ??
          config.env?.["VITE_CANONICAL_ORIGIN"],
      );
      publicDir = config.publicDir || false;
      normalizedBase = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return transformCanonicalOriginHtml(html, resolvedOrigin);
      },
    },
    generateBundle() {
      if (!publicDir) {
        return;
      }
      for (const asset of CRAWL_ASSETS) {
        const assetPath = resolve(publicDir, asset.fileName);
        if (!existsSync(assetPath)) {
          continue;
        }
        const source = readFileSync(assetPath, "utf8");
        this.emitFile({
          type: "asset",
          fileName: asset.fileName,
          source: asset.transform(source, resolvedOrigin),
        });
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          next();
          return;
        }
        if (!publicDir) {
          next();
          return;
        }
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        const asset = CRAWL_ASSETS.find(
          (entry) => reqPath === `${normalizedBase}${entry.fileName}`,
        );
        if (!asset) {
          next();
          return;
        }
        const assetPath = resolve(publicDir, asset.fileName);
        if (!existsSync(assetPath)) {
          next();
          return;
        }
        const source = readFileSync(assetPath, "utf8");
        const transformed = asset.transform(source, resolvedOrigin);
        res.statusCode = 200;
        res.setHeader("Content-Type", asset.contentType);
        res.setHeader("Cache-Control", "no-cache");
        if (method === "HEAD") {
          res.end();
          return;
        }
        res.end(transformed);
      });
    },
  };
}

const SAFE_RELEASE_SHA_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export function resolveBuildReleaseSha(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env["VITE_RELEASE_SHA"] ?? env["GITHUB_SHA"] ?? env["COMMIT_REF"] ?? "";
  const trimmed = raw.trim().slice(0, 40);
  if (SAFE_RELEASE_SHA_REGEX.test(trimmed)) {
    return trimmed;
  }
  return "dev";
}

export const EN_BOOT_CHUNK_PLACEHOLDER = "__NAMESIS_EN_BOOT_CHUNK__";
export const COUNTRY_DEFAULT_LOCALES_PLACEHOLDER = "__NAMESIS_COUNTRY_DEFAULT_LOCALES__";

const SAFE_COUNTRY_CODE_REGEX = /^[A-Z]{2,3}$/;

export function transformCountryDefaultLocalesHtml(
  html: string,
  countries: Readonly<Record<string, { readonly defaultLocale: string }>> = SHARED_COUNTRIES,
): string {
  const entries: string[] = [];
  for (const [rawCode, config] of Object.entries(countries)) {
    const code = rawCode.trim().toUpperCase();
    const locale =
      config?.defaultLocale === "en" ? "en" : config?.defaultLocale === "he" ? "he" : "";
    if (SAFE_COUNTRY_CODE_REGEX.test(code) && locale) {
      entries.push(`${code}:${locale}`);
    }
  }
  return html.replaceAll(COUNTRY_DEFAULT_LOCALES_PLACEHOLDER, entries.join(","));
}

function countryDefaultLocalesHtmlPlugin(): Plugin {
  return {
    name: "namesis-country-default-locales-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return transformCountryDefaultLocalesHtml(html, SHARED_COUNTRIES);
      },
    },
  };
}

export function transformEnglishBootPreloadHtml(html: string, enChunkHref?: string | null): string {
  const safeHref =
    typeof enChunkHref === "string" && /^\/?[A-Za-z0-9._/-]+\.js$/.test(enChunkHref)
      ? enChunkHref
      : "";
  return html.replaceAll(EN_BOOT_CHUNK_PLACEHOLDER, safeHref);
}

function englishBootPreloadHtmlPlugin(): Plugin {
  let normalizedBase = "/";
  return {
    name: "namesis-english-boot-preload-html",
    configResolved(config) {
      normalizedBase = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        let enChunkHref = "";
        if (ctx.bundle) {
          for (const item of Object.values(ctx.bundle)) {
            if (
              item.type === "chunk" &&
              !item.isEntry &&
              Object.keys(item.modules).some((id) =>
                id.replace(/\\/g, "/").endsWith("src/i18n/en.ts"),
              )
            ) {
              enChunkHref = `${normalizedBase}${item.fileName}`;
              break;
            }
          }
        }
        return transformEnglishBootPreloadHtml(html, enChunkHref);
      },
    },
  };
}

function releaseShaHtmlPlugin(releaseSha: string): Plugin {
  return {
    name: "namesis-release-sha-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html.replace(/__NAMESIS_RELEASE__/g, releaseSha);
      },
    },
  };
}

function stripHtmlCommentsPlugin(): Plugin {
  return {
    name: "namesis-strip-html-comments",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return html
          .replace(/<!--[\s\S]*?-->\s*\n?/g, "")
          .replace(/^[ \t]*\/\/[^\n]*\n/gm, "")
          .replace(/^[ \t]+/gm, "")
          .replace(/\n{2,}/g, "\n")
          .replace(
            /(<script\s+type="application\/ld\+json">)([\s\S]*?)(<\/script>)/g,
            (_, open: string, json: string, close: string) =>
              `${open}${JSON.stringify(JSON.parse(json))}${close}`,
          )
          .replace(
            /(<script(?![^>]*(?:\bsrc\b|application\/ld\+json))[^>]*>)([\s\S]*?)(<\/script>)/g,
            (full, open: string, code: string, close: string) => {
              const trimmed = code.trim();
              if (!trimmed) return full;
              if (trimmed.includes("enBootHref")) {
                const enBootDecl = trimmed.match(/var enBootHref = "[^"]*";/);
                const localesDecl = trimmed.match(/var countryLocalesRaw = "[^"]*";/);
                if (!enBootDecl || !localesDecl) return full;
                const stripped = trimmed.replace(enBootDecl[0], "").replace(localesDecl[0], "");
                const minified = minifySync("prepaint.js", stripped, {
                  compress: true,
                  mangle: true,
                });
                return minified.errors.length === 0
                  ? `${open}(function(){${enBootDecl[0]}${localesDecl[0]}${minified.code.trim()}})()${close}`
                  : full;
              }
              const minified = minifySync("inline.js", trimmed, {
                compress: true,
                mangle: true,
              });
              return minified.errors.length === 0 ? `${open}${minified.code.trim()}${close}` : full;
            },
          );
      },
    },
  };
}

const OFFLINE_PACK_CACHE_PREFIX = "namesis-offline-pack-";
const OFFLINE_PACK_FILENAME = "offline-pack.json";
const SW_OFFLINE_PACK_FILENAME = "sw-offline-pack.js";

const COUNTRY_OFFLINE_PACK_RULES = buildCountryOfflinePackRules(COUNTRY_DATASET_LIST);

const OFFLINE_PACK_ROOT_CHUNK_PATTERNS: readonly RegExp[] = [
  /^assets\/sessionController-[^/]+\.js$/,
  /^assets\/modalLaunchers-[^/]+\.js$/,
  /^assets\/idlePrefetch-[^/]+\.js$/,
  /^assets\/lobby-[^/]+\.js$/,
  /^assets\/countdown-[^/]+\.js$/,
  /^assets\/input-[^/]+\.js$/,
  /^assets\/results-[^/]+\.js$/,
  /^assets\/podium-[^/]+\.js$/,
  /^assets\/howToPlayModal-[^/]+\.js$/,
  /^assets\/iosInstallGuideModal-[^/]+\.js$/,
  /^assets\/hostShortcutsModal-[^/]+\.js$/,
  /^assets\/dailySummaryModal-[^/]+\.js$/,
  /^assets\/statsBackupModal-[^/]+\.js$/,
  /^assets\/dailyHubModal-[^/]+\.js$/,
  /^assets\/dialog-[^/]+\.js$/,
  /^assets\/roundTimerSubbar-[^/]+\.js$/,
  /^assets\/room-[^/]+\.js$/,
  /^assets\/constraints-[^/]+\.js$/,
  /^assets\/scoring-[^/]+\.js$/,
  /^assets\/bots-[^/]+\.js$/,
  /^assets\/database-[^/]+\.js$/,
  /^assets\/daily-[^/]+\.js$/,
  /^assets\/normalize-[^/]+\.js$/,
  ...COUNTRY_OFFLINE_PACK_RULES.rootChunkPatterns,
  /^assets\/deferredHe-[^/]+\.js$/,
  /^assets\/deferredEn-[^/]+\.js$/,
  /^assets\/dailyChallengeBanner-[^/]+\.js$/,
  /^assets\/dailyArchiveResumeStrip-[^/]+\.js$/,
  /^assets\/dailyArchive-[^/]+\.js$/,
  /^assets\/soloCareerStrip-[^/]+\.js$/,
  /^assets\/scorecardShareButton-[^/]+\.js$/,
  /^assets\/shareIntents-[^/]+\.js$/,
  /^assets\/confetti-[^/]+\.js$/,
  /^assets\/canvas-confetti-[^/]+\.js$/,
  /^assets\/audio-[^/]+\.js$/,
  /^assets\/calibration-[^/]+\.js$/,
  /^assets\/matchRecorder-[^/]+\.js$/,
  /^assets\/namesLoader-[^/]+\.js$/,
  /^assets\/countryMeta-[^/]+\.js$/,
  /^assets\/roundBadges-[^/]+\.js$/,
  /^assets\/stickyOffsetObserver-[^/]+\.js$/,
  /^assets\/bidi-[^/]+\.js$/,
  /^assets\/lucide-deferred-[^/]+\.js$/,
  /^assets\/rolldown-runtime-[^/]+\.js$/,
  /^assets\/refresh-cw-[^/]+\.js$/,
  /^assets\/triangle-exclamation-point-[^/]+\.js$/,
];

const OFFLINE_PACK_ASSET_PATTERNS: readonly RegExp[] = [
  ...COUNTRY_OFFLINE_PACK_RULES.assetPatterns,
  /^assets\/rubik-[^/]+\.woff2$/i,
];

const OFFLINE_PACK_EXCLUDED_PATTERNS: readonly RegExp[] = [
  /\.map$/i,
  /^assets\/name-insights-/i,
  ...COUNTRY_OFFLINE_PACK_RULES.excludedPatterns,
  /^assets\/peerjs-/i,
  /^assets\/hostTransport(?:Bridge)?-/i,
  /^assets\/clientTransport-/i,
  /^assets\/transportHelpers-/i,
  /^assets\/qrcode-/i,
  /^assets\/web-vitals-/i,
  // Already precached in Workbox precacheAndRoute (Home app shell)
  /^assets\/index-[^/]+\.(?:js|css)$/,
  /^assets\/types-[^/]+\.js$/,
  /^assets\/bootBridge-[^/]+\.js$/,
  /^assets\/storageKeys-[^/]+\.js$/,
  /^assets\/storage-[^/]+\.js$/,
  /^assets\/dailyRarity-[^/]+\.js$/,
  /^assets\/i18n-[^/]+\.js$/,
  /^assets\/en-[^/]+\.js$/,
  /^assets\/dom-[^/]+\.js$/,
  /^assets\/announcer-[^/]+\.js$/,
  /^assets\/lazyLoader-[^/]+\.js$/,
  /^assets\/componentLoaders-[^/]+\.js$/,
  /^assets\/hostStatusBanner-[^/]+\.js$/,
  /^assets\/countryPicker-[^/]+\.js$/,
];

function isExcludedFromOfflinePack(fileName: string): boolean {
  return OFFLINE_PACK_EXCLUDED_PATTERNS.some((pattern) => pattern.test(fileName));
}

function offlinePackManifestPlugin(): Plugin {
  let normalizedBase = "/";
  return {
    name: "namesis-offline-pack-manifest",
    configResolved(config) {
      normalizedBase = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },
    generateBundle(_options, bundle) {
      const includedFiles = new Set<string>();
      const chunkQueue: string[] = [];

      for (const item of Object.values(bundle)) {
        if (isExcludedFromOfflinePack(item.fileName)) continue;
        if (item.type === "chunk") {
          if (OFFLINE_PACK_ROOT_CHUNK_PATTERNS.some((pattern) => pattern.test(item.fileName))) {
            chunkQueue.push(item.fileName);
          }
          continue;
        }
        if (
          item.type === "asset" &&
          OFFLINE_PACK_ASSET_PATTERNS.some((pattern) => pattern.test(item.fileName))
        ) {
          includedFiles.add(item.fileName);
        }
      }

      const visitedChunks = new Set<string>();
      while (chunkQueue.length > 0) {
        const fileName = chunkQueue.pop();
        if (!fileName || visitedChunks.has(fileName)) continue;
        visitedChunks.add(fileName);
        if (isExcludedFromOfflinePack(fileName)) continue;
        const item = bundle[fileName];
        if (item?.type !== "chunk") continue;
        includedFiles.add(fileName);
        for (const importedFile of item.imports) {
          if (!visitedChunks.has(importedFile) && !isExcludedFromOfflinePack(importedFile)) {
            chunkQueue.push(importedFile);
          }
        }
        const importedCss = (item as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata
          ?.importedCss;
        if (importedCss) {
          for (const cssFile of importedCss) {
            if (!isExcludedFromOfflinePack(cssFile)) {
              includedFiles.add(cssFile);
            }
          }
        }
      }

      const urls = [...includedFiles]
        .sort((a, b) => a.localeCompare(b))
        .map((file) => `${normalizedBase}${file}`);

      const manifestJson = JSON.stringify(
        {
          version: 1,
          urls,
        },
        null,
        2,
      );

      this.emitFile({
        type: "asset",
        fileName: OFFLINE_PACK_FILENAME,
        source: `${manifestJson}\n`,
      });

      const swOfflinePackScript = [
        "// Purge legacy duplicate offline-pack, superseded per-country dataset/insights, and Google Fonts cache buckets when a new service worker activates.",
        'self.addEventListener("activate", (event) => {',
        "  event.waitUntil(",
        "    caches.keys().then((cacheNames) =>",
        "      Promise.all(",
        "        cacheNames",
        `          .filter((name) => name.startsWith(${JSON.stringify(OFFLINE_PACK_CACHE_PREFIX)}) || /^namesis-names-db-[a-z0-9-]+-v[12]$/.test(name) || /^namesis-name-insights-[a-z0-9-]+-v1$/.test(name) || name === "namesis-google-fonts-stylesheets-v1" || name === "namesis-google-fonts-webfonts-v1")`,
        "          .map((name) => caches.delete(name)),",
        "      ),",
        "    ),",
        "  );",
        "});",
        "",
      ].join("\n");

      this.emitFile({
        type: "asset",
        fileName: SW_OFFLINE_PACK_FILENAME,
        source: swOfflinePackScript,
      });
    },
  };
}

const BUILD_RELEASE_SHA = resolveBuildReleaseSha();

export const VITEST_NODE_TEST_INCLUDES = [
  "server/**/*.test.ts",
  "src/data/caIeDatasets.test.ts",
  "src/data/chAtDatasets.test.ts",
  "src/data/ukFrDatasets.test.ts",
  "src/engine/calibration.parity.test.ts",
  "src/ui/overscrollBehavior.test.ts",
  "tests/audio-slider-contrast.test.ts",
  "tests/bundle-split.test.ts",
  "tests/canonical-origin-html.test.ts",
  "tests/check-architecture.test.ts",
  "tests/check-internal-exports.test.ts",
  "tests/check-staged-hygiene.test.ts",
  "tests/crawl-assets.test.ts",
  "tests/english-boot-preload.test.ts",
  "tests/gcloudignore.test.ts",
  "tests/netlify-edge-social-preview.test.ts",
  "tests/og-image.test.ts",
  "tests/pre-commit-config.test.ts",
  "tests/programmatic-focus-outline.test.ts",
  "tests/pwa-service-worker.test.ts",
  "tests/readme-sync.test.ts",
  "tests/smoke-check-server.test.ts",
  "tests/sync-branch-protection.test.ts",
  "tests/sync-monitoring.test.ts",
  "tests/ui-module-graph.test.ts",
  "tests/vitest-projects.test.ts",
] as const;

export default defineConfig({
  base: "/",
  define: {
    __NAMESIS_RELEASE__: JSON.stringify(BUILD_RELEASE_SHA),
  },
  plugins: [
    tailwindcss(),
    canonicalOriginHtmlPlugin(),
    countryDefaultLocalesHtmlPlugin(),
    englishBootPreloadHtmlPlugin(),
    releaseShaHtmlPlugin(BUILD_RELEASE_SHA),
    stripHtmlCommentsPlugin(),
    nameInsightsShardsPlugin(),
    countryNamesDbAssetsPlugin(),
    offlinePackManifestPlugin(),
    ...guardPwaForInMemoryBuild(
      VitePWA({
        strategies: "generateSW",
        registerType: "prompt",
        injectRegister: false,
        manifest: false,
        filename: "sw.js",
        workbox: {
          importScripts: [`/${SW_OFFLINE_PACK_FILENAME}`],
          globPatterns: [
            "index.html",
            "manifest.webmanifest",
            "manifest.en.webmanifest",
            "favicon.svg",
            "assets/index-*.{js,css}",
            "assets/types-*.js",
            "assets/bootBridge-*.js",
            "assets/storageKeys-*.js",
            "assets/storage-*.js",
            "assets/dailyRarity-*.js",
            "assets/i18n-*.js",
            "assets/en-*.js",
            "assets/dom-*.js",
            "assets/announcer-*.js",
            "assets/lazyLoader-*.js",
            "assets/componentLoaders-*.js",
            "assets/hostStatusBanner-*.js",
            "assets/countryPicker-*.js",
          ],
          globIgnores: [
            "**/*.map",
            "**/name-insights-*-shard-*.json",
            "**/name-insights-shards-*.js",
            ...buildCountryWorkboxGlobIgnores(COUNTRY_DATASET_LIST),
            "**/peerjs-*.js",
            "**/hostTransport-*.js",
            "**/qrcode-*.js",
            "**/clientTransport-*.js",
            "**/transportHelpers-*.js",
            "**/web-vitals-*.js",
            "offline-pack.json",
            "sw-offline-pack.js",
            "og-image.*",
            "robots.txt",
            "sitemap.xml",
          ],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: false,
          navigateFallback: "/index.html",
          navigateFallbackDenylist: [
            /^\/api(?:\/|$)/,
            /^\/privacy(?:\/|$)/,
            /^\/sitemap\.xml$/,
            /^\/robots\.txt$/,
            /^\/offline-pack\.json$/,
          ],
          runtimeCaching: [
            {
              urlPattern: ({ sameOrigin, url }) =>
                sameOrigin && /^\/privacy(?:\/|$)/i.test(url.pathname),
              handler: "NetworkFirst",
              options: {
                cacheName: "namesis-privacy-page-v1",
                expiration: {
                  maxEntries: 2,
                  maxAgeSeconds: 2_592_000,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /\/offline-pack\.json$/i,
              handler: "NetworkFirst",
              options: {
                cacheName: "namesis-offline-manifest-v1",
                expiration: {
                  maxEntries: 1,
                  maxAgeSeconds: 2_592_000,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            ...buildCountryInsightsWorkboxRuntimeCaching(COUNTRY_DATASET_LIST),
            ...buildCountryWorkboxRuntimeCaching(COUNTRY_DATASET_LIST),
            {
              urlPattern: /\/assets\/[^/]+\.(?:js|css|woff2)$/i,
              handler: "CacheFirst",
              options: {
                cacheName: "namesis-lazy-assets-v1",
                expiration: {
                  maxEntries: computeLazyAssetsCacheMaxEntries(COUNTRY_DATASET_LIST),
                  maxAgeSeconds: 2_592_000,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /\/(?:icon-192|icon-512|apple-touch-icon)\.png$/i,
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: "namesis-pwa-icons-v1",
                expiration: {
                  maxEntries: 8,
                  maxAgeSeconds: 2_592_000,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
      }),
    ),
  ],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  json: {
    namedExports: false,
  },
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: "hidden",
    rolldownOptions: {
      treeshake: {
        moduleSideEffects: [
          {
            test: /src[\\/]data[\\/](?:countryBootMeta|countryDatasetManifest|countryRegistry|namesMeta|namesStore|namesLoader)\.ts$/,
            sideEffects: false,
          },
          {
            test: /src[\\/]engine[\\/](?:activeConstraintIds|daily|dailyDate|dailyArchive)\.ts$/,
            sideEffects: false,
          },
          {
            test: /src[\\/]network[\\/](?:dailyStats|storage(?:[\\/][^\\/]+)?|matchRecorder|pwaInstallStorage)\.ts$/,
            sideEffects: false,
          },
          {
            test: /(?:src[\\/]types(?:Validators)?|shared[\\/](?:countries|client(?:Message|Primitives)))\.ts$/,
            sideEffects: false,
          },
          {
            test: /src[\\/]ui[\\/](?:dom|domDeferred|confetti|share[\\/]shareSummary)\.ts$/,
            sideEffects: false,
          },
        ],
      },
      output: {
        codeSplitting: {
          groups: [
            {
              name: "types",
              test: /(?:src[\\/]types(?:Validators)?|shared[\\/](?:countries|clientPrimitives)|src[\\/]data[\\/]countryBootMeta|src[\\/]engine[\\/]activeConstraintIds)\.ts$/,
              includeDependenciesRecursively: false,
            },
            {
              name: "bootBridge",
              test: /(?:src[\\/]telemetry[\\/](?:bootBridge|telemetryRegistry|transport|privacy|rumState|sensitiveValues)|shared[\\/]telemetry)\.ts$|vite[\\/]preload-helper\.js$/,
              includeDependenciesRecursively: false,
            },
            {
              name: "storage",
              test: /(?:src[\\/]network[\\/]storage[\\/][^\\/]+|src[\\/]engine[\\/]dailyDate)\.ts$/,
              includeDependenciesRecursively: false,
            },
            ...buildCountryCodeSplittingGroups(COUNTRY_DATASET_LIST),
            ...COUNTRY_DATASET_LIST.map((entry) => ({
              name: `name-insights-shards-${entry.slug}`,
              test: new RegExp(`virtual:name-insights-shards-${entry.slug}$`),
              includeDependenciesRecursively: false,
            })),
            {
              name: "peerjs",
              test: /node_modules[\\/]peerjs[\\/]/,
            },
            {
              name: "qrcode",
              test: /node_modules[\\/]qrcode[\\/]/,
            },
            {
              name: "canvas-confetti",
              test: /node_modules[\\/]canvas-confetti[\\/]/,
            },
            {
              name: "web-vitals",
              test: /node_modules[\\/]web-vitals[\\/]/,
            },
            {
              name: "lucide-deferred",
              test: /node_modules[\\/]lucide[\\/]dist[\\/]esm[\\/]icons[\\/](?:chevron-down|gem|log-out|pause|plus|send|trophy|wifi|zap)\.m?js$/,
            },
          ],
        },
      },
    },
  },
  test: {
    globals: true,
    testTimeout: 15000,
    globalSetup: ["./tests/vitestGlobalSetup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      include: ["src/**/*.ts", "shared/**/*.ts", "server/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "**/*.spec.ts",
        "**/*.d.ts",
        "src/data/namesDb.ts",
        "src/data/unisexNames.ts",
        "src/data/*UnisexNames.ts",
        "src/data/teamNames.ts",
      ],
      thresholds: {
        lines: 90,
        branches: 80,
        functions: 90,
        statements: 88,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          setupFiles: ["./src/data/namesDb.ts", "./tests/setupDeferredModules.ts"],
          include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...VITEST_NODE_TEST_INCLUDES],
        },
      },
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          setupFiles: [],
          include: [...VITEST_NODE_TEST_INCLUDES],
        },
      },
    ],
  },
});
