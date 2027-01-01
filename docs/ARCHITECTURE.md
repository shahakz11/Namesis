# Namesis Architecture Guide

This guide documents the runtime topology, module layers, and CI-enforced architectural guardrails for **Namesis** so contributors can place new code in the right layer and pass local/CI checks on the first run. For the rationale, rejected alternatives, and tradeoffs behind foundational design decisions, see the [Architecture Decision Records](adr/README.md).

## Quick Verification Commands

```bash
npm run typecheck      # Dual TS check: tsconfig.json (client/workspace) + tsconfig.server.json (server/shared)
npm run check:exports  # Zero internal-only exports in src/ and server/
npm run check:arch     # Layer boundaries, Tarjan SCC acyclicity, and file-size ratchets
npm run check          # Strict Biome lint, format, import order, and custom GritQL catch rules
```

---

## 1. System Topology

Namesis ships as a bilingual (**Hebrew RTL & English LTR**) Progressive Web App spanning **6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)** defined canonically in `shared/countries.ts`, backed by a standalone Node.js static and relay server on Google Cloud Run and an optional Netlify Edge Function for dynamic social previews.

```mermaid
flowchart TB
  subgraph Browser["Browser SPA (src/, Workbox PWA SW)"]
    UI["UI & Session Layer<br/>(src/ui/, src/styles/)"]
    Engine["Game Engine & Country Datasets<br/>(src/engine/, src/data/)"]
    Net["Multiplayer Transports<br/>(src/network/: PeerJS, Relay, BroadcastChannel)"]
    Tel["Diagnostics & RUM<br/>(src/telemetry/, web-vitals)"]
    UI --> Engine
    UI --> Net
    UI --> Tel
  end

  subgraph Edge["Netlify Edge (Optional Static Host)"]
    EdgeFn["netlify/edge-functions/social-preview.ts<br/>(rewrites OG/Twitter tags via server/socialPreview.ts)"]
  end

  subgraph CloudRun["Cloud Run Node.js Server (server/index.ts)"]
    Static["Static Assets & SPA Fallback<br/>(dist/, /privacy -> public/privacy/index.html,<br/>server/socialPreview.ts)"]
    RelayHTTP["HTTP Relay API<br/>(POST /api/room -> server/room.ts)"]
    RelaySSE["SSE Stream Push<br/>(POST /api/room/stream -> server/roomStream.ts)"]
    Obs["Probes & Ingest<br/>(/api/health, /api/ready, /api/rum, /api/telemetry)"]
  end

  subgraph Store["Relay Backing Store (server/store.ts)"]
    Redis["Redis (ioredis)<br/>multi-instance production"]
    Memory["In-Memory Store<br/>(server/room/memoryStore.ts fallback)"]
  end

  Peers["Other Players' Browsers<br/>(WebRTC PeerJS / BroadcastChannel)"]
  DataGov["data.gov.il<br/>(2.5s live IL fallback)"]

  Net <-->|"WebRTC P2P / Local Multi-Tab"| Peers
  Net <-->|"POST /api/room"| RelayHTTP
  RelaySSE -->|"SSE push events"| Net
  Tel -->|"POST /api/rum & /api/telemetry"| Obs
  Engine -.->|"IL registry miss fallback"| DataGov
  Browser -->|"GET / & /privacy"| Static
  EdgeFn -.->|"Dynamic ?room=/?country=/?lang= HTML"| Browser
  RelayHTTP --> Store
  RelaySSE --> Store
```

### Runtime Components

