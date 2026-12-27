// @vitest-environment node
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const DEFERRED_CHUNKS = [
  "names-db",
  "peerjs",
  "qrcode",
  "canvas-confetti",
  "avatar-picker",
  "name-insights-card",
  "room-screens",
] as const;

const UPFRONT_JS_GZIP_LIMIT_BYTES = 70 * 1024;

function extractUpfrontJsFileNames(htmlSource: string): string[] {
  const fileNames = new Set<string>();

  const scriptTags = htmlSource.match(/<script\b[^>]*type="module"[^>]*>/g) ?? [];
  for (const tag of scriptTags) {
    const srcMatch = /\bsrc="([^"]+)"/.exec(tag);
    if (srcMatch?.[1]) {
      fileNames.add(srcMatch[1].replace(/^\/+/, ""));
    }
  }

  const preloadTags = htmlSource.match(/<link\b[^>]*rel="modulepreload"[^>]*>/g) ?? [];
  for (const tag of preloadTags) {
    const hrefMatch = /\bhref="([^"]+)"/.exec(tag);
    if (hrefMatch?.[1]) {
      fileNames.add(hrefMatch[1].replace(/^\/+/, ""));
    }
  }

  return [...fileNames];
}

describe("production bundle split regression guard", () => {
  it("keeps deferred libraries, avatar-picker, name-insights-card, and room-screens out of initial upfront JS (< 70 kB gzip)", async () => {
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

    const modulePreloadTags = htmlSource.match(/<link\b[^>]*rel="modulepreload"[^>]*>/g) ?? [];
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

    // Entry chunk must not inline any of the deferred leaf or post-home modules
    const entryModuleIds = Object.keys(entry.modules);
    expect(entryModuleIds.some((id) => id.includes("namesDbData.json"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/peerjs"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/qrcode"))).toBe(false);
    expect(entryModuleIds.some((id) => id.includes("node_modules/canvas-confetti"))).toBe(false);
    expect(entryModuleIds.some((id) => /components[\\/]avatarPicker\.ts$/.test(id))).toBe(false);
    expect(entryModuleIds.some((id) => /components[\\/]nameInsightsCard\.ts$/.test(id))).toBe(
      false,
    );
    expect(
      entryModuleIds.some((id) =>
        /screens[\\/](?:roomScreens|lobby|countdown|input|results|podium)\.ts$/.test(id),
      ),
    ).toBe(false);

    // Each deferred leaf library and lazy UI bundle must be emitted as its own separate async chunk
    for (const chunkName of DEFERRED_CHUNKS) {
      const chunk = jsChunks.find((c) => !c.isEntry && c.name === chunkName);
      expect(chunk, `Expected separate async chunk "${chunkName}"`).toBeDefined();
    }

    // qrcode chunk must remain decoupled from peerjs
    const qrcodeChunk = jsChunks.find((c) => c.name === "qrcode");
    expect(qrcodeChunk?.imports.some((imp) => imp.includes("peerjs"))).toBe(false);

    // Parse all upfront JS files referenced by dist/index.html (<script type="module"> + modulepreload)
    const upfrontJsFiles = extractUpfrontJsFileNames(htmlSource);
    expect(upfrontJsFiles.length).toBeGreaterThanOrEqual(1);
    expect(upfrontJsFiles).toContain(entry.fileName);

    let totalUpfrontRawBytes = 0;
    let totalUpfrontGzipBytes = 0;
    for (const fileName of upfrontJsFiles) {
      const chunk = jsChunks.find((c) => c.fileName === fileName);
      expect(chunk, `Expected upfront JS chunk "${fileName}" in build output`).toBeDefined();
      if (chunk) {
        totalUpfrontRawBytes += Buffer.byteLength(chunk.code, "utf8");
        totalUpfrontGzipBytes += gzipSync(chunk.code).byteLength;
      }
    }

    expect(totalUpfrontRawBytes).toBeLessThan(270 * 1024);
    expect(totalUpfrontGzipBytes).toBeLessThan(UPFRONT_JS_GZIP_LIMIT_BYTES);
  });
});
