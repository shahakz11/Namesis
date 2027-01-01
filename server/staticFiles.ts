import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { applySecurityHeaders } from "./apiAdapters.js";
import {
  buildSocialPreviewCacheKey,
  type CompiledSocialPreviewTemplate,
  compileSocialPreviewTemplate,
  hasDynamicSocialQuery,
  parseSocialQuery,
  renderSocialPreviewTemplate,
} from "./socialPreview.js";
import {
  appendVaryAcceptEncoding,
  isCompressibleExtension,
  MIME_TYPES,
  negotiateEncoding,
  type StaticAssetCache,
} from "./staticCache.js";

const EXPLICIT_CRAWL_CONTENT_TYPES: Readonly<Record<string, string>> = {
  "/sitemap.xml": "application/xml; charset=utf-8",
  "/robots.txt": "text/plain; charset=utf-8",
};

const ROOT_IMAGE_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";

const ROOT_IMAGE_ASSETS: ReadonlySet<string> = new Set([
  "/favicon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/og-image.jpg",
  "/og-image.png",
  "/og-image.svg",
  "/og-image-en.jpg",
  "/og-image-en.svg",
]);

const SCREENSHOT_IMAGE_PATTERN = /^\/screenshots\/[^/]+\.(?:png|jpe?g|webp)$/i;

const SERVICE_WORKER_ASSET_PATTERN = /^\/(?:sw\.js|sw-offline-pack\.js|workbox(?:-[^/]+)?\.js)$/;

function isScreenshotImageAsset(pathname: string): boolean {
  return SCREENSHOT_IMAGE_PATTERN.test(pathname);
}

function isServiceWorkerAsset(pathname: string): boolean {
  return SERVICE_WORKER_ASSET_PATTERN.test(pathname);
}

export interface StaticFileStat {
  isFile(): boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
}

export type ReadFileFn = (filePath: string) => Promise<Buffer>;

export interface AppServerFsOps {
  readonly stat: (filePath: string) => Promise<StaticFileStat>;
  readonly readFile: ReadFileFn;
  readonly access?: (filePath: string, mode?: number) => Promise<void>;
}

export function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(rootPrefix);
}

export function isNonSpaAssetPath(pathname: string): boolean {
  return (
    pathname === "/assets" ||
    pathname.startsWith("/assets/") ||
    pathname in EXPLICIT_CRAWL_CONTENT_TYPES ||
    isServiceWorkerAsset(pathname) ||
    extname(pathname) !== ""
  );
}