- **Browser SPA (`src/`, `index.html`):** Built with Vite + Tailwind CSS v4 and a Workbox-generated PWA Service Worker (`vite.config.ts`). Lazy-loads binary name registries and sharded demographic insights for all **6 countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)** via `src/data/countryDatasetManifest.ts`. Multiplayer runs host-authoritatively over WebRTC (`PeerJS`), same-browser `BroadcastChannel`, or the HTTP/SSE relay, with a 2.5-second live fallback against `data.gov.il` for Israel (`IL`).
- **Cloud Run Node.js Static & Relay Server (`server/index.ts`):**
  - Serves compressed static assets from `dist/` (`server/staticCache.ts`, `server/staticFiles.ts`), blocks `.map` requests, applies security headers, and rewrites dynamic Open Graph / Twitter metadata on `index.html` via `server/socialPreview.ts`.
  - Serves the standalone bilingual **Privacy & Data Notice** route (`/privacy` and `/privacy/`) directly from `public/privacy/index.html` (compiled into `dist/privacy/index.html`) before SPA fallback routing.
  - Hosts the room relay (`POST /api/room` in `server/room.ts` + `server/room/*`) and Server-Sent Events push stream (`POST /api/room/stream` in `server/roomStream.ts` + `server/roomEventBus.ts`).
  - Exposes readiness/liveness probes (`GET/HEAD /api/health`, `GET/HEAD /api/ready` in `server/health.ts`) and observability ingest (`POST /api/rum` in `server/rum.ts`, `POST /api/telemetry` in `server/telemetry.ts`).
- **Relay Backing Store (`server/store.ts`):** Connects to external Redis via `ioredis` when configured, or falls back to the bounded in-memory adapter (`server/room/memoryStore.ts`) for local development and single-instance runs.
- **Netlify Edge Social Preview (`netlify/edge-functions/social-preview.ts`):** On Netlify deployments (`netlify.toml`), intercepts `GET`/`HEAD` HTML requests containing dynamic share query parameters (`?room=`, `?country=`, `?lang=`, etc.) and reuses `server/socialPreview.ts` to rewrite social preview metadata while bypassing static assets, `/privacy`, `/api/*`, and service worker files.

### Shipped Countries (`shared/countries.ts`)

| Code | Country | Default Locale | Daily Timezone | Dataset Source |
| --- | --- | --- | --- | --- |
| `IL` | Israel | `he` | `Asia/Jerusalem` | Israeli CBS (`למ"ס`, 2025/391) + `data.gov.il` fallback |
| `US` | United States | `en` | `America/New_York` | U.S. Social Security Administration (SSA) |
| `GB` | United Kingdom | `en` | `Europe/London` | ONS, NRS & NISRA |
| `FR` | France | `en` | `Europe/Paris` | France INSEE |
| `CA` | Canada | `en` | `America/Toronto` | Statistics Canada |
| `IE` | Ireland | `en` | `Europe/Dublin` | CSO Ireland |

---

## 2. Layered Module Map

```mermaid
flowchart TB
  Shared["shared/<br/>Runtime-neutral ES2022 contracts"]
  Types["src/types.ts &amp; src/typesWire.ts<br/>(src/types layer)"]
  Data["src/data/<br/>Registries, codecs &amp; insight shards"]
  Config["src/config/, src/audio/, src/styles/<br/>Site config, Web Audio SFX, Tailwind CSS"]
  I18n["src/i18n/<br/>Hebrew RTL &amp; English LTR bundles"]
  Telemetry["src/telemetry/<br/>Diagnostics, RUM &amp; redaction"]
  Engine["src/engine/<br/>Pure game rules, scoring, bots, daily"]
  Network["src/network/<br/>PeerJS, Relay, LocalChannel, storage"]
  UI["src/ui/ &amp; src/main.ts<br/>Screens, modals, session orchestration"]
  Server["server/<br/>Node.js HTTP, SSE, relay, store, probes"]

  Types --> Shared
  Data --> Shared
  Data --> Types
  Engine --> Shared
  Engine --> Types
  Engine --> Data
  Engine --> Telemetry
  Network --> Shared
  Network --> Types
  Network --> Engine
  Network --> Telemetry
  Telemetry --> Shared
  Telemetry --> Types
  I18n --> Shared
  UI --> Shared
  UI --> Types
  UI --> Data
  UI --> Engine
  UI --> Network
  UI --> Telemetry
  UI --> I18n
  UI --> Config
  Server --> Shared
```

### Top-Level Directory Responsibilities

