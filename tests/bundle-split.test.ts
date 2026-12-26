// @vitest-environment node
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const DEFERRED_CHUNKS = ["names-db", "peerjs", "qrcode", "canvas-confetti"] as const;

describe("production bundle split regression guard", () => {
  it("keeps names-db, peerjs, qrcode, and canvas-confetti out of the initial entry graph", async () => {
    const result = await build({
      logLevel: "silent",
      build: {
        write: false,
      },
    });

    const outputs = Array.isArray(result)
      ? result.flatMap((item) => ("output" in item ? item.output : []))
      : "output" in result
        ? result.output
        : [];

    const htmlAsset = outputs.find(
      (item) => item.type === "asset" && item.fileName === "index.html",
    );
    expect(htmlAsset).toBeDefined();
    const htmlSource = htmlAsset && htmlAsset.type === "asset" ? String(htmlAsset.source) : "";

    const modulePreloadTags = htmlSource.match(/<link[^>]*rel="modulepreload"[^>]*>/g) ?? [];
    for (const chunkName of DEFERRED_CHUNKS) {
      expect(
        modulePreloadTags.some((tag) => tag.includes(chunkName)),
        `dist/index.html must not modulepreload "${chunkName}"`,
      ).toBe(false);
    }

    const jsChunks = outputs.filter((item) => item.type === "chunk");
    const entryChunks = jsChunks.filter((chunk) => chunk.isEntry);
    expect(entryChunks).toHaveLength(1);
    const entry = entryChunks[0];
    if (!entry) {
      throw new Error("Expected exactly one entry chunk");
    }

    // Entry chunk must not statically import any deferred chunk
    for (const chunkName of DEFERRED_CHUNKS) {
      expect(
        entry.imports.some((imp) => imp.includes(chunkName)),
        `Entry chunk must not statically import "${chunkName}"`,
      ).toBe(false);
    }

    // Entry chunk must not inline any of the deferred leaf modules
    const entryModuleIds = Object.keys(entry.modules);
    expect(entryModuleIds.some((id) => id.includes("namesDbData.json"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/peerjs"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/qrcode"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/canvas-confetti"))).toBe(false);

    // Each deferred leaf library must be emitted as its own separate async chunk
    for (const chunkName of DEFERRED_CHUNKS) {
      const chunk = jsChunks.find((c) => !c.isEntry && c.name === chunkName);
      expect(chunk, `Expected separate async chunk "${chunkName}"`).toBeDefined();
    }

    // qrcode chunk must remain decoupled from peerjs
    const qrcodeChunk = jsChunks.find((c) => c.name === "qrcode");
    expect(qrcodeChunk?.imports.some((imp) => imp.includes("peerjs"))).toBe(false);

    // Sanity check: entry bundle remains lean (well below the pre-optimization 546 KB raw / 166 KB gzip)
    const entryRawBytes = Buffer.byteLength(entry.code, "utf8");
    const entryGzipBytes = gzipSync(entry.code).byteLength;
    expect(entryRawBytes).toBeLessThan(250 * 1024);
    expect(entryGzipBytes).toBeLessThan(72 * 1024);
  });
});