function createWeakEtag(fileStat: StaticFileStat): string {
  return `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;
}

function createContentWeakEtag(content: Buffer): string {
  const digest = createHash("sha256").update(content).digest("base64url").slice(0, 16);
  return `W/"${content.byteLength.toString(16)}-${digest}"`;
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(headerValue: string, etag: string): boolean {
  const trimmed = headerValue.trim();
  if (trimmed === "*") {
    return true;
  }
  const target = stripWeakEtagPrefix(etag);
  return trimmed.split(",").some((candidate) => stripWeakEtagPrefix(candidate) === target);
}

function matchesRequestIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim().length > 0) {
    return matchesIfNoneMatch(ifNoneMatch, etag);
  }
  if (Array.isArray(ifNoneMatch) && ifNoneMatch.length > 0) {
    return matchesIfNoneMatch(ifNoneMatch.join(","), etag);
  }
  return false;
}

function isNotModified(req: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (
    (typeof ifNoneMatch === "string" && ifNoneMatch.trim().length > 0) ||
    (Array.isArray(ifNoneMatch) && ifNoneMatch.length > 0)
  ) {
    return matchesRequestIfNoneMatch(req, etag);
  }

  const ifModifiedSince = req.headers["if-modified-since"];
  if (typeof ifModifiedSince === "string" && ifModifiedSince.trim().length > 0) {
    const sinceMs = Date.parse(ifModifiedSince);
    if (!Number.isNaN(sinceMs)) {
      const fileMtimeSecMs = Math.floor(mtimeMs / 1000) * 1000;
      return fileMtimeSecMs <= sinceMs;
    }
  }

  return false;
}

function getCacheControlForStaticFile(pathname: string, ext: string): string {
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  if (isServiceWorkerAsset(pathname) || pathname === "/offline-pack.json" || ext === ".html") {
    return "no-cache";
  }
  if (ROOT_IMAGE_ASSETS.has(pathname) || isScreenshotImageAsset(pathname)) {
    return ROOT_IMAGE_CACHE_CONTROL;
  }
  if (
    pathname === "/manifest.webmanifest" ||
    pathname === "/manifest.en.webmanifest" ||
    pathname in EXPLICIT_CRAWL_CONTENT_TYPES
  ) {
    return "public, max-age=3600";
  }
  return "public, max-age=3600";
}

export async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  pathname: string,
  cache: StaticAssetCache,
  statFn: AppServerFsOps["stat"],
  readFileFn: ReadFileFn,
  isHead = false,
  existingStat?: StaticFileStat,
): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const contentType =
    EXPLICIT_CRAWL_CONTENT_TYPES[pathname] ?? MIME_TYPES[ext] ?? "application/octet-stream";
  const compressible = isCompressibleExtension(ext);

  let entry = cache.get(filePath);
  let etag: string;
  let lastModified: string;
  let mtimeMs: number;
  let rawSize: number;

  if (entry) {
    etag = entry.etag;
    lastModified = entry.lastModified;
    mtimeMs = entry.mtimeMs;
    rawSize = entry.raw.byteLength;
  } else {
    const fileStat = existingStat ?? (await statFn(filePath));
    etag = createWeakEtag(fileStat);
    lastModified = fileStat.mtime.toUTCString();
    mtimeMs = fileStat.mtimeMs;
    rawSize = fileStat.size;
  }

  applySecurityHeaders(res);
  res.setHeader("Cache-Control", getCacheControlForStaticFile(pathname, ext));
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", lastModified);
  if (compressible) {
    appendVaryAcceptEncoding(res);
  }

  if (isNotModified(req, etag, mtimeMs)) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.setHeader("Content-Type", contentType);

  if (isHead && !entry) {
    res.setHeader("Content-Length", String(rawSize));
    res.statusCode = 200;
    res.end();
    return;
  }

  if (!entry) {
    const data = await readFileFn(filePath);
    entry = cache.set(filePath, data, compressible, { etag, lastModified, mtimeMs });
  }

  let body: Buffer = entry.raw;
  if (entry.compressible) {
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await cache.getCompressedVariant(filePath, entry, encoding);
      if (compressed !== null) {
        res.setHeader("Content-Encoding", encoding);
        body = compressed;
      }
    }
  }

  res.setHeader("Content-Length", String(body.byteLength));
  res.statusCode = 200;

  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

interface IndexHtmlReadabilityOptions {
  readonly indexHtmlPath: string;
  readonly statFn: AppServerFsOps["stat"];
  readonly accessFn: (filePath: string, mode?: number) => Promise<void>;
  readonly cacheMs: number;
  readonly customCheck?: () => Promise<boolean> | boolean;
}

export function createIndexHtmlReadabilityChecker(
  options: IndexHtmlReadabilityOptions,
): () => Promise<boolean> {
  let cachedCheck: { readonly readable: boolean; readonly checkedAtMs: number } | null = null;
  let pendingCheck: Promise<boolean> | null = null;

  return async function checkIndexHtmlReadable(): Promise<boolean> {
    if (options.customCheck) {
      try {
        return Boolean(await options.customCheck());
      } catch {
        // benign-catch: readiness check failure treats dist/index.html as unreadable
        return false;
      }
    }

    if (
      options.cacheMs > 0 &&
      cachedCheck !== null &&
      Date.now() - cachedCheck.checkedAtMs < options.cacheMs
    ) {
      return cachedCheck.readable;
    }

    if (pendingCheck !== null) {
      return pendingCheck;
    }

    const checkPromise = (async (): Promise<boolean> => {
      try {
        const info = await options.statFn(options.indexHtmlPath);
        if (!info.isFile()) {
          return false;
        }
        await options.accessFn(options.indexHtmlPath, fsConstants.R_OK);
        return true;
      } catch {
        // benign-catch: missing or unreadable dist/index.html reports not ready
        return false;
      }
    })();

    pendingCheck = checkPromise;
    try {
      const readable = await checkPromise;
      if (options.cacheMs > 0) {
        cachedCheck = { readable, checkedAtMs: Date.now() };
      }
      return readable;
    } finally {
      pendingCheck = null;
    }
  };
}

interface IndexHtmlHandlerOptions {
  readonly indexHtmlPath: string;
  readonly staticCache: StaticAssetCache;
  readonly socialPreviewCache: StaticAssetCache;
  readonly statFn: AppServerFsOps["stat"];
  readonly readFileFn: ReadFileFn;
}

export function createIndexHtmlHandler(
  options: IndexHtmlHandlerOptions,
): (
  req: IncomingMessage,
  res: ServerResponse,
  searchParams: URLSearchParams,
  isHead: boolean,
) => Promise<void> {
  const { indexHtmlPath, staticCache, socialPreviewCache, statFn, readFileFn } = options;
  let cachedCompiledTemplate: CompiledSocialPreviewTemplate | null = null;
  let compiledTemplatePending: Promise<CompiledSocialPreviewTemplate> | null = null;

  async function loadCompiledIndexHtmlTemplate(): Promise<CompiledSocialPreviewTemplate> {
    if (cachedCompiledTemplate !== null) {
      return cachedCompiledTemplate;
    }
    if (compiledTemplatePending !== null) {
      return compiledTemplatePending;
    }

    const loadPromise = (async (): Promise<CompiledSocialPreviewTemplate> => {
      const cachedEntry = staticCache.get(indexHtmlPath);
      const content = cachedEntry
        ? cachedEntry.raw.toString("utf8")
        : (await readFileFn(indexHtmlPath)).toString("utf8");
      const compiled = compileSocialPreviewTemplate(content);
      cachedCompiledTemplate = compiled;
      return compiled;
    })();

    compiledTemplatePending = loadPromise;
    try {
      return await loadPromise;
    } finally {
      compiledTemplatePending = null;
    }
  }

  return async function serveIndexHtml(
    req: IncomingMessage,
    res: ServerResponse,
    searchParams: URLSearchParams,
    isHead: boolean,
  ): Promise<void> {
    if (searchParams.entries().next().done) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    const parsed = parseSocialQuery(searchParams);
    if (!hasDynamicSocialQuery(parsed)) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    const compiledTemplate = await loadCompiledIndexHtmlTemplate();
    const cacheKey = buildSocialPreviewCacheKey(parsed, compiledTemplate.canonicalOrigin);
    if (cacheKey === null) {
      await serveFile(
        req,
        res,
        indexHtmlPath,
        "/index.html",
        staticCache,
        statFn,
        readFileFn,
        isHead,
      );
      return;
    }

    let entry = socialPreviewCache.get(cacheKey);
    if (!entry) {
      const html = renderSocialPreviewTemplate(compiledTemplate, parsed);
      const raw = Buffer.from(html, "utf8");
      const etag = createContentWeakEtag(raw);
      entry = socialPreviewCache.set(cacheKey, raw, true, {
        etag,
        lastModified: "",
        mtimeMs: 0,
      });
    }

    applySecurityHeaders(res);
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", entry.etag);
    appendVaryAcceptEncoding(res);

    if (matchesRequestIfNoneMatch(req, entry.etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    let body: Buffer = entry.raw;
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding !== null) {
      const compressed = await socialPreviewCache.getCompressedVariant(cacheKey, entry, encoding);
      if (compressed !== null) {
        res.setHeader("Content-Encoding", encoding);
        body = compressed;
      }
    }

    res.setHeader("Content-Length", String(body.byteLength));
    res.statusCode = 200;
    if (isHead) {
      res.end();
      return;
    }
    res.end(body);
  };
}