| Layer / Path | `check:arch` Layer | Responsibility |
| --- | --- | --- |
| `shared/` | `shared` | Zero-dependency, runtime-neutral ES2022 contracts (`countries.ts`, `clientMessage.ts`, `clientPrimitives.ts`, `diagnosticMetadata.ts`, `rum.ts`, `telemetry.ts`) shared across browser, Node server, and Netlify Edge. |
| `src/types.ts`, `src/typesWire.ts` | `src/types` | Core game domain types, room/session state types, and wire-protocol message schemas. |
| `src/data/` | `src/other` | Country registries (`countryRegistry.ts`, `countryDatasetManifest.ts`), binary name codec/loader (`binaryNamesCodec.ts`, `frontCode.ts`, `namesDb.ts`, `namesLoader.ts`), unisex name lists, and sharded demographic insights (`nameInsights.ts`, `nameInsightsShard.ts`). |
| `src/engine/` | `src/engine` | Pure game mechanics: name normalization (`normalize.ts`), competition-ranking scoring (`scoring.ts`), round constraints (`constraints/`), smart bots (`bots.ts`), Daily Challenge & archive (`daily.ts`, `dailyArchive.ts`, `dailyDate.ts`, `dailyRarity.ts`), seeded solo (`soloSeedFormat.ts`), team mode (`teams.ts`), room logic (`room.ts`), and registry lookup (`database.ts`). |
| `src/network/` | `src/network` | Transports (WebRTC `PeerJS`, HTTP/SSE relay, `BroadcastChannel` local channel), wire protocol (`protocol.ts`), URL/preset/backup serialization (`url.ts`, `rulePresets.ts`, `statsBackup.ts`), and local storage helpers (`storage/`, `storageKeys.ts`). |
| `src/telemetry/` | `src/telemetry` | Client diagnostic reporting (`diagnostics.ts`, `errorReporter.ts`, `bootBridge.ts`), Web Vitals RUM (`rum.ts`, `rumState.ts`), transport diagnostics (`transportDiagnostics.ts`), and sensitive value redaction (`sensitiveValues.ts`). |
| `src/i18n/` | `src/i18n` | Bilingual Hebrew (RTL) & English (LTR) dictionaries (`he.ts`, `en.ts`, `index.ts`), deferred locale chunks (`deferred/`, `deferredHe.ts`, `deferredEn.ts`), and friendly nickname pools (`friendlyNicknames.ts`). |
| `src/audio/` | `src/other` | Synthesized Web Audio API SFX cues and AudioContext abstraction (`index.ts`, `contextCtor.ts`). |
| `src/config/` | `src/other` | Canonical origin and site metadata validation (`site.ts`). |
| `src/styles/` | — | Tailwind CSS v4 styles, theme tokens, and RTL/LTR layout rules (`main.css`). |
| `src/ui/` | `src/ui` | Presentation and orchestration: app bootstrap (`app.ts`), session lifecycle & screen routing (`session/`, `sessionController.ts`), screens (`screens/`), modals (`modals/`), shell chrome (`shell/`), reusable components (`components/`), accessibility/focus/bidi utilities (`announcer.ts`, `bidi.ts`, `dom.ts`, `domFocus.ts`, `focusTrap.ts`), and PWA/SW UX (`pwaInstall.ts`, `swUpdate.ts`). |
| `server/` | `server` | Node.js HTTP server (`index.ts`), API adapters (`apiAdapters.ts`), room relay & host failover (`room.ts`, `room/*`), SSE streaming (`roomStream.ts`, `roomEventBus.ts`), Redis/in-memory store (`store.ts`), health/readiness probes (`health.ts`), RUM/telemetry ingest (`rum.ts`, `telemetry.ts`), social preview HTML rewriter (`socialPreview.ts`, `socialPreviewChallenges.ts`), and structured logging (`logger.ts`, `serverLogger.ts`, `relayLogger.ts`). |

---

## 3. CI-Enforced Layer Boundaries & Acyclicity (`npm run check:arch`)

`scripts/check-architecture.mjs` uses the installed TypeScript compiler API (`typescript/sync` + `typescript/ast`) to inspect every production TypeScript file in `src/`, `server/`, and `shared/`. It inspects static `import`, `import type`, `export ... from`, dynamic `import("...")`, and `import("...").Type` references. Test files (`*.test.ts(x)`, `*.spec.ts(x)`), declaration files (`*.d.{ts,mts,cts}`), and `src/data/*.json` are excluded from the production import graph.

