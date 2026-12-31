import type { ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const DEFAULT_STATIC_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_SOCIAL_PREVIEW_CACHE_MAX_BYTES = 4 * 1024 * 1024;

type SupportedEncoding = "br" | "gzip";
type CompressionProfile = "static" | "dynamic";

export const BROTLI_QUALITY = 6;
export const GZIP_LEVEL = 6;
export const DYNAMIC_BROTLI_QUALITY = 2;
export const DYNAMIC_GZIP_LEVEL = 1;

export const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".bin": "application/octet-stream",
};

const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".webmanifest",
  ".xml",
  ".svg",
  ".txt",
  ".bin",
]);

export function isCompressibleExtension(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase());
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "text/event-stream") {
    return false;
  }
  return (
    mediaType === "application/json" ||
    mediaType === "application/javascript" ||
    mediaType === "application/manifest+json" ||
    mediaType === "application/xml" ||
    mediaType === "image/svg+xml" ||
    mediaType.startsWith("text/") ||
    mediaType.endsWith("+json") ||
    mediaType.endsWith("+xml")
  );
}

export function negotiateEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): SupportedEncoding | null {
  const rawHeader = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(",")
    : acceptEncodingHeader;
  if (!rawHeader) {
    return null;
  }

  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const part of rawHeader.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const segments = trimmed.split(";");
    const token = segments[0]?.trim().toLowerCase();
    if (!token) continue;

    let q = 1;
    let validQ = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf("=");
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") continue;
      const rawValue = param.slice(eqIdx + 1).trim();
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawValue)) {
        validQ = false;
        break;
      }
      q = Number(rawValue);
      break;
    }

    if (!validQ) continue;

    if (token === "br") {
      brQ = brQ === undefined ? q : Math.max(brQ, q);
    } else if (token === "gzip" || token === "x-gzip") {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (token === "*") {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveBr = brQ ?? wildcardQ ?? 0;
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0;

  if (effectiveBr <= 0 && effectiveGzip <= 0) {
    return null;
  }
  if (effectiveBr >= effectiveGzip) {
    return "br";
  }
  return "gzip";
}

export async function compressBuffer(
  input: Buffer,
  encoding: SupportedEncoding,
  profile: CompressionProfile = "static",
): Promise<Buffer> {
  if (encoding === "br") {
    const quality = profile === "dynamic" ? DYNAMIC_BROTLI_QUALITY : BROTLI_QUALITY;
    return brotliCompressAsync(input, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
      },
    });
  }
  const level = profile === "dynamic" ? DYNAMIC_GZIP_LEVEL : GZIP_LEVEL;
  return gzipAsync(input, { level });
}

export function appendVaryAcceptEncoding(res: ServerResponse): void {
  const existing = res.getHeader("Vary");
  if (existing === undefined) {
    res.setHeader("Vary", "Accept-Encoding");
    return;
  }
  const existingStr = Array.isArray(existing) ? existing.join(", ") : String(existing);
  const tokens = existingStr.split(",").map((v) => v.trim().toLowerCase());
  if (!tokens.includes("accept-encoding") && !tokens.includes("*")) {
    res.setHeader("Vary", `${existingStr}, Accept-Encoding`);
  }
}

interface StaticAssetMetadata {
  readonly etag: string;
  readonly lastModified: string;
  readonly mtimeMs: number;
}

interface StaticCacheEntry {
  readonly raw: Buffer;
  readonly compressible: boolean;
  readonly etag: string;
  readonly lastModified: string;
  readonly mtimeMs: number;
  br?: Buffer | null;
  gzip?: Buffer | null;
  brPending?: Promise<Buffer | null>;
  gzipPending?: Promise<Buffer | null>;
  totalBytes: number;
}

export class StaticAssetCache {
  private readonly entries = new Map<string, StaticCacheEntry>();
  private currentBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number = DEFAULT_STATIC_CACHE_MAX_BYTES) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): StaticCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(
    key: string,
    raw: Buffer,
    compressible: boolean,
    metadata?: StaticAssetMetadata,
  ): StaticCacheEntry {
    const entry: StaticCacheEntry = {
      raw,
      compressible,
      etag: metadata?.etag ?? "",
      lastModified: metadata?.lastModified ?? "",
      mtimeMs: metadata?.mtimeMs ?? 0,
      totalBytes: raw.byteLength,
    };

    if (this.maxBytes === 0 || raw.byteLength > this.maxBytes) {
      return entry;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.currentBytes -= existing.totalBytes;
      this.entries.delete(key);
    }

    this.entries.set(key, entry);
    this.currentBytes += entry.totalBytes;
    this.evictToFit(key);
    return entry;
  }

  async getCompressedVariant(
    key: string,
    entry: StaticCacheEntry,
    encoding: SupportedEncoding,
  ): Promise<Buffer | null> {
    if (!entry.compressible) {
      return null;
    }

    const cached = encoding === "br" ? entry.br : entry.gzip;
    if (cached !== undefined) {
      return cached;
    }

    const pending = encoding === "br" ? entry.brPending : entry.gzipPending;
    if (pending) {
      return pending;
    }

    const compressionPromise = (async (): Promise<Buffer | null> => {
      const compressed = await compressBuffer(entry.raw, encoding, "static");
      const variant = compressed.byteLength < entry.raw.byteLength ? compressed : null;

      const isStillCached = this.entries.get(key) === entry;
      if (variant === null) {
        if (encoding === "br") {
          entry.br = null;
        } else {
          entry.gzip = null;
        }
        return null;
      }

      if (isStillCached && entry.totalBytes + variant.byteLength <= this.maxBytes) {
        if (encoding === "br") {
          entry.br = variant;
        } else {
          entry.gzip = variant;
        }
        entry.totalBytes += variant.byteLength;
        this.currentBytes += variant.byteLength;
        this.evictToFit(key);
      }

      return variant;
    })();

    if (encoding === "br") {
      entry.brPending = compressionPromise;
    } else {
      entry.gzipPending = compressionPromise;
    }

    try {
      return await compressionPromise;
    } finally {
      if (encoding === "br") {
        entry.brPending = undefined;
      } else {
        entry.gzipPending = undefined;
      }
    }
  }

  private evictToFit(protectedKey: string): void {
    if (this.currentBytes <= this.maxBytes) {
      return;
    }
    for (const [candidateKey, candidateEntry] of this.entries) {
      if (this.currentBytes <= this.maxBytes) {
        break;
      }
      if (candidateKey === protectedKey) {
        continue;
      }
      this.entries.delete(candidateKey);
      this.currentBytes -= candidateEntry.totalBytes;
    }
  }
}
