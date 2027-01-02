// @vitest-environment node
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { getDefaultProductionBuildFixture } from "./viteBuildFixtures.ts";

const DEFERRED_LEAF_CHUNKS = [
  "names-db",
  "names-db-us",
  "names-db-gb",
  "names-db-fr",
  "names-db-ca",
  "names-db-ie",
  "peerjs",
  "qrcode",
  "canvas-confetti",
] as const;

const FORBIDDEN_INITIAL_PRELOAD_SUBSTRINGS = [
  ...DEFERRED_LEAF_CHUNKS,
  "avatar-picker",
  "avatarPicker",
  "name-insights-card",
  "nameInsightsCard",
  "nameInsights",
  "invite-panel",
  "invitePanel",
  "modals",
  "howToPlayModal",
  "iosInstallGuideModal",
  "hostShortcutsModal",
  "dailySummaryModal",
  "statsBackupModal",
  "dailyHubModal",
  "roomModals",
  "hostTransport",
  "clientTransport",
  "lobby",
  "countdown",
  "input",
  "results",
  "podium",
  "unisexNames",
  "usaUnisexNames",
  "ukUnisexNames",
  "frUnisexNames",
  "caUnisexNames",
  "ieUnisexNames",
  "constraints",
  "room",
  "protocol",
  "deferredEn",
  "deferredHe",
  "diagnostics",
  "errorReporter",
  "rum-",
  "pwaInstall",
  "swUpdate",
  "sessionController",
] as const;

const FORBIDDEN_INITIAL_MODULE_SUBSTRINGS = [
  "namesDbData.json",
  "namesDbData.bin",
  "virtual:names-db-",
  "virtual:il-names-db",
  "virtual:usa-names-db",
  "src/data/binaryNamesCodec",
  "src/data/frontCode",
  "src/data/loadIlNamesDb",
  "src/data/usa/",
  "src/data/uk/",
  "src/data/fr/",
  "src/data/ca/",
  "src/data/ie/",
  "src/data/unisexNames",
  "src/data/usaUnisexNames",
  "src/data/ukUnisexNames",
  "src/data/frUnisexNames",
  "src/data/caUnisexNames",
  "src/data/ieUnisexNames",
  "node_modules/peerjs",
  "node_modules/qrcode",
  "node_modules/canvas-confetti",
  "src/ui/components/avatarPicker",
  "src/ui/components/nameInsights",
  "src/ui/components/invitePanel",
  "src/ui/modals",
  "src/network/hostTransport",
  "src/network/clientTransport",
  "src/network/protocol",
  "src/ui/screens/lobby",
  "src/ui/screens/countdown",
  "src/ui/screens/input",
  "src/ui/screens/results",
  "src/ui/screens/podium",
  "src/engine/constraints",
  "src/engine/room",
  "src/engine/scoring",
  "src/engine/database",
  "src/ui/components/reactions",
  "src/ui/components/hostStatusBanner",
  "virtual:name-insights-shards",
  "src/i18n/deferredEn",
  "src/i18n/deferredHe",
  "src/telemetry/diagnostics",
  "src/telemetry/errorReporter",
  "src/telemetry/rum.ts",
  "src/network/matchRecorder",
  "src/network/pwaInstallStorage",
  "src/ui/share/scorecard",
  "src/ui/pwaInstall",
  "src/ui/swUpdate",
  "src/ui/sessionController",
  "src/ui/exitConfirmDialog",
  "src/ui/shadowGuessStore",
  "src/ui/components/screenRecoveryCard",
] as const;

