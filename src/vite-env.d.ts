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
  export const SHARD_URLS_BY_COUNTRY: Readonly<Record<"IL" | "US", readonly string[]>>;
  export const SHARD_URLS: readonly string[];
  export const loadShardInTest:
    | ((
        countryOrIndex: "IL" | "US" | number,
        shardIndex?: number,
      ) => Promise<Record<string, readonly number[]>>)
    | undefined;
}

declare module "virtual:il-names-db" {
  export const IL_NAMES_DB_URL: string;
  export const loadIlNamesDbBinaryInTest: (() => Promise<Uint8Array>) | undefined;
}

declare module "virtual:usa-names-db" {
  export const USA_NAMES_DB_URL: string;
  export const loadUsaNamesDbBinaryInTest: (() => Promise<Uint8Array>) | undefined;
}
