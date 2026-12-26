import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import type { ViteUserConfig } from "vitest/config";
import {
  formatShardId,
  NAME_INSIGHTS_SHARD_COUNT,
  partitionNameInsightsData,
} from "./src/data/nameInsightsShard";

declare module "vite" {
  interface UserConfig {
    test?: ViteUserConfig["test"];
  }
}

const VIRTUAL_SHARDS_ID = "virtual:name-insights-shards";
const RESOLVED_VIRTUAL_SHARDS_ID = `\0${VIRTUAL_SHARDS_ID}`;
const DEV_SHARD_PREFIX = "__name-insights-shards/";
const INSIGHTS_DATA_PATH = resolve(__dirname, "src/data/nameInsightsData.json");

function nameInsightsShardsPlugin(): Plugin {
  let isBuild = false;
  let isTest = false;
  let normalizedBase = "/";
  let cachedShardStrings: string[] | null = null;

  const getShardStrings = (): string[] => {
    if (!cachedShardStrings) {
      const rawText = readFileSync(INSIGHTS_DATA_PATH, "utf8");
      const rawData = JSON.parse(rawText) as Record<string, readonly number[]>;
      const shards = partitionNameInsightsData(rawData);
      cachedShardStrings = shards.map((shard) => JSON.stringify(shard));
    }
    return cachedShardStrings;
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
      return null;
    },

    load(id) {
      if (id !== RESOLVED_VIRTUAL_SHARDS_ID) {
        return null;
      }

      if (isBuild) {
        const shardStrings = getShardStrings();
        const urlExpressions = shardStrings.map((source, index) => {
          const refId = this.emitFile({
            type: "asset",
            name: `name-insights-shard-${formatShardId(index)}.json`,
            source,
          });
          return `import.meta.ROLLUP_FILE_URL_${refId}`;
        });
        return [
          `export const SHARD_URLS = [${urlExpressions.join(", ")}];`,
          "export const loadShardInTest = undefined;",
        ].join("\n");
      }

      const urls = Array.from(
        { length: NAME_INSIGHTS_SHARD_COUNT },
        (_, index) => `${normalizedBase}${DEV_SHARD_PREFIX}${formatShardId(index)}.json`,
      );

      if (isTest) {
        const dataPathLiteral = JSON.stringify(INSIGHTS_DATA_PATH);
        const shardUtilLiteral = JSON.stringify(
          resolve(__dirname, "src/data/nameInsightsShard.ts"),
        );
        return [
          'import { readFileSync } from "node:fs";',
          `import { partitionNameInsightsData } from ${shardUtilLiteral};`,
          `export const SHARD_URLS = ${JSON.stringify(urls)};`,
          "let testShardStrings = null;",
          "export async function loadShardInTest(shardIndex) {",
          "  if (!testShardStrings) {",
          `    const raw = JSON.parse(readFileSync(${dataPathLiteral}, "utf8"));`,
          "    testShardStrings = partitionNameInsightsData(raw).map((s) => JSON.stringify(s));",
          "  }",
          "  const json = testShardStrings[shardIndex];",
          '  if (typeof json !== "string") {',
          "    throw new Error(`Invalid name insights shard index: ${shardIndex}`);",
          "  }",
          "  return JSON.parse(json);",
          "}",
        ].join("\n");
      }

      return [
        `export const SHARD_URLS = ${JSON.stringify(urls)};`,
        "export const loadShardInTest = undefined;",
      ].join("\n");
    },

    configureServer(server) {
      const routePrefix = `${normalizedBase}${DEV_SHARD_PREFIX}`;
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (!reqPath.startsWith(routePrefix) || !reqPath.endsWith(".json")) {
          next();
          return;
        }
        const idText = reqPath.slice(routePrefix.length, -".json".length);
        if (!/^\d{2}$/.test(idText)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const shardIndex = Number.parseInt(idText, 10);
        const shardStrings = getShardStrings();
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
      if (resolve(ctx.file) === INSIGHTS_DATA_PATH) {
        cachedShardStrings = null;
      }
    },
  };
}

export default defineConfig({
  base: "/",
  plugins: [tailwindcss(), nameInsightsShardsPlugin()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("src/data/namesDbData") || id.endsWith("/src/data/namesDb.ts")) {
            return "names-db";
          }
          if (id.includes("node_modules/peerjs")) {
            return "peerjs";
          }
          if (id.includes("node_modules/qrcode")) {
            return "qrcode";
          }
          if (id.includes("node_modules/canvas-confetti")) {
            return "canvas-confetti";
          }
          if (id.includes("commonjsHelpers")) {
            return "cjs-helpers";
          }
          if (id.includes("src/ui/components/avatarPicker")) {
            return "avatar-picker";
          }
          if (
            id.includes("src/ui/components/nameInsightsCard") ||
            id.includes("src/data/nameInsights") ||
            id.includes("virtual:name-insights-shards")
          ) {
            return "name-insights";
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    testTimeout: 15000,
    setupFiles: ["./src/data/namesDb.ts"],
    include: ["src/**/*.test.ts", "tests/**/*.test.ts", "netlify/**/*.test.ts"],
  },
});
