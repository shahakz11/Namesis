import type { RedisClientLike, RedisPipelineLike } from "../../server/store.js";

/**
 * In-memory Redis protocol & Lua script emulator for deterministic unit and
 * multi-instance integration testing without requiring a live redis-server.
 */
export class FakeRedisServer implements RedisClientLike {
  status: string = "ready";
  readonly hashes = new Map<string, Map<string, string>>();
  readonly sets = new Map<string, Set<string>>();
  readonly expiresAt = new Map<string, number>();
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  pingResponse: string | Error | "hang" = "PONG";
  quitError: Error | null = null;
  quitCount = 0;
  disconnectCount = 0;
  hgetCount = 0;
  hmgetCount = 0;
  evalCount = 0;
  casSetEvalCount = 0;
  casConflictCount = 0;
  incrByEvalCount = 0;
  inboxQuotaReserveEvalCount = 0;
  inboxQuotaDecrementEvalCount = 0;
  inboxQuotaReconcileEvalCount = 0;
  deleteEvalCount = 0;
  listEvalCount = 0;
  pipelineCount = 0;
  pipelinedCommandCount = 0;
  roundTripCount = 0;
  simulatedRttMs = 0;
  pipelineExecOverride: (() => Promise<Array<[Error | null, unknown]> | null>) | null = null;
  pipelineErrorAtIndex: { index: number; error: Error } | null = null;
  keysCommandCalled = false;

  resetMetrics(): void {
    this.hgetCount = 0;
    this.hmgetCount = 0;
    this.evalCount = 0;
    this.casSetEvalCount = 0;
    this.casConflictCount = 0;
    this.incrByEvalCount = 0;
    this.inboxQuotaReserveEvalCount = 0;
    this.inboxQuotaDecrementEvalCount = 0;
    this.inboxQuotaReconcileEvalCount = 0;
    this.deleteEvalCount = 0;
    this.listEvalCount = 0;
    this.pipelineCount = 0;
    this.pipelinedCommandCount = 0;
    this.roundTripCount = 0;
  }

