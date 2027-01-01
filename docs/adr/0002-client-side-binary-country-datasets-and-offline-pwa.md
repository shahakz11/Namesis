# 0002: Client-Side Binary Country Datasets & Offline PWA

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `src/data/`, `shared/countries.ts`, `vite.config.ts`

## Context

Namesis validates first names and computes rarity scores in real time across **6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)** defined in `shared/countries.ts` and `src/data/countryDatasetManifest.ts`, plus post-round demographic breakdowns (gender split, sector split where available, and decade trends).

Validating every guess over a backend API would add round-trip latency, require hosting and scaling registry databases, and break offline Solo and Daily Challenge play. Conversely, shipping all six countries' raw JSON registries and full demographic histories in the initial JavaScript bundle would bloat first-load size and slow mobile startup.

## Decision Drivers

- **Instant, offline-capable validation:** Name lookups and rarity scoring must run locally in milliseconds without network round trips (with a 2.5s live `data.gov.il` fallback only on `IL` registry misses).
- **Small initial bundle & lazy country loading:** Users playing one country should not download the other five countries' registries or insight datasets up front.
- **Single source of truth for build and runtime:** Adding or updating a country should automatically drive Vite virtual modules, Rolldown chunk groups, offline-pack rules, and Workbox caching.
- **Safe PWA updates:** Active party rounds must never be disrupted mid-game by an unexpected Service Worker reload.

## Considered Options

1. **Front-coded NFCB v1 `.bin` datasets + sharded insights + Rolldown groups + `VitePWA` (`registerType: "prompt"`) (Chosen):** Compile compact binary name tables and sharded demographic JSON files driven by `src/data/countryDatasetManifest.ts`, code-split per country, and cache at runtime via Workbox.
2. **Server-side name lookup API:** Keeps client bundles tiny, but breaks offline Solo/Daily play, adds server latency on every guess, and couples static hosting (Netlify/Vercel) to a mandatory backend database.
3. **Raw JSON datasets imported directly into the main JS bundle:** Simplest to wire, but inflates JavaScript parse/compile time and forces every user to download all six countries' datasets on first visit.
4. **`VitePWA` with `registerType: "autoUpdate"` (`skipWaiting: true`):** Simplifies update rollout, but risks activating a new Service Worker mid-round and breaking lazy chunk fetches or interrupting live multiplayer sessions.

## Decision Outcome

Chosen option: **Client-side front-coded binary `.bin` datasets, sharded demographic insights, manifest-driven Rolldown code-splitting, and prompt-driven `VitePWA`**.

- **NFCB v1 binary codec (`src/data/binaryNamesCodec.ts`):** All 6 country registries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`) are stored as compact `.bin` payloads with a 9-byte header (`"NFCB"` magic, version `1`, 32-bit little-endian entry count), UTF-8 newline-delimited front-coded names, a `0x00` separator, and unsigned LEB128 varint counts.
- **Sharded demographic insights (`src/data/countryDatasetManifest.ts`, `vite.config.ts`):** Insight payloads are split into deterministic shards at build time by `nameInsightsShardsPlugin` (`64` shards for `IL`, `CA`, `IE`; `128` for `GB`, `FR`; `256` for `US`), reading raw JSON for `IL` (`src/data/nameInsightsData.json`) and Brotli-compressed `.json.br` sources for `US`, `GB`, `FR`, `CA`, and `IE`.
- **Single manifest drives build & caching (`src/data/countryDatasetManifest.ts`):** `COUNTRY_DATASET_MANIFEST` feeds `countryNamesDbAssetsPlugin`, Rolldown `codeSplitting.groups` (`buildCountryCodeSplittingGroups`), `offlinePackManifestPlugin` (`offline-pack.json` with `IL` as `"default"` and `US`/`GB`/`FR`/`CA`/`IE` as `"on-demand"`), Workbox `globIgnores`, and `CacheFirst` runtime caching rules (`namesis-names-db-<slug>-v2`, `namesis-name-insights-<slug>-v1`).
- **Prompt-controlled PWA (`vite.config.ts`):** `VitePWA` uses `strategies: "generateSW"`, `registerType: "prompt"`, `skipWaiting: false`, `clientsClaim: true`, and `injectRegister: false` (registered explicitly by `src/ui/swUpdate.ts`), plus `sw-offline-pack.js` to purge legacy cache buckets on activation.

## Consequences

### Positive

- First load downloads only the core app shell; country `.bin` registries and individual insight shards load on demand and are cached locally via Workbox `CacheFirst` rules.
- `NFCB` v1 front-coding + LEB128 varints eliminate JSON parsing overhead for tens of thousands of names while remaining fast to decode in the browser.
- Adding a new country is centralized in `shared/countries.ts` and `src/data/countryDatasetManifest.ts`, preventing drift between Vite build plugins, Rolldown chunks, and Service Worker rules.
- `registerType: "prompt"` with `skipWaiting: false` lets users finish active rounds before applying an update.

### Negative

- Custom Vite plugins (`countryNamesDbAssetsPlugin`, `nameInsightsShardsPlugin`, `offlinePackManifestPlugin`) and virtual modules (`virtual:names-db-<slug>`, `virtual:name-insights-shards-<slug>`) increase build configuration complexity in `vite.config.ts`.
- Updating country data requires regenerating `.bin` / `.json.br` artifacts and verifying cache-versioning rules (`DATASET_CACHE_VERSION`, `INSIGHTS_CACHE_VERSION`).
- Users on stale tabs remain on the prior Service Worker until they accept the update prompt or close all tabs.

## Code References

- `shared/countries.ts` — Canonical list of all 6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`), locales, and daily timezones
- `src/data/countryDatasetManifest.ts` — Single manifest for binary datasets, sharded insights, Rolldown chunk groups, offline pack rules, and Workbox caching
- `src/data/binaryNamesCodec.ts` — `NFCB` v1 front-coded binary format encoder/decoder
- `vite.config.ts` — Custom dataset/insight/offline-pack plugins, Rolldown `codeSplitting.groups`, and `VitePWA` (`registerType: "prompt"`) configuration
- `src/ui/swUpdate.ts` — Client-side Service Worker registration and update-prompt lifecycle