const MAX_INITIAL_JS_GZIP_BYTES = 70 * 1024;
const MAX_IL_LOADER_RAW_BYTES = 10 * 1024;
const MAX_IL_BINARY_RAW_BYTES = 135 * 1024;
const MAX_IL_BINARY_GZIP_BYTES = 55 * 1024;
const MAX_US_LOADER_RAW_BYTES = 10 * 1024;
const MAX_US_BINARY_RAW_BYTES = 560 * 1024;
const MAX_US_BINARY_GZIP_BYTES = 285 * 1024;
const MAX_GB_LOADER_RAW_BYTES = 10 * 1024;
const MAX_GB_BINARY_RAW_BYTES = 260 * 1024;
const MAX_GB_BINARY_GZIP_BYTES = 130 * 1024;
const MAX_FR_LOADER_RAW_BYTES = 10 * 1024;
const MAX_FR_BINARY_RAW_BYTES = 290 * 1024;
const MAX_FR_BINARY_GZIP_BYTES = 145 * 1024;
const MAX_CA_LOADER_RAW_BYTES = 10 * 1024;
const MAX_CA_BINARY_RAW_BYTES = 130 * 1024;
const MAX_CA_BINARY_GZIP_BYTES = 70 * 1024;
const MAX_IE_LOADER_RAW_BYTES = 10 * 1024;
const MAX_IE_BINARY_RAW_BYTES = 50 * 1024;
const MAX_IE_BINARY_GZIP_BYTES = 30 * 1024;

