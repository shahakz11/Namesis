// @vitest-environment node
import { existsSync, readFileSync, statSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppServer } from "../server/index.js";
import { DEFAULT_GAME_SETTINGS } from "../src/types.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PUBLIC_DIR = join(REPO_ROOT, "public");
const OG_IMAGE_JPG_PATH = join(PUBLIC_DIR, "og-image.jpg");
const OG_IMAGE_PNG_PATH = join(PUBLIC_DIR, "og-image.png");
const OG_IMAGE_SVG_PATH = join(PUBLIC_DIR, "og-image.svg");
const INDEX_HTML_PATH = join(REPO_ROOT, "index.html");
const VERCEL_JSON_PATH = join(REPO_ROOT, "vercel.json");

const CANONICAL_OG_IMAGE_URL = "https://namesis.netlify.app/og-image.jpg";
const EXPECTED_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";
const MAX_OG_IMAGE_BYTES = 250 * 1024;
const EXPECTED_WIDTH = 1200;
const EXPECTED_HEIGHT = 630;

interface JpegMetadata {
  readonly width: number;
  readonly height: number;
  readonly isProgressive: boolean;
}

function parseJpegMetadata(bytes: Buffer): JpegMetadata {
  expect(bytes.length).toBeGreaterThan(4);
  // SOI (0xFFD8) and EOI (0xFFD9)
  expect(bytes[0]).toBe(0xff);
  expect(bytes[1]).toBe(0xd8);
  expect(bytes[bytes.length - 2]).toBe(0xff);
  expect(bytes[bytes.length - 1]).toBe(0xd9);

  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      break;
    }

    const marker = bytes[offset];
    offset += 1;

    if (marker === undefined || marker === 0xd9 || marker === 0xda) {
      break;
    }
    // Standalone markers without length field (RST0-RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    if (offset + 2 > bytes.length) {
      break;
    }
    const segmentLength = bytes.readUInt16BE(offset);
    if (marker === 0xc0 || marker === 0xc2) {
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return {
        width,
        height,
        isProgressive: marker === 0xc2,
      };
    }

    offset += segmentLength;
  }

  throw new Error("Could not find SOF0/SOF2 frame header in JPEG");
}

function extractMetaContent(
  html: string,
  attrName: "property" | "name",
  attrValue: string,
): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<meta\\s+[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']+)["'][^>]*>`,
    "i",
  );
  const match = html.match(pattern);
  expect(match?.[1], `Missing <meta ${attrName}="${attrValue}">`).toBeDefined();
  return match?.[1] ?? "";
}

async function startTestServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer({ distDir });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolveClosed, rejectClosed) => {
    server.close((err) => {
      if (err) {
        rejectClosed(err);
        return;
      }
      resolveClosed();
    });
  });
}

describe("OpenGraph social preview image asset & metadata", () => {
  let activeServer: Server | null = null;

  afterEach(async () => {
    await stopTestServer(activeServer);
    activeServer = null;
  });

  it("ships public/og-image.jpg as a 1200x630 progressive JPEG under 250 KB and removes public/og-image.png", () => {
    expect(existsSync(OG_IMAGE_JPG_PATH)).toBe(true);
    expect(existsSync(OG_IMAGE_PNG_PATH)).toBe(false);

    const stats = statSync(OG_IMAGE_JPG_PATH);
    expect(stats.size).toBeGreaterThan(0);
    expect(stats.size).toBeLessThan(MAX_OG_IMAGE_BYTES);

    const bytes = readFileSync(OG_IMAGE_JPG_PATH);
    const metadata = parseJpegMetadata(bytes);
    expect(metadata.width).toBe(EXPECTED_WIDTH);
    expect(metadata.height).toBe(EXPECTED_HEIGHT);
    expect(metadata.isProgressive).toBe(true);
  });

  it("keeps public/og-image.svg copy aligned with DEFAULT_GAME_SETTINGS.roundsCount", () => {
    const svg = readFileSync(OG_IMAGE_SVG_PATH, "utf8");
    expect(svg).toContain(`${DEFAULT_GAME_SETTINGS.roundsCount} סיבובים • 30 שניות`);
    expect(svg).not.toContain("3 סיבובים");
  });

  it("configures consistent OpenGraph, Twitter, and JSON-LD image metadata in index.html", () => {
    const html = readFileSync(INDEX_HTML_PATH, "utf8");

    expect(html).not.toContain("og-image.png");
    expect(extractMetaContent(html, "property", "og:image")).toBe(CANONICAL_OG_IMAGE_URL);
    expect(extractMetaContent(html, "property", "og:image:secure_url")).toBe(
      CANONICAL_OG_IMAGE_URL,
    );
    expect(extractMetaContent(html, "property", "og:image:type")).toBe("image/jpeg");
    expect(extractMetaContent(html, "property", "og:image:width")).toBe(String(EXPECTED_WIDTH));
    expect(extractMetaContent(html, "property", "og:image:height")).toBe(String(EXPECTED_HEIGHT));

    const ogAlt = extractMetaContent(html, "property", "og:image:alt");
    expect(ogAlt.length).toBeGreaterThan(0);
    expect(extractMetaContent(html, "name", "twitter:image")).toBe(CANONICAL_OG_IMAGE_URL);
    expect(extractMetaContent(html, "name", "twitter:image:alt")).toBe(ogAlt);

    const jsonLdMatch = html.match(
      /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i,
    );
    expect(jsonLdMatch?.[1]).toBeDefined();
    const jsonLd = JSON.parse(jsonLdMatch?.[1] ?? "{}") as Record<string, unknown>;
    expect(jsonLd["image"]).toBe(CANONICAL_OG_IMAGE_URL);
  });

  it("serves /og-image.jpg from server/index.ts with image/jpeg Content-Type and social cache headers", async () => {
    const started = await startTestServer(PUBLIC_DIR);
    activeServer = started.server;

    const getRes = await fetch(`${started.baseUrl}/og-image.jpg`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/jpeg");
    expect(getRes.headers.get("cache-control")).toBe(EXPECTED_CACHE_CONTROL);
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    const body = Buffer.from(await getRes.arrayBuffer());
    expect(body.length).toBe(statSync(OG_IMAGE_JPG_PATH).size);

    const headRes = await fetch(`${started.baseUrl}/og-image.jpg`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/jpeg");
    expect(headRes.headers.get("cache-control")).toBe(EXPECTED_CACHE_CONTROL);
    expect(await headRes.text()).toBe("");
  });

  it("configures /og-image.jpg Content-Type and Cache-Control headers in vercel.json", () => {
    const raw = readFileSync(VERCEL_JSON_PATH, "utf8");
    expect(raw).not.toContain("og-image.png");

    const vercelConfig = JSON.parse(raw) as {
      headers?: Array<{
        source: string;
        headers: Array<{ key: string; value: string }>;
      }>;
    };

    const ogRule = vercelConfig.headers?.find((entry) => entry.source === "/og-image.jpg");
    expect(ogRule).toBeDefined();

    const getHeader = (key: string): string | undefined =>
      ogRule?.headers.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value;

    expect(getHeader("Content-Type")).toBe("image/jpeg");
    expect(getHeader("Cache-Control")).toBe(EXPECTED_CACHE_CONTROL);
  });
});