### Forbidden Layer Import Matrix (`FORBIDDEN_LAYER_TARGETS`)

| Source Layer | Forbidden Target Layers | Rationale |
| --- | --- | --- |
| `shared` (`shared/**`) | `src` (all `src/**`), `server` (all `server/**`) | `shared/` must stay zero-dependency and runtime-neutral for browser, Node.js, and Netlify Edge. |
| `src/types` (`src/types.ts`, `src/typesWire.ts`) | `src/engine`, `src/network`, `src/ui`, `src/i18n` | Leaf type definitions must not pull in runtime domain, transport, UI, or localization modules. |
| `src/engine` (`src/engine/**`) | `src/ui`, `src/network`, `src/i18n` | Core game logic stays pure, testable in Node, and decoupled from DOM, network, and copy. |
| `src/network` (`src/network/**`) | `src/ui` | Transport and wire-protocol modules must not depend on UI components or DOM state. |
| `src/telemetry` (`src/telemetry/**`) | `src/ui`, `src/network`, `src/engine` | Telemetry and diagnostics must remain low-level leaf utilities without circular dependencies on app layers. |

### Acyclicity via Tarjan SCC

`findStronglyConnectedComponents` in `scripts/check-architecture.mjs` runs Tarjan's strongly connected components (SCC) algorithm over the directed production module graph (`src/`, `server/`, `shared/`).

- Any SCC containing more than one file (`component.length > 1`) is reported as a dependency cycle.
- Introducing a **new** cycle fails `npm run check:arch` (and the blocking `Lint Gate (All Checks)` CI job).
- To break a cycle, extract shared types or pure helpers into a lower layer (`shared/`, `src/types.ts`, or a dedicated leaf helper module) so imports flow strictly downward.

---

## 4. File-Size Ceilings & Baseline Debt Ratchet

`scripts/check-architecture.mjs` enforces two file-size ceilings alongside `scripts/architecture-baseline.json`, which grandfathers existing debt strictly as a **one-way ratchet**:

1. **Production File Ceiling (`DEFAULT_MAX_FILE_LINES = 800`):** Applies to all production `.ts`/`.tsx` files in `src/` and `server/` (excluding tests, `*.d.*`, and `src/data/*.json`). New files cannot exceed 800 lines, and grandfathered files cannot exceed their recorded `fileSizes` baseline.
2. **Test File Ceiling (`DEFAULT_MAX_TEST_FILE_LINES = 1500`):** Applies to all test files (`*.test.ts`, `*.test.tsx`, `*.spec.ts`, `*.spec.tsx`) across `src/`, `server/`, `shared/`, `tests/`, and `e2e/`. New test files cannot exceed 1,500 lines, and grandfathered test files cannot exceed their recorded `testFileLines` baseline — add new test cases to a focused sibling test file instead of growing an oversized suite.

### Current Baseline Snapshot (`scripts/architecture-baseline.json`)

| Ratchet Category | Ceiling / Rule | Current Grandfathered Count |
| --- | --- | --- |
| `fileSizes` (production files) | `maxFileLines: 800` | **30** files |
| `testFileLines` (test files) | `maxTestFileLines: 1500` | **3** files (`server/room/authAndRouting.test.ts`, `server/room/observabilityAndTombstones.test.ts`, `server/room/rateLimitsAndQuotas.test.ts`) |
| `cycles` (Tarjan SCCs) | `0` new cycles | **3** cycles |
| `layerViolations` (forbidden edges) | `0` new violations | **7** edges |

### Working with the Ratchet

- **Never raise a baseline limit** or add new files/cycles/violations to `scripts/architecture-baseline.json`. Split responsibilities into focused modules instead.
- **Production ratchet opportunities (`fileSizes`, `cycles`, `layerViolations`):** When a PR shrinks a grandfathered production file, breaks a cycle, or removes a forbidden edge, `npm run check:arch` prints a ratchet opportunity notice so you can lower or delete the entry in `scripts/architecture-baseline.json`.
- **Strict test ratchet (`testFileLines`):** Stale `testFileLines` entries (a grandfathered test file that shrank below its baseline, dropped to `<= 1500` lines, or was deleted) **fail `npm run check:arch`** until you lower or remove the entry in `scripts/architecture-baseline.json` in the same PR.

