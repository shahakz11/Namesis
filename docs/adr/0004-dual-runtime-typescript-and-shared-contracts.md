# 0004: Dual-Runtime TypeScript & Shared Contracts

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `tsconfig.json`, `tsconfig.server.json`, `shared/`, `server/`, `src/data/countryDatasetManifest.ts`

## Context

Namesis runs TypeScript across three distinct execution environments: the browser SPA (`src/`, bundled by Vite), the standalone Node.js 22 LTS static and relay server (`server/`, compiled to native ESM in `dist-server/`), and an optional Netlify Edge Function (`netlify/edge-functions/social-preview.ts`).

These runtimes have incompatible module resolution and global API rules: Vite supports extensionless imports, `.ts` extensions, and `@/*` path aliases with DOM globals, whereas Node.js native ESM (`"type": "module"` in `package.json`) requires explicit `.js` specifiers on relative imports and must never reference browser DOM globals. At the same time, core contracts — such as the **6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)**, client-to-host wire message validators, and RUM/telemetry payloads — must stay strictly synchronized across browser, Node, and Edge.

## Decision Drivers

- **Compile-time runtime isolation:** Prevent browser DOM globals or `src/` modules from leaking into Node.js server builds, and prevent Node built-ins from leaking into browser bundles.
- **Zero-dependency shared contracts:** Share canonical country metadata and runtime wire validators without maintaining separate npm packages or a monorepo build pipeline.
- **Native Node.js ESM execution:** Emit clean ESM JavaScript (`dist-server/`) runnable directly by `node dist-server/server/index.js` without runtime loaders (`tsx`/`ts-node`) in production.
- **Direct Node compatibility for build manifests:** Allow `vite.config.ts` and Node scripts to import `src/data/countryDatasetManifest.ts` without bundler alias resolution.

## Considered Options

1. **Dual `tsconfig` (`tsconfig.json` bundler + `tsconfig.server.json` `NodeNext`) with an alias-free `shared/` layer (Chosen):** Typecheck the full workspace with `tsconfig.json` (`noEmit: true`) and compile/check `server/` + `shared/` with `tsconfig.server.json` (`NodeNext`, `lib: ["ES2022"]`, `types: ["node"]`).
2. **Single `tsconfig.json` with `moduleResolution: "bundler"` plus a server bundler (esbuild/Rolldown):** Allows `@/*` aliases in `server/`, but hides native Node ESM extension issues, adds a second bundler configuration, and weakens compile-time separation of DOM vs. Node globals.
3. **Separate npm workspace packages (`packages/shared`, `packages/client`, `packages/server`):** Enforces package boundaries via `package.json` exports, but adds workspace boilerplate, build-order orchestration, and slower local iteration for a single-repo app.

## Decision Outcome

Chosen option: **Dual TypeScript compilation targets (`tsconfig.json` + `tsconfig.server.json`) paired with a runtime-neutral, alias-free `shared/` contract layer**.

- **Client / workspace config (`tsconfig.json`):** Targets `ES2022` with `module: "ESNext"`, `moduleResolution: "bundler"`, `lib: ["ES2022", "DOM", "DOM.Iterable"]`, `allowImportingTsExtensions: true`, `noEmit: true`, and `@/*` -> `./src/*`. Covers `src`, `server`, `shared`, `netlify`, `tests`, `e2e`, `vite.config.ts`, and `playwright.config.ts`.
- **Server & shared config (`tsconfig.server.json`):** Targets `ES2022` with `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `lib: ["ES2022"]` (no DOM globals), `types: ["node"]`, `outDir: "dist-server"`, `rootDir: "."`, and no `@/*` alias. Includes `server/**/*.ts` and `shared/**/*.ts` (excluding `*.test.ts`).
- **Strictness parity:** Both configs enable `strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUncheckedIndexedAccess`, and `forceConsistentCasingInFileNames`, verified together by `npm run typecheck` (`tsc --noEmit && tsc --noEmit -p tsconfig.server.json`).
- **Alias-free shared & manifest contracts:** `shared/` (`shared/countries.ts`, `shared/clientMessage.ts`, `shared/clientPrimitives.ts`, `shared/diagnosticMetadata.ts`, `shared/rum.ts`, `shared/telemetry.ts`) uses runtime-neutral ES2022 only (no DOM globals, no `node:*` imports, no `src/` imports, explicit `.js` relative imports) — also enforced by `scripts/check-architecture.mjs`. Similarly, `src/data/countryDatasetManifest.ts` avoids `@/` aliases and imports `../../shared/countries.ts` directly so Node and `vite.config.ts` can load it without bundler alias rewriting.

## Consequences

### Positive

- Accidental DOM usage in `server/` or `shared/` fails `npm run typecheck` immediately before reaching production.
- Production server execution (`node dist-server/server/index.js`) uses plain compiled ESM with zero TypeScript runtime transpilation overhead.
- All 6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`) and wire-protocol validators remain single-source-of-truth across browser, Cloud Run server, and Netlify Edge.

### Negative

- Contributors must remember two import conventions: explicit `.js` extensions on relative imports in `server/` and `shared/`, versus `@/*` aliases / bundler resolution in `src/`.
- Both `tsconfig.json` and `tsconfig.server.json` must be kept aligned when adding new strict compiler flags.

## Code References

- `tsconfig.json` — Root bundler-mode TypeScript config (`noEmit: true`, DOM libs, `@/*` alias)
- `tsconfig.server.json` — Server & shared `NodeNext` TypeScript config (`outDir: "dist-server"`, no DOM libs, no `@/*` alias)
- `shared/countries.ts` — Canonical runtime-neutral definitions for all 6 shipped countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)
- `shared/clientMessage.ts` — Shared client-to-host wire message contracts and runtime validators
- `src/data/countryDatasetManifest.ts` — Alias-free manifest importing `../../shared/countries.ts` for Node and Vite compatibility
- `package.json` — `typecheck` and `build` scripts executing both `tsconfig` targets