describe("production bundle split regression guard", () => {
  it("keeps initial JS <= 70 KB gzip and excludes deferred screens, transports, modals, and heavy UI from the initial entry graph", async () => {
    const fixture = await getDefaultProductionBuildFixture();

    const htmlAsset = fixture.assets.find((item) => item.fileName === "index.html");
    expect(htmlAsset).toBeDefined();
    const htmlSource = htmlAsset ? fixture.readText(htmlAsset.fileName) : "";

    const scriptSrcs = [
      ...htmlSource.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"[^>]*>/g),
    ]
      .map((match) => match[1] ?? "")
      .filter((src) => src.length > 0);
    const modulePreloadTags = htmlSource.match(/<link[^>]*rel="modulepreload"[^>]*>/g) ?? [];
    const modulePreloadHrefs = modulePreloadTags
      .map((tag) => tag.match(/href="([^"]+)"/)?.[1] ?? "")
      .filter((href) => href.length > 0);

    expect(scriptSrcs.length).toBeGreaterThanOrEqual(1);

    // No deferred screen, transport, modal, or leaf UI chunk may be modulepreloaded
    for (const forbidden of FORBIDDEN_INITIAL_PRELOAD_SUBSTRINGS) {
      expect(
        modulePreloadTags.some((tag) => tag.includes(forbidden)),
        `dist/index.html must not modulepreload "${forbidden}"`,
      ).toBe(false);
    }

    const jsChunks = fixture.chunks;
    const chunkByFileName = new Map(jsChunks.map((chunk) => [chunk.fileName, chunk]));

    const entryChunks = jsChunks.filter((chunk) => chunk.isEntry);
    expect(entryChunks).toHaveLength(1);
    const entry = entryChunks[0];
    if (!entry) {
      throw new Error("Expected exactly one entry chunk");
    }

    // Collect every initial JS chunk referenced by <script type="module"> and <link rel="modulepreload">
    const initialAssetPaths = Array.from(new Set([...scriptSrcs, ...modulePreloadHrefs]));
    let totalInitialRawBytes = 0;
    let totalInitialGzipBytes = 0;

    for (const rawHref of initialAssetPaths) {
      const normalized = rawHref.replace(/^\//, "");
      const chunk = chunkByFileName.get(normalized);
      expect(chunk, `Expected JS chunk for initial asset "${rawHref}"`).toBeDefined();
      if (!chunk) continue;

      totalInitialRawBytes += Buffer.byteLength(chunk.code, "utf8");
      totalInitialGzipBytes += gzipSync(chunk.code, { level: 9 }).byteLength;

      // Neither the entry chunk nor any modulepreloaded chunk may statically import deferred chunks
      for (const forbidden of FORBIDDEN_INITIAL_PRELOAD_SUBSTRINGS) {
        expect(
          chunk.imports.some((imp) => imp.includes(forbidden)),
          `Initial chunk "${chunk.fileName}" must not statically import "${forbidden}"`,
        ).toBe(false);
      }

      // Neither the entry chunk nor any modulepreloaded chunk may inline deferred modules
      const moduleIds = chunk.moduleIds;
      for (const forbiddenModule of FORBIDDEN_INITIAL_MODULE_SUBSTRINGS) {
        expect(
          moduleIds.some((id) => id.replace(/\\/g, "/").includes(forbiddenModule)),
          `Initial chunk "${chunk.fileName}" must not inline "${forbiddenModule}"`,
        ).toBe(false);
      }
    }

    // Combined initial JS across all <script type="module"> and <link rel="modulepreload"> tags <= 70 KB gzip (zlib level 9)
    expect(totalInitialRawBytes).toBeLessThan(200 * 1024);
    expect(totalInitialGzipBytes).toBeLessThanOrEqual(MAX_INITIAL_JS_GZIP_BYTES);

    // Deferred telemetry, PWA install, and SW update modules must be emitted outside the initial graph
    const initialFileNames = new Set(initialAssetPaths.map((href) => href.replace(/^\//, "")));
    const deferredBootModules = [
      "src/telemetry/diagnostics.ts",
      "src/telemetry/errorReporter.ts",
      "src/telemetry/rum.ts",
      "src/ui/pwaInstall.ts",
      "src/ui/swUpdate.ts",
      "src/ui/sessionController.ts",
    ] as const;
    for (const moduleSuffix of deferredBootModules) {
      const asyncChunk = jsChunks.find(
        (c) =>
          !c.isEntry &&
          !initialFileNames.has(c.fileName) &&
          c.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith(moduleSuffix)),
      );
      expect(
        asyncChunk,
        `Expected deferred module "${moduleSuffix}" to be emitted in a non-initial async chunk`,
      ).toBeDefined();
    }

    // Each deferred leaf library must be emitted as its own separate async chunk
    for (const chunkName of DEFERRED_LEAF_CHUNKS) {
      const chunk = jsChunks.find((c) => !c.isEntry && c.name === chunkName);
      expect(chunk, `Expected separate async chunk "${chunkName}"`).toBeDefined();
    }

    // qrcode chunk must remain decoupled from peerjs
    const qrcodeChunk = jsChunks.find((c) => c.name === "qrcode");
    expect(qrcodeChunk?.imports.some((imp) => imp.includes("peerjs"))).toBe(false);

    // Core English (en) and deferred English (deferredEn) must stay in separate async chunks,
    // and core en must never import or inline deferredEn
    const enCoreChunk = jsChunks.find(
      (c) =>
        !c.isEntry && c.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith("src/i18n/en.ts")),
    );
    const deferredEnChunk = jsChunks.find(
      (c) =>
        !c.isEntry &&
        c.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith("src/i18n/deferredEn.ts")),
    );
    expect(enCoreChunk, "Expected separate async chunk for core src/i18n/en.ts").toBeDefined();
    expect(
      deferredEnChunk,
      "Expected separate async chunk for deferred src/i18n/deferredEn.ts",
    ).toBeDefined();
    expect(enCoreChunk?.fileName).not.toBe(deferredEnChunk?.fileName);
    expect(
      enCoreChunk?.imports.some((imp) => imp.includes("deferredEn")) ||
        enCoreChunk?.dynamicImports.some((imp) => imp.includes("deferredEn")),
      "Core en chunk must not import deferredEn",
    ).toBe(false);
    expect(
      (enCoreChunk?.moduleIds ?? []).some((id) =>
        id.replace(/\\/g, "/").includes("src/i18n/deferredEn"),
      ),
      "Core en chunk must not inline src/i18n/deferredEn",
    ).toBe(false);

    // Deferred Hebrew (deferredHe) must be emitted as its own separate async chunk
    // with zero static importers across all lazy UI and entry chunks
    const deferredHeChunk = jsChunks.find(
      (c) =>
        !c.isEntry &&
        c.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith("src/i18n/deferredHe.ts")),
    );
    expect(
      deferredHeChunk,
      "Expected separate async chunk for deferred src/i18n/deferredHe.ts",
    ).toBeDefined();
    expect(deferredHeChunk?.fileName).not.toBe(deferredEnChunk?.fileName);
    const staticDeferredHeImporters = jsChunks.filter(
      (c) => deferredHeChunk && c.imports.includes(deferredHeChunk.fileName),
    );
    expect(
      staticDeferredHeImporters.map((c) => c.fileName),
      "Zero chunks may statically import deferredHe",
    ).toEqual([]);
    for (const chunk of jsChunks) {
      if (chunk.fileName === deferredHeChunk?.fileName) continue;
      expect(
        chunk.moduleIds.some((id) => id.replace(/\\/g, "/").includes("src/i18n/deferredHe")),
        `JS chunk "${chunk.fileName}" must not inline src/i18n/deferredHe`,
      ).toBe(false);
    }

    // Israel names-db JS loader chunk must stay isolated and tiny (< 10 KiB raw)
    // while the dataset payload is emitted as a hashed static .bin asset
    const israelDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db");
    expect(israelDbChunk).toBeDefined();
    expect(israelDbChunk?.imports.some((imp) => imp.includes("names-db-us"))).toBe(false);
    expect(
      (israelDbChunk?.moduleIds ?? []).some((id) =>
        id.replace(/\\/g, "/").includes("src/data/usa/"),
      ),
    ).toBe(false);
    expect(
      (israelDbChunk?.moduleIds ?? []).some((id) =>
        id.replace(/\\/g, "/").includes("namesDbData.json"),
      ),
    ).toBe(false);
    expect([...(israelDbChunk?.exports ?? [])].sort()).toEqual([
      "loadIlNamesDbData",
      "loadIlNamesDbTable",
    ]);
    const israelLoaderRawBytes = Buffer.byteLength(israelDbChunk?.code ?? "", "utf8");
    expect(israelLoaderRawBytes).toBeLessThan(MAX_IL_LOADER_RAW_BYTES);

    // USA names-db-us JS loader chunk must stay isolated and tiny (< 10 KiB raw)
    // while the dataset payload is emitted as a hashed static .bin asset
    const usaDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db-us");
    expect(usaDbChunk).toBeDefined();
    expect(
      usaDbChunk?.imports.some((imp) => imp.includes("names-db") && !imp.includes("names-db-us")),
    ).toBe(false);
    expect(
      (usaDbChunk?.moduleIds ?? []).some((id) =>
        id.replace(/\\/g, "/").includes("namesDbData.json"),
      ),
    ).toBe(false);
    const usaLoaderRawBytes = Buffer.byteLength(usaDbChunk?.code ?? "", "utf8");
    expect(usaLoaderRawBytes).toBeLessThan(MAX_US_LOADER_RAW_BYTES);

    // UK names-db-gb and France names-db-fr JS loader chunks must stay isolated and tiny (< 10 KiB raw)
    const gbDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db-gb");
    expect(gbDbChunk).toBeDefined();
    expect(
      gbDbChunk?.imports.some((imp) => imp.includes("names-db") && !imp.includes("names-db-gb")),
    ).toBe(false);
    expect(Buffer.byteLength(gbDbChunk?.code ?? "", "utf8")).toBeLessThan(MAX_GB_LOADER_RAW_BYTES);

    const frDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db-fr");
    expect(frDbChunk).toBeDefined();
    expect(
      frDbChunk?.imports.some((imp) => imp.includes("names-db") && !imp.includes("names-db-fr")),
    ).toBe(false);
    expect(Buffer.byteLength(frDbChunk?.code ?? "", "utf8")).toBeLessThan(MAX_FR_LOADER_RAW_BYTES);

    // Canada names-db-ca and Ireland names-db-ie JS loader chunks must stay isolated and tiny (< 10 KiB raw)
    const caDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db-ca");
    expect(caDbChunk).toBeDefined();
    expect(
      caDbChunk?.imports.some((imp) => imp.includes("names-db") && !imp.includes("names-db-ca")),
    ).toBe(false);
    expect(Buffer.byteLength(caDbChunk?.code ?? "", "utf8")).toBeLessThan(MAX_CA_LOADER_RAW_BYTES);

    const ieDbChunk = jsChunks.find((c) => !c.isEntry && c.name === "names-db-ie");
    expect(ieDbChunk).toBeDefined();
    expect(
      ieDbChunk?.imports.some((imp) => imp.includes("names-db") && !imp.includes("names-db-ie")),
    ).toBe(false);
    expect(Buffer.byteLength(ieDbChunk?.code ?? "", "utf8")).toBeLessThan(MAX_IE_LOADER_RAW_BYTES);

    // Per-country name insights shards + static IL and US binary dataset assets
    const emittedAssets = fixture.assets;
    const ilBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-il-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(ilBinAssets).toHaveLength(1);
    const ilBinBytes = ilBinAssets[0]
      ? fixture.readBytes(ilBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(ilBinBytes.byteLength).toBeGreaterThan(100 * 1024);
    expect(ilBinBytes.byteLength).toBeLessThan(MAX_IL_BINARY_RAW_BYTES);
    const ilBinGzipBytes = gzipSync(ilBinBytes, { level: 6 }).byteLength;
    expect(ilBinGzipBytes).toBeLessThan(MAX_IL_BINARY_GZIP_BYTES);

    const usaBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-us-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(usaBinAssets).toHaveLength(1);
    const usaBinBytes = usaBinAssets[0]
      ? fixture.readBytes(usaBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(usaBinBytes.byteLength).toBeGreaterThan(400 * 1024);
    expect(usaBinBytes.byteLength).toBeLessThan(MAX_US_BINARY_RAW_BYTES);
    const usaBinGzipBytes = gzipSync(usaBinBytes, { level: 6 }).byteLength;
    expect(usaBinGzipBytes).toBeLessThan(MAX_US_BINARY_GZIP_BYTES);

    const gbBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-gb-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(gbBinAssets).toHaveLength(1);
    const gbBinBytes = gbBinAssets[0]
      ? fixture.readBytes(gbBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(gbBinBytes.byteLength).toBeGreaterThan(150 * 1024);
    expect(gbBinBytes.byteLength).toBeLessThan(MAX_GB_BINARY_RAW_BYTES);
    expect(gzipSync(gbBinBytes, { level: 6 }).byteLength).toBeLessThan(MAX_GB_BINARY_GZIP_BYTES);

    const frBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-fr-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(frBinAssets).toHaveLength(1);
    const frBinBytes = frBinAssets[0]
      ? fixture.readBytes(frBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(frBinBytes.byteLength).toBeGreaterThan(150 * 1024);
    expect(frBinBytes.byteLength).toBeLessThan(MAX_FR_BINARY_RAW_BYTES);
    expect(gzipSync(frBinBytes, { level: 6 }).byteLength).toBeLessThan(MAX_FR_BINARY_GZIP_BYTES);

    const caBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-ca-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(caBinAssets).toHaveLength(1);
    const caBinBytes = caBinAssets[0]
      ? fixture.readBytes(caBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(caBinBytes.byteLength).toBeGreaterThan(80 * 1024);
    expect(caBinBytes.byteLength).toBeLessThan(MAX_CA_BINARY_RAW_BYTES);
    expect(gzipSync(caBinBytes, { level: 6 }).byteLength).toBeLessThan(MAX_CA_BINARY_GZIP_BYTES);

    const ieBinAssets = emittedAssets.filter((asset) =>
      /^assets\/names-db-ie-[^/]+\.bin$/.test(asset.fileName),
    );
    expect(ieBinAssets).toHaveLength(1);
    const ieBinBytes = ieBinAssets[0]
      ? fixture.readBytes(ieBinAssets[0].fileName)
      : Buffer.alloc(0);
    expect(ieBinBytes.byteLength).toBeGreaterThan(25 * 1024);
    expect(ieBinBytes.byteLength).toBeLessThan(MAX_IE_BINARY_RAW_BYTES);
    expect(gzipSync(ieBinBytes, { level: 6 }).byteLength).toBeLessThan(MAX_IE_BINARY_GZIP_BYTES);

    const ilInsightShards = emittedAssets.filter((asset) =>
      /name-insights-il-shard-\d{2}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    const usInsightShards = emittedAssets.filter((asset) =>
      /name-insights-us-shard-\d{3}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    const gbInsightShards = emittedAssets.filter((asset) =>
      /name-insights-gb-shard-\d{2}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    const frInsightShards = emittedAssets.filter((asset) =>
      /name-insights-fr-shard-\d{2}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    const caInsightShards = emittedAssets.filter((asset) =>
      /name-insights-ca-shard-\d{2}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    const ieInsightShards = emittedAssets.filter((asset) =>
      /name-insights-ie-shard-\d{2}(?:-[^./]+)?\.json$/.test(asset.fileName),
    );
    expect(ilInsightShards).toHaveLength(32);
    expect(usInsightShards).toHaveLength(256);
    expect(gbInsightShards).toHaveLength(64);
    expect(frInsightShards).toHaveLength(64);
    expect(caInsightShards).toHaveLength(32);
    expect(ieInsightShards).toHaveLength(16);
    const totalEmittedInsightShards =
      ilInsightShards.length +
      usInsightShards.length +
      gbInsightShards.length +
      frInsightShards.length +
      caInsightShards.length +
      ieInsightShards.length;
    expect(totalEmittedInsightShards).toBe(464);
    expect(totalEmittedInsightShards).toBeLessThan(550);

    // Each country's shard URL manifest must be emitted in its own lazy async chunk,
    // never statically imported by initial chunks or inlined into the shared nameInsights chunk
    const expectedShardManifestChunks = [
      { chunkName: "name-insights-shards-il", slug: "il" },
      { chunkName: "name-insights-shards-us", slug: "us" },
      { chunkName: "name-insights-shards-gb", slug: "gb" },
      { chunkName: "name-insights-shards-fr", slug: "fr" },
      { chunkName: "name-insights-shards-ca", slug: "ca" },
      { chunkName: "name-insights-shards-ie", slug: "ie" },
    ] as const;
    for (const { chunkName, slug } of expectedShardManifestChunks) {
      const manifestChunk = jsChunks.find((c) => !c.isEntry && c.name === chunkName);
      expect(manifestChunk, `Expected lazy shard manifest chunk "${chunkName}"`).toBeDefined();
      expect(initialFileNames.has(manifestChunk?.fileName ?? "")).toBe(false);
      expect(manifestChunk?.code).toContain(`name-insights-${slug}-shard-`);
      for (const other of expectedShardManifestChunks) {
        if (other.slug === slug) continue;
        expect(
          manifestChunk?.code.includes(`name-insights-${other.slug}-shard-`),
          `Shard manifest chunk "${chunkName}" must not inline "${other.slug}" shard URLs`,
        ).toBe(false);
      }
    }
    const nameInsightsChunk = jsChunks.find(
      (c) =>
        !c.isEntry &&
        c.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith("src/data/nameInsights.ts")),
    );
    expect(
      nameInsightsChunk,
      "Expected async chunk containing src/data/nameInsights.ts",
    ).toBeDefined();
    for (const { chunkName, slug } of expectedShardManifestChunks) {
      expect(
        nameInsightsChunk?.imports.some((imp) => imp.includes(chunkName)),
        `nameInsights chunk must not statically import "${chunkName}"`,
      ).toBe(false);
      expect(
        nameInsightsChunk?.code.includes(`name-insights-${slug}-shard-`),
        `nameInsights chunk must not inline "${slug}" shard URLs`,
      ).toBe(false);
    }

    // Ensure monolithic insights JSONs are never inlined into any JS chunk
    for (const chunk of jsChunks) {
      const moduleIds = chunk.moduleIds;
      expect(
        moduleIds.some((id) => id.replace(/\\/g, "/").includes("nameInsightsData.json")),
        `JS chunk "${chunk.fileName}" must not inline monolithic nameInsightsData`,
      ).toBe(false);
      expect(
        chunk.code.includes("sourceMappingURL="),
        `JS chunk "${chunk.fileName}" must use hidden sourcemaps without sourceMappingURL`,
      ).toBe(false);
    }

    // Hidden sourcemaps must emit .map files for private CI archival
    const emittedSourceMaps = emittedAssets.filter((asset) => asset.fileName.endsWith(".map"));
    expect(emittedSourceMaps.length).toBeGreaterThan(0);
  }, 60_000);

  it("emits separate per-modal chunks without a monolithic modals bundle and keeps lightweight modals decoupled from heavy domains", async () => {
    const fixture = await getDefaultProductionBuildFixture();
    const jsChunks = fixture.chunks;

    // No monolithic assets/modals-*.js chunk may be emitted
    const monolithicModalsChunks = jsChunks.filter((chunk) =>
      /^assets\/modals-[^/]+\.js$/.test(chunk.fileName),
    );
    expect(
      monolithicModalsChunks.map((c) => c.fileName),
      "Expected no monolithic assets/modals-*.js chunk",
    ).toEqual([]);

    const expectedModalChunks = [
      "howToPlayModal",
      "iosInstallGuideModal",
      "hostShortcutsModal",
      "dailySummaryModal",
      "statsBackupModal",
      "dailyHubModal",
      "roomModals",
    ] as const;

    const modalChunkByName = new Map<string, (typeof jsChunks)[number]>();
    for (const chunkName of expectedModalChunks) {
      const chunk = jsChunks.find(
        (c) => !c.isEntry && new RegExp(`^assets/${chunkName}-[^/]+\\.js$`).test(c.fileName),
      );
      expect(chunk, `Expected separate hashed JS chunk for "${chunkName}"`).toBeDefined();
      if (chunk) {
        modalChunkByName.set(chunkName, chunk);
      }
    }

    const dialogChunk = jsChunks.find(
      (c) => !c.isEntry && /^assets\/dialog-[^/]+\.js$/.test(c.fileName),
    );
    expect(dialogChunk, "Expected shared dialog chunk").toBeDefined();

    // Lightweight modal chunks must not statically import dailyHubModal, statsBackup, or roomModals
    const lightweightModals = [
      "howToPlayModal",
      "iosInstallGuideModal",
      "hostShortcutsModal",
    ] as const;
    const forbiddenHeavyModalImports = ["dailyHubModal", "statsBackup", "roomModals"] as const;
    for (const modalName of lightweightModals) {
      const chunk = modalChunkByName.get(modalName);
      expect(chunk).toBeDefined();
      if (!chunk) continue;
      for (const forbidden of forbiddenHeavyModalImports) {
        expect(
          chunk.imports.some((imp) => imp.includes(forbidden)),
          `Lightweight modal chunk "${chunk.fileName}" must not statically import "${forbidden}"`,
        ).toBe(false);
        expect(
          chunk.moduleIds.some((id) => id.replace(/\\/g, "/").includes(forbidden)),
          `Lightweight modal chunk "${chunk.fileName}" must not inline "${forbidden}"`,
        ).toBe(false);
      }
    }

    // dailyHubModal must not statically import or inline statsBackup (fallback uses dynamic import)
    const dailyHubChunk = modalChunkByName.get("dailyHubModal");
    expect(dailyHubChunk).toBeDefined();
    if (dailyHubChunk) {
      expect(
        dailyHubChunk.imports.some((imp) => imp.includes("statsBackup")),
        `dailyHubModal chunk "${dailyHubChunk.fileName}" must not statically import "statsBackup"`,
      ).toBe(false);
      expect(
        dailyHubChunk.moduleIds.some((id) => id.replace(/\\/g, "/").includes("statsBackup")),
        `dailyHubModal chunk "${dailyHubChunk.fileName}" must not inline "statsBackup"`,
      ).toBe(false);
    }

    // howToPlayModal + shared dialog must stay under 12 KB raw and 4 KB gzip L9,
    // and must not statically import dailyArchive, scorecardShareButton, constraints, or invitePanel
    const howToPlayChunk = modalChunkByName.get("howToPlayModal");
    expect(howToPlayChunk).toBeDefined();
    if (howToPlayChunk && dialogChunk) {
      const combinedRaw =
        Buffer.byteLength(howToPlayChunk.code, "utf8") +
        Buffer.byteLength(dialogChunk.code, "utf8");
      const combinedGzip =
        gzipSync(howToPlayChunk.code, { level: 9 }).byteLength +
        gzipSync(dialogChunk.code, { level: 9 }).byteLength;
      expect(combinedRaw).toBeLessThan(12 * 1024);
      expect(combinedGzip).toBeLessThan(4 * 1024);

      for (const forbidden of [
        "dailyArchive",
        "scorecardShareButton",
        "constraints",
        "invitePanel",
      ] as const) {
        expect(
          howToPlayChunk.imports.some((imp) => imp.includes(forbidden)),
          `howToPlayModal chunk must not statically import "${forbidden}"`,
        ).toBe(false);
      }
    }

    // roomModals must not statically import dailyArchive, scorecardShareButton, constraints, or statsBackup
    const roomModalsChunk = modalChunkByName.get("roomModals");
    expect(roomModalsChunk).toBeDefined();
    if (roomModalsChunk) {
      for (const forbidden of [
        "dailyArchive",
        "scorecardShareButton",
        "constraints",
        "statsBackup",
      ] as const) {
        expect(
          roomModalsChunk.imports.some((imp) => imp.includes(forbidden)),
          `roomModals chunk must not statically import "${forbidden}"`,
        ).toBe(false);
      }
    }
  }, 60_000);
});
