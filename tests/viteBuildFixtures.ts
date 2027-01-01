import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { VITEST_BUILD_FIXTURE_ROOT_ENV } from "./vitestGlobalSetup.ts";

export interface ViteBuildFixtureChunkMetadata {
  readonly type: "chunk";
  readonly fileName: string;
  readonly name: string;
  readonly isEntry: boolean;
  readonly imports: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly exports: readonly string[];
  readonly moduleIds: readonly string[];
}

export interface ViteBuildFixtureAssetMetadata {
  readonly type: "asset";
  readonly fileName: string;
}

interface SerializedViteBuildFixtureMetadata {
  readonly chunks: readonly ViteBuildFixtureChunkMetadata[];
  readonly assets: readonly ViteBuildFixtureAssetMetadata[];
}

export interface ViteBuildFixtureChunk extends ViteBuildFixtureChunkMetadata {
  readonly code: string;
}

export interface ViteBuildFixture {
  readonly outDir: string;
  readonly chunks: readonly ViteBuildFixtureChunk[];
  readonly assets: readonly ViteBuildFixtureAssetMetadata[];
  readText(fileName: string): string;
  readBytes(fileName: string): Buffer;
}

const LOCK_POLL_INTERVAL_MS = 100;
const LOCK_TIMEOUT_MS = 120_000;

const inProcessFixtures = new Map<string, Promise<ViteBuildFixture>>();
let inProcessEnvQueue: Promise<unknown> = Promise.resolve();
let fallbackFixtureRoot: string | null = null;

function resolveFixtureRootDir(): string {
  const configuredRoot = process.env[VITEST_BUILD_FIXTURE_ROOT_ENV];
  if (configuredRoot) {
    mkdirSync(configuredRoot, { recursive: true });
    return configuredRoot;
  }

  if (!fallbackFixtureRoot) {
    fallbackFixtureRoot = mkdtempSync(join(tmpdir(), "namesis-vitest-builds-local-"));
    const dirToClean = fallbackFixtureRoot;
    process.once("exit", () => {
      rmSync(dirToClean, { recursive: true, force: true });
    });
  }
  return fallbackFixtureRoot;
}

function hydrateFixture(
  outDir: string,
  metadata: SerializedViteBuildFixtureMetadata,
): ViteBuildFixture {
  const chunks: ViteBuildFixtureChunk[] = metadata.chunks.map((chunk) => ({
    ...chunk,
    code: readFileSync(join(outDir, chunk.fileName), "utf8"),
  }));

  return {
    outDir,
    chunks,
    assets: metadata.assets,
    readText(fileName: string): string {
      return readFileSync(join(outDir, fileName), "utf8");
    },
    readBytes(fileName: string): Buffer {
      return readFileSync(join(outDir, fileName));
    },
  };
}

function loadMetadataFromDisk(metadataPath: string): SerializedViteBuildFixtureMetadata {
  return JSON.parse(readFileSync(metadataPath, "utf8")) as SerializedViteBuildFixtureMetadata;
}

function runWithCanonicalOriginEnv<T>(
  origin: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => {
    const hadOriginal = Object.hasOwn(process.env, "VITE_CANONICAL_ORIGIN");
    const originalValue = process.env["VITE_CANONICAL_ORIGIN"];

    if (origin === undefined) {
      delete process.env["VITE_CANONICAL_ORIGIN"];
    } else {
      process.env["VITE_CANONICAL_ORIGIN"] = origin;
    }

    try {
      return await fn();
    } finally {
      if (!hadOriginal || originalValue === undefined) {
        delete process.env["VITE_CANONICAL_ORIGIN"];
      } else {
        process.env["VITE_CANONICAL_ORIGIN"] = originalValue;
      }
    }
  };

  const next = inProcessEnvQueue.then(run, run);
  inProcessEnvQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function runProductionDiskBuild(
  outDir: string,
  canonicalOrigin: string | undefined,
): Promise<SerializedViteBuildFixtureMetadata> {
  const result = await runWithCanonicalOriginEnv(canonicalOrigin, () =>
    build({
      mode: "production",
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        write: true,
      },
    }),
  );

  const outputs = Array.isArray(result)
    ? result.flatMap((item) => ("output" in item ? item.output : []))
    : "output" in result
      ? result.output
      : [];

  const chunks: ViteBuildFixtureChunkMetadata[] = [];
  const assets: ViteBuildFixtureAssetMetadata[] = [];

  for (const item of outputs) {
    if (item.type === "chunk") {
      chunks.push({
        type: "chunk",
        fileName: item.fileName,
        name: item.name,
        isEntry: item.isEntry,
        imports: [...item.imports],
        dynamicImports: [...item.dynamicImports],
        exports: [...item.exports],
        moduleIds: Object.keys(item.modules),
      });
    } else if (item.type === "asset") {
      assets.push({
        type: "asset",
        fileName: item.fileName,
      });
    }
  }

  return { chunks, assets };
}

function tryAcquireLockDir(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

async function ensureFixtureBuilt(
  cacheKey: string,
  canonicalOrigin: string | undefined,
): Promise<ViteBuildFixture> {
  const rootDir = resolveFixtureRootDir();
  const fixtureDir = join(rootDir, cacheKey);
  const outDir = join(fixtureDir, "dist");
  const metadataPath = join(fixtureDir, "metadata.json");
  const lockDir = join(fixtureDir, ".lock");

  mkdirSync(fixtureDir, { recursive: true });

  if (existsSync(metadataPath)) {
    return hydrateFixture(outDir, loadMetadataFromDisk(metadataPath));
  }

  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    if (existsSync(metadataPath)) {
      return hydrateFixture(outDir, loadMetadataFromDisk(metadataPath));
    }

    if (tryAcquireLockDir(lockDir)) {
      try {
        if (existsSync(metadataPath)) {
          return hydrateFixture(outDir, loadMetadataFromDisk(metadataPath));
        }

        const metadata = await runProductionDiskBuild(outDir, canonicalOrigin);
        const tempMetadataPath = join(fixtureDir, `metadata.${process.pid}.${Date.now()}.tmp`);
        writeFileSync(tempMetadataPath, JSON.stringify(metadata), "utf8");
        renameSync(tempMetadataPath, metadataPath);
        return hydrateFixture(outDir, metadata);
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting ${LOCK_TIMEOUT_MS}ms for shared Vite build fixture "${cacheKey}"`,
      );
    }

    await new Promise<void>((resolveDelay) => {
      setTimeout(resolveDelay, LOCK_POLL_INTERVAL_MS);
    });
  }
}

function getOrCreateFixture(
  cacheKey: string,
  canonicalOrigin: string | undefined,
): Promise<ViteBuildFixture> {
  const existing = inProcessFixtures.get(cacheKey);
  if (existing) {
    return existing;
  }

  const pending = ensureFixtureBuilt(cacheKey, canonicalOrigin).catch((error: unknown) => {
    inProcessFixtures.delete(cacheKey);
    throw error;
  });
  inProcessFixtures.set(cacheKey, pending);
  return pending;
}

export function getDefaultProductionBuildFixture(): Promise<ViteBuildFixture> {
  return getOrCreateFixture("default", undefined);
}

export function getCustomOriginProductionBuildFixture(origin: string): Promise<ViteBuildFixture> {
  const digest = createHash("sha256").update(origin).digest("hex").slice(0, 12);
  return getOrCreateFixture(`origin-${digest}`, origin);
}