  private async maybeDelayRtt(): Promise<void> {
    if (this.simulatedRttMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.simulatedRttMs));
    }
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event);
    if (!list) return;
    for (const fn of list) {
      fn(...args);
    }
  }

  private purgeIfExpired(key: string): boolean {
    const exp = this.expiresAt.get(key);
    if (exp !== undefined && Date.now() >= exp) {
      this.hashes.delete(key);
      this.sets.delete(key);
      this.expiresAt.delete(key);
      return true;
    }
    return false;
  }

  private exists(key: string): boolean {
    if (this.purgeIfExpired(key)) return false;
    return this.hashes.has(key) || this.sets.has(key);
  }

  private pttl(key: string): number {
    if (!this.exists(key)) return -2;
    const exp = this.expiresAt.get(key);
    if (exp === undefined) return -1;
    return Math.max(0, exp - Date.now());
  }

  private pexpire(key: string, ttlMs: number): void {
    if (this.exists(key) && ttlMs > 0) {
      this.expiresAt.set(key, Date.now() + ttlMs);
    }
  }

  private hgetSync(key: string, field: string): string | null {
    if (this.purgeIfExpired(key)) return null;
    const hash = this.hashes.get(key);
    return hash?.get(field) ?? null;
  }

  private rebuildInboxQuotaHash(
    quotaKey: string,
    idxInboxKey: string,
    blobPrefix: string,
    inboxPrefix: string,
  ): { hash: Map<string, string>; total: number } {
    this.purgeIfExpired(idxInboxKey);
    const members = this.sets.get(idxInboxKey);
    let total = 0;
    const bySender = new Map<string, number>();
    if (members) {
      for (const member of Array.from(members)) {
        if (!member.startsWith(inboxPrefix)) continue;
        if (this.exists(`${blobPrefix}${member}`)) {
          total += 1;
          const id = member.slice(inboxPrefix.length);
          const match = /^[^_]+_[^_]+_([0-9a-f]{16})_/.exec(id);
          const tag = match?.[1];
          if (tag) {
            bySender.set(tag, (bySender.get(tag) ?? 0) + 1);
          }
        } else {
          members.delete(member);
        }
      }
    }
    const hash = new Map<string, string>();
    hash.set("total", String(total));
    for (const [tag, count] of bySender) {
      hash.set(`s:${tag}`, String(count));
    }
    this.hashes.set(quotaKey, hash);
    return { hash, total };
  }

  private touchIndexSet(setKey: string, logicalKey: string, indexTtlMs: number): void {
    this.purgeIfExpired(setKey);
    let set = this.sets.get(setKey);
    if (!set) {
      set = new Set<string>();
      this.sets.set(setKey, set);
    }
    set.add(logicalKey);
    if (indexTtlMs > 0 && this.pttl(setKey) < indexTtlMs) {
      this.pexpire(setKey, indexTtlMs);
    }
  }

  async hget(key: string, field: string): Promise<string | null> {
    await this.maybeDelayRtt();
    this.roundTripCount += 1;
    this.hgetCount += 1;
    return this.hgetSync(key, field);
  }

  async hmget(key: string, ...fields: string[]): Promise<Array<string | null>> {
    await this.maybeDelayRtt();
    this.roundTripCount += 1;
    this.hmgetCount += 1;
    if (this.purgeIfExpired(key)) {
      return fields.map(() => null);
    }
    const hash = this.hashes.get(key);
    return fields.map((f) => hash?.get(f) ?? null);
  }

  private evalSync(script: string, numkeys: number, ...args: Array<string | number>): unknown {
    this.evalCount += 1;
    if (script.includes("'KEYS'") || script.includes('"KEYS"')) {
      this.keysCommandCalled = true;
    }

    const keys = args.slice(0, numkeys).map(String);
    const argv = args.slice(numkeys);

    // CAS_SET_LUA
    if (script.includes("local currentEtag = redis.call('HGET', blobKey, 'e')")) {
      this.casSetEvalCount += 1;
      const blobKey = keys[0] ?? "";
      const value = String(argv[0] ?? "");
      const newEtag = String(argv[1] ?? "");
      const mode = String(argv[2] ?? "always");
      const expectedEtag = String(argv[3] ?? "");
      const ttlMs = Number(argv[4] ?? 0);
      const logicalKey = String(argv[5] ?? "");
      const indexTtlMs = Number(argv[6] ?? 0);
      const auxMode = String(argv[7] ?? "none");
      const idleTtlMs = Number(argv[8] ?? 0);

      this.purgeIfExpired(blobKey);
      const currentEtag = this.hashes.get(blobKey)?.get("e") ?? null;

      if (mode === "onlyIfNew" && currentEtag !== null) {
        this.casConflictCount += 1;
        return 0;
      }
      if (mode === "onlyIfMatch" && (currentEtag === null || currentEtag !== expectedEtag)) {
        this.casConflictCount += 1;
        return 0;
      }

      let effectiveTtlMs = ttlMs;
      let indexStart = 1;
      if (auxMode === "meta") {
        indexStart = 2;
        const clientSetKey = keys[1] ?? "";
        this.purgeIfExpired(clientSetKey);
        const clientCount = this.sets.get(clientSetKey)?.size ?? 0;
        if (idleTtlMs > 0 && clientCount === 0) {
          effectiveTtlMs = idleTtlMs;
        }
      } else if (auxMode === "client") {
        indexStart = 2;
        const metaBlobKey = keys[1] ?? "";
        if (ttlMs > 0 && this.exists(metaBlobKey)) {
          this.pexpire(metaBlobKey, ttlMs);
        }
      }

      let hash = this.hashes.get(blobKey);
      if (!hash) {
        hash = new Map<string, string>();
        this.hashes.set(blobKey, hash);
      }
      hash.set("v", value);
      hash.set("e", newEtag);
      if (effectiveTtlMs > 0) {
        this.pexpire(blobKey, effectiveTtlMs);
      }

      for (let i = indexStart; i < keys.length; i += 1) {
        this.touchIndexSet(keys[i] ?? "", logicalKey, indexTtlMs);
      }

      return 1;
    }

    // INCR_BY_LUA
    if (script.includes("redis.call('HINCRBY', blobKey, 'v', delta)")) {
      this.incrByEvalCount += 1;
      const blobKey = keys[0] ?? "";
      const delta = Math.trunc(Number(argv[0] ?? 0));
      const newEtag = String(argv[1] ?? "");
      const ttlMs = Number(argv[2] ?? 0);
      const logicalKey = String(argv[3] ?? "");
      const indexTtlMs = Number(argv[4] ?? 0);

      this.purgeIfExpired(blobKey);
      let hash = this.hashes.get(blobKey);
      if (!hash) {
        hash = new Map<string, string>();
        this.hashes.set(blobKey, hash);
      }
      const existingRaw = hash.get("v");
      let current = 0;
      if (existingRaw !== undefined) {
        if (!/^-?\d+$/.test(existingRaw)) {
          throw new Error("ERR hash value is not an integer");
        }
        current = Number.parseInt(existingRaw, 10);
      }
      const nextVal = current + delta;
      hash.set("v", String(nextVal));
      hash.set("e", newEtag);

      if (ttlMs > 0 && this.pttl(blobKey) < 0) {
        this.pexpire(blobKey, ttlMs);
      }

      for (let i = 1; i < keys.length; i += 1) {
        this.touchIndexSet(keys[i] ?? "", logicalKey, indexTtlMs);
      }

      return nextVal;
    }

    // INBOX_QUOTA_RESERVE_SCRIPT
    if (script.includes("return {'inbox_full', curTotal, curSender}")) {
      this.inboxQuotaReserveEvalCount += 1;
      const quotaKey = keys[0] ?? "";
      const idxAllKey = keys[1] ?? "";
      const idxInboxKey = keys[2] ?? "";
      const senderTag = String(argv[0] ?? "");
      const maxTotal = Number(argv[1] ?? 0);
      const maxPerSender = Number(argv[2] ?? 0);
      const ttlMs = Number(argv[3] ?? 0);
      const logicalKey = String(argv[4] ?? "");
      const indexTtlMs = Number(argv[5] ?? 0);
      const blobPrefix = String(argv[6] ?? "");
      const inboxPrefix = String(argv[7] ?? "");

      let rebuilt = false;
      if (!this.exists(quotaKey)) {
        rebuilt = true;
        this.rebuildInboxQuotaHash(quotaKey, idxInboxKey, blobPrefix, inboxPrefix);
      }

      const hash = this.hashes.get(quotaKey) ?? new Map<string, string>();
      this.hashes.set(quotaKey, hash);
      const curTotal = Number.parseInt(hash.get("total") ?? "0", 10) || 0;
      const senderField = `s:${senderTag}`;
      const curSender = Number.parseInt(hash.get(senderField) ?? "0", 10) || 0;

      const touchMeta = (): void => {
        if (ttlMs > 0) {
          this.pexpire(quotaKey, ttlMs);
        }
        this.touchIndexSet(idxAllKey, logicalKey, indexTtlMs);
      };

      if (curTotal >= maxTotal) {
        if (rebuilt) touchMeta();
        return ["inbox_full", curTotal, curSender];
      }
      if (curSender >= maxPerSender) {
        if (rebuilt) touchMeta();
        return ["sender_quota_exceeded", curTotal, curSender];
      }

      const nextTotal = curTotal + 1;
      const nextSender = curSender + 1;
      hash.set("total", String(nextTotal));
      hash.set(senderField, String(nextSender));
      touchMeta();
      return ["reserved", nextTotal, nextSender];
    }

    // INBOX_QUOTA_DECREMENT_SCRIPT
    if (script.includes("local nextTotal = curTotal - totalDelta")) {
      this.inboxQuotaDecrementEvalCount += 1;
      const quotaKey = keys[0] ?? "";
      const idxAllKey = keys[1] ?? "";
      const totalDelta = Number(argv[0] ?? 0);
      const ttlMs = Number(argv[1] ?? 0);
      const logicalKey = String(argv[2] ?? "");
      const indexTtlMs = Number(argv[3] ?? 0);

      if (!this.exists(quotaKey)) {
        return 0;
      }
      const hash = this.hashes.get(quotaKey);
      if (!hash) {
        return 0;
      }
      const curTotal = Number.parseInt(hash.get("total") ?? "0", 10) || 0;
      const nextTotal = Math.max(0, curTotal - totalDelta);
      hash.set("total", String(nextTotal));

      for (let i = 4; i < argv.length; i += 2) {
        const tag = String(argv[i] ?? "");
        const delta = Number(argv[i + 1] ?? 0);
        if (tag && delta > 0) {
          const field = `s:${tag}`;
          const curSender = Number.parseInt(hash.get(field) ?? "0", 10) || 0;
          const nextSender = curSender - delta;
          if (nextSender <= 0) {
            hash.delete(field);
          } else {
            hash.set(field, String(nextSender));
          }
        }
      }

      if (ttlMs > 0) {
        this.pexpire(quotaKey, ttlMs);
      }
      this.touchIndexSet(idxAllKey, logicalKey, indexTtlMs);
      return nextTotal;
    }

    // INBOX_QUOTA_RECONCILE_SCRIPT
    if (script.includes("redis.call('DEL', quotaKey)")) {
      this.inboxQuotaReconcileEvalCount += 1;
      const quotaKey = keys[0] ?? "";
      const idxAllKey = keys[1] ?? "";
      const idxInboxKey = keys[2] ?? "";
      const ttlMs = Number(argv[0] ?? 0);
      const logicalKey = String(argv[1] ?? "");
      const indexTtlMs = Number(argv[2] ?? 0);
      const blobPrefix = String(argv[3] ?? "");
      const inboxPrefix = String(argv[4] ?? "");

      this.hashes.delete(quotaKey);
      this.sets.delete(quotaKey);
      this.expiresAt.delete(quotaKey);

      const { total } = this.rebuildInboxQuotaHash(quotaKey, idxInboxKey, blobPrefix, inboxPrefix);
      if (ttlMs > 0) {
        this.pexpire(quotaKey, ttlMs);
      }
      this.touchIndexSet(idxAllKey, logicalKey, indexTtlMs);
      return total;
    }

    // DELETE_LUA
    if (script.includes("redis.call('DEL', KEYS[1])")) {
      this.deleteEvalCount += 1;
      const blobKey = keys[0] ?? "";
      const logicalKey = String(argv[0] ?? "");
      this.hashes.delete(blobKey);
      this.sets.delete(blobKey);
      this.expiresAt.delete(blobKey);
      for (let i = 1; i < keys.length; i += 1) {
        const setKey = keys[i] ?? "";
        this.sets.get(setKey)?.delete(logicalKey);
      }
      return 1;
    }

    // LIST_SET_LUA
    if (script.includes("local members = redis.call('SMEMBERS', setKey)")) {
      this.listEvalCount += 1;
      const setKey = keys[0] ?? "";
      const blobPrefix = String(argv[0] ?? "");
      const matchPrefix = String(argv[1] ?? "");
      this.purgeIfExpired(setKey);
      const set = this.sets.get(setKey);
      if (!set) return [];
      const result: string[] = [];
      for (const member of Array.from(set)) {
        if (matchPrefix.length === 0 || member.startsWith(matchPrefix)) {
          if (this.exists(`${blobPrefix}${member}`)) {
            result.push(member);
          } else {
            set.delete(member);
          }
        }
      }
      return result;
    }

    // PRUNE_ACTIVE_ROOMS_SCRIPT
    if (script.includes("redis.call('SSCAN', setKey")) {
      const setKey = keys[0] ?? "";
      const keyPrefix = String(argv[0] ?? "");
      const maxScan = Number(argv[1] ?? 512);
      this.purgeIfExpired(setKey);
      const set = this.sets.get(setKey);
      if (!set) return 0;
      let checked = 0;
      for (const member of Array.from(set)) {
        if (checked >= maxScan) break;
        checked += 1;
        const match = /^room:([^:]+):meta$/.exec(member);
        if (!match) {
          set.delete(member);
        } else {
          const blobKey = `${keyPrefix}{room:${match[1]}}:blob:${member}`;
          if (!this.exists(blobKey)) {
            set.delete(member);
          }
        }
      }
      return set.size;
    }

    throw new Error("Unsupported Lua script in FakeRedisServer");
  }

  async eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
    await this.maybeDelayRtt();
    this.roundTripCount += 1;
    return this.evalSync(script, numkeys, ...args);
  }

  pipeline(): RedisPipelineLike {
    const server = this;
    const queued: Array<
      | { kind: "hget"; key: string; field: string }
      | { kind: "eval"; script: string; numkeys: number; args: Array<string | number> }
    > = [];
    const pipe: RedisPipelineLike = {
      hget(key: string, field: string) {
        queued.push({ kind: "hget", key, field });
        return this;
      },
      eval(script: string, numkeys: number, ...args: Array<string | number>) {
        queued.push({ kind: "eval", script, numkeys, args });
        return this;
      },
      async exec(): Promise<Array<[Error | null, unknown]> | null> {
        await server.maybeDelayRtt();
        server.roundTripCount += 1;
        server.pipelineCount += 1;
        server.pipelinedCommandCount += queued.length;

        if (server.pipelineExecOverride) {
          return server.pipelineExecOverride();
        }

        const results: Array<[Error | null, unknown]> = [];
        for (let i = 0; i < queued.length; i += 1) {
          const injected = server.pipelineErrorAtIndex;
          if (injected && injected.index === i) {
            results.push([injected.error, null]);
            continue;
          }
          const op = queued[i];
          if (!op) continue;
          try {
            if (op.kind === "hget") {
              results.push([null, server.hgetSync(op.key, op.field)]);
            } else {
              results.push([null, server.evalSync(op.script, op.numkeys, ...op.args)]);
            }
          } catch (err) {
            results.push([err instanceof Error ? err : new Error(String(err)), null]);
          }
        }
        return results;
      },
    };
    return pipe;
  }

  async ping(): Promise<string> {
    if (this.pingResponse === "hang") {
      return new Promise<string>(() => {
        // Intentionally never resolves to test readiness timeout
      });
    }
    if (this.pingResponse instanceof Error) {
      throw this.pingResponse;
    }
    return this.pingResponse;
  }

  async quit(): Promise<string> {
    this.quitCount += 1;
    if (this.quitError) {
      throw this.quitError;
    }
    this.status = "end";
    return "OK";
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.status = "end";
  }
}
