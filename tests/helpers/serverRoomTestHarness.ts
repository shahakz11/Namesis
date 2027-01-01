import { expect } from "vitest";
import handler, {
  type BlobGetWithMetadataResult,
  type BlobListResult,
  type BlobSetOptions,
  type BlobStoreLike,
  type BlobWriteResult,
} from "../../server/room";

export type RoomModule = typeof import("../../server/room");

export interface RecordedBlobOp {
  op: "get" | "getWithMetadata" | "set" | "delete" | "list";
  key: string;
}

export async function post(
  body: Record<string, unknown>,
  clientIp?: string,
): Promise<{
  status: number;
  headers: Headers;
  data: Record<string, unknown>;
}> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await handler(req, clientIp ? { ip: clientIp } : undefined);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return {
    status: res.status,
    headers: res.headers,
    data: (await res.json()) as Record<string, unknown>,
  };
}

export function createWaveTrackingStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string }>;
  resetMetrics: () => void;
  getMetrics: () => { waves: number; ops: RecordedBlobOp[] };
} {
  const backing = new Map<string, { value: string; etag: string }>();
  let etagSeq = 0;
  let inFlight = 0;
  let waves = 0;
  const ops: RecordedBlobOp[] = [];

  async function track<T>(op: RecordedBlobOp["op"], key: string, fn: () => T): Promise<T> {
    if (inFlight === 0) {
      waves += 1;
    }
    inFlight += 1;
    ops.push({ op, key });
    try {
      await Promise.resolve();
      return fn();
    } finally {
      inFlight -= 1;
    }
  }

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      return track("get", key, () => backing.get(key)?.value ?? null);
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      return track("getWithMetadata", key, () => {
        const entry = backing.get(key);
        return entry ? { data: entry.value, etag: entry.etag } : null;
      });
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      return track("set", key, () => {
        const existing = backing.get(key);
        if (options?.onlyIfNew && existing !== undefined) {
          return { modified: false };
        }
        if (options?.onlyIfMatch !== undefined) {
          if (!existing || existing.etag !== options.onlyIfMatch) {
            return { modified: false };
          }
        }
        etagSeq += 1;
        backing.set(key, { value, etag: `"wave-${etagSeq}"` });
        return { modified: true };
      });
    },
    async delete(key: string): Promise<void> {
      return track("delete", key, () => {
        backing.delete(key);
      });
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      return track("list", prefix, () => {
        const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
        return { blobs: keys.map((key) => ({ key })) };
      });
    },
  };

  return {
    store,
    backing,
    resetMetrics: () => {
      waves = 0;
      ops.length = 0;
    },
    getMetrics: () => ({ waves, ops: [...ops] }),
  };
}

export function createSharedBlobStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string }>;
} {
  const backing = new Map<string, { value: string; etag: string }>();
  let etagSeq = 0;

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      return backing.get(key)?.value ?? null;
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      const entry = backing.get(key);
      return entry ? { data: entry.value, etag: entry.etag } : null;
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      const existing = backing.get(key);
      if (options?.onlyIfNew && existing !== undefined) {
        return { modified: false };
      }
      if (options?.onlyIfMatch !== undefined) {
        if (!existing || existing.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
      }
      etagSeq += 1;
      backing.set(key, { value, etag: `"shared-${etagSeq}"` });
      return { modified: true };
    },
    async delete(key: string): Promise<void> {
      backing.delete(key);
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      const keys = [...backing.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      return { blobs: keys.map((key) => ({ key })) };
    },
  };

  return { store, backing };
}

export async function postToInstance(
  mod: RoomModule,
  body: Record<string, unknown>,
  clientIp?: string,
): Promise<{
  status: number;
  headers: Headers;
  data: Record<string, unknown>;
}> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const req = new Request("https://namesis.netlify.app/api/room", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const res = await mod.default(req, clientIp ? { ip: clientIp } : undefined);
  return {
    status: res.status,
    headers: res.headers,
    data: (await res.json()) as Record<string, unknown>,
  };
}