---

## 5. Zero Internal-Only Exports (`npm run check:exports`)

`scripts/check-internal-exports.mjs` scans every production `.ts`/`.tsx` file in `src/` and `server/` (excluding `*.d.*` and `*.test.*`) using the TypeScript compiler API and fails CI if any exported declaration or re-export has **zero external callers** across the repository (including production code, tests, `shared/`, `scripts/`, `vite.config.ts`, and `playwright.config.ts`).

- **If `npm run check:exports` fails:** Remove the `export` keyword from internal-only helpers, or delete unused dead code. Do not export internal functions solely "just in case".

---

## 6. Error Handling & Custom Biome GritQL Rules (`npm run check`)

`biome.json` enables two custom GritQL lint plugins (enforced as errors by `npm run check` / `biome check --error-on-warnings .`):

- `biome-plugins/no-untagged-bare-catch.grit` — rejects bare `try { ... } catch { ... }` blocks (with or without `finally`) that silently swallow errors.
- `biome-plugins/no-untagged-promise-catch.grit` — rejects parameterless `.catch(() => ...)`, `.catch(async () => ...)`, and `.catch(function () { ... })` handlers.

### Allowed Patterns

1. **Bind and report the error (default):**
   - Client (`src/`): bind `(err)` and call `reportDiagnostic(...)` from `src/telemetry/diagnostics.ts`.
   - Server (`server/`): bind `(err)` and call `logRelayDiagnostic(...)` from `server/relayLogger.ts` (or structured `serverLogger`).
2. **Explicitly annotate intentionally benign catches:** Place `// benign-catch: <reason>` as the **first line** of the catch block (for promise chains, use a block body `{ ... }`):

```ts
try {
  localStorage.setItem(key, value);
} catch {
  // benign-catch: private browsing or quota exceeded falls back to in-memory state
}

void audioCtx.resume().catch(() => {
  // benign-catch: browser autoplay policy may reject resume before user gesture
});
```

---

## 7. Dual TypeScript Compilation Targets (`npm run typecheck`)

`npm run typecheck` runs `tsc --noEmit && tsc --noEmit -p tsconfig.server.json`. Both configurations enforce strict checking (`strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUncheckedIndexedAccess`, `forceConsistentCasingInFileNames`), but target different module resolvers and runtime libraries:

| Setting | Client / Workspace (`tsconfig.json`) | Server & Shared (`tsconfig.server.json`) |
| --- | --- | --- |
| `target` | `ES2022` | `ES2022` |
| `module` / `moduleResolution` | `ESNext` / `bundler` | `NodeNext` / `NodeNext` |
| `lib` | `["ES2022", "DOM", "DOM.Iterable"]` | `["ES2022"]` (no DOM globals) |
| `types` | ambient workspace types | `["node"]` (`@types/node`) |
| Emit | `noEmit: true` (bundled by Vite) | Emits ESM JS to `dist-server/` (`rootDir: "."`) |
| Path aliases & extensions | `@/*` -> `./src/*`; `allowImportingTsExtensions: true` | **No `@/*` alias**; requires explicit `.js` extensions on relative imports |
| Included files | `src`, `server`, `shared`, `netlify`, `tests`, `e2e`, `vite.config.ts`, `playwright.config.ts` | `server/**/*.ts`, `shared/**/*.ts` (excluding `*.test.ts`) |

### Key Contributor Rules

- **In `shared/`:** Write runtime-neutral ES2022 only — no DOM globals (`window`, `document`), no Node built-ins (`node:*`), no `@/*` aliases, and use explicit `.js` extensions for any relative imports between `shared/` files so `tsconfig.server.json` (`NodeNext`) compiles cleanly.
- **In `server/`:** Always use explicit `.js` extensions on relative imports (e.g., `import { ... } from "./store.js"` and `import { ... } from "../shared/countries.js"`), because Node.js executes the compiled ESM output in `dist-server/`.
- **In `src/`:** Bundler mode allows `@/*` aliases and extensionless or `.ts` imports; never import from `server/` (share cross-runtime contracts via `shared/`).
