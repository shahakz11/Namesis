/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CANONICAL_ORIGIN?: string;
  readonly VITE_RELEASE_SHA?: string;
  readonly VITE_RUM_ENDPOINT?: string;
  readonly VITE_RUM_SAMPLE_RATE?: string;
  readonly VITE_DIAGNOSTIC_WARN_SAMPLE_RATE?: string;
}

declare const __NAMESIS_RELEASE__: string;

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "virtual:name-insights-shards" {
  import type { GameCountry } from "../shared/countries";
  export function loadShardUrlsForCountry(country: GameCountry): Promise<readonly string[]>;
  export const loadShardInTest:
    | ((
        countryOrIndex: GameCountry | number,
        shardIndex?: number,
      ) => Promise<Record<string, readonly number[]>>)
    | undefined;
}

declare module "virtual:name-insights-shards-*" {
  export const SHARD_URLS: readonly string[];
}

declare module "virtual:names-db-*" {
  export const NAMES_DB_URL: string;
  export const loadNamesDbBinaryInTest: (() => Promise<Uint8Array>) | undefined;
}