export function createBatchCapableSharedStore(): {
  store: BlobStoreLike;
  backing: Map<string, { value: string; etag: string; expiresAt?: number }>;
  counts: {
    get: number;
    getObject: number;
    mget: number;
    mgetObjects: number;
    delete: number;
    mdel: number;
    incrBy: number;
  };
  resetCounts: () => void;
} {
  const backing = new Map<string, { value: string; etag: string; expiresAt?: number }>();
  let etagSeq = 0;
  const counts = {
    get: 0,
    getObject: 0,
    mget: 0,
    mgetObjects: 0,
    delete: 0,
    mdel: 0,
    incrBy: 0,
  };

  const getAliveEntry = (key: string) => {
    const entry = backing.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      backing.delete(key);
      return undefined;
    }
    return entry;
  };

  const store: BlobStoreLike = {
    async get(key: string): Promise<string | null> {
      counts.get += 1;
      return getAliveEntry(key)?.value ?? null;
    },
    async getWithMetadata(key: string): Promise<BlobGetWithMetadataResult | null> {
      const entry = getAliveEntry(key);
      return entry ? { data: entry.value, etag: entry.etag } : null;
    },
    async getObject<T = unknown>(key: string): Promise<T | null> {
      counts.getObject += 1;
      const entry = getAliveEntry(key);
      return entry ? (JSON.parse(entry.value) as T) : null;
    },
    async set(key: string, value: string, options?: BlobSetOptions): Promise<BlobWriteResult> {
      const existing = getAliveEntry(key);
      if (options?.onlyIfNew && existing !== undefined) {
        return { modified: false };
      }
      if (options?.onlyIfMatch !== undefined) {
        if (!existing || existing.etag !== options.onlyIfMatch) {
          return { modified: false };
        }
      }
      etagSeq += 1;
      backing.set(key, { value, etag: `"batch-${etagSeq}"` });
      return { modified: true };
    },
    async mget(keys: readonly string[]): Promise<Array<string | null>> {
      counts.mget += 1;
      return keys.map((key) => getAliveEntry(key)?.value ?? null);
    },
    async mgetObjects<T = unknown>(keys: readonly string[]): Promise<Array<T | null>> {
      counts.mgetObjects += 1;
      return keys.map((key) => {
        const entry = getAliveEntry(key);
        return entry ? (JSON.parse(entry.value) as T) : null;
      });
    },
    async delete(key: string): Promise<void> {
      counts.delete += 1;
      backing.delete(key);
    },
    async mdel(keys: readonly string[]): Promise<void> {
      counts.mdel += 1;
      for (const key of keys) {
        backing.delete(key);
      }
    },
    async incrBy(key: string, delta: number, options?: { ttlMs?: number }): Promise<number> {
      counts.incrBy += 1;
      const now = Date.now();
      const existing = getAliveEntry(key);
      const current = existing ? Number(JSON.parse(existing.value)) : 0;
      const next = (Number.isFinite(current) ? current : 0) + delta;
      const expiresAt =
        existing?.expiresAt ??
        (options?.ttlMs !== undefined && options.ttlMs > 0 ? now + options.ttlMs : undefined);
      etagSeq += 1;
      backing.set(key, {
        value: JSON.stringify(next),
        etag: `"batch-${etagSeq}"`,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
      return next;
    },
    async list(options?: { prefix?: string }): Promise<BlobListResult> {
      const prefix = options?.prefix ?? "";
      const keys = [...backing.keys()]
        .filter((k) => getAliveEntry(k) !== undefined && (!prefix || k.startsWith(prefix)))
        .sort();
      return { blobs: keys.map((key) => ({ key })) };
    },
  };

  return {
    store,
    backing,
    counts,
    resetCounts: () => {
      counts.get = 0;
      counts.getObject = 0;
      counts.mget = 0;
      counts.mgetObjects = 0;
      counts.delete = 0;
      counts.mdel = 0;
      counts.incrBy = 0;
    },
  };
}
