/// <reference types="vite/client" />

declare module "virtual:name-insights-shards" {
  export const SHARD_URLS: readonly string[];
  export const loadShardInTest:
    | ((shardIndex: number) => Promise<Record<string, readonly number[]>>)
    | undefined;
}
