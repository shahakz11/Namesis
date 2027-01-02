# Namesis — משחק השמות הנדירים

![Namesis Social Preview](public/og-image.jpg)

**Namesis** is a bilingual (**Hebrew RTL & English LTR**) real-time multiplayer party game and daily/solo challenge built around official first-name rarity datasets across **8 countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`, `CH`, `AT`)**. Host a room on a shared screen (TV, laptop, or projector) while friends join from their phones via QR code or a 5-character room code — or jump straight into **Daily Challenge**, **Solo vs. Smart Bots**, or **Seeded Solo Challenges** with one click. No app install or login required.

> **משחק מסיבות בזמן אמת • בחרו את השם הפרטי הכי נדיר!**

---

## Features

- **8 Official Country Datasets (`IL`, `US`, `GB`, `FR`, `CA`, `IE`, `CH`, `AT`):** Powered by `shared/countries.ts` and `src/data/countryDatasetManifest.ts` with lazy-loaded binary datasets and sharded demographic insights:
  - **Israel (`IL`):** **19,734** official Israeli CBS (`למ"ס`, 2025/391) first names with a 2.5-second live fallback lookup against `data.gov.il`.
  - **United States (`US`):** U.S. Social Security Administration (SSA) baby name data.
  - **United Kingdom (`GB`):** Official UK baby name data (ONS, NRS & NISRA).
  - **France (`FR`):** France INSEE first name data.
  - **Canada (`CA`):** Statistics Canada baby name data.
  - **Ireland (`IE`):** CSO Ireland baby name data.
  - **Switzerland (`CH`):** Swiss Federal Statistical Office (BFS) resident first name data.
  - **Austria (`AT`):** Statistik Austria newborn first name data.
- **Bilingual Localization (Hebrew RTL & English LTR):** Full Hebrew (RTL) and English (LTR) interface (`src/i18n/en.ts`), bidirectional text support, locale-aware Open Graph social cards, and separate Hebrew/English PWA manifests (`public/manifest.webmanifest`, `public/manifest.en.webmanifest`).
- **Real-Time P2P Multiplayer + Redis/SSE Relay + Local Multi-Tab:** Host-authoritative WebRTC syncing (`PeerJS`), `/api/room` HTTP + Server-Sent Events (SSE) relay (`server/room.ts`, `server/roomStream.ts`, `server/store.ts` with Redis `ioredis` or in-memory storage) for reliable cross-network play and host failover, secret-guess wire privacy during input, and instant same-browser multi-tab sync (`BroadcastChannel`).
- **Daily Challenge & Archive:** Deterministic 5-round daily challenges per country timezone (`src/engine/daily.ts`, `src/engine/dailyArchive.ts`), streak tracking, playable archive, and shareable result summaries.
- **1-Click Solo Mode, Seeded Solo Challenges & Host-Also-Plays:** Launch **Solo vs. Smart Bots** (`שחק/י לבד מול בוטים`) straight from Home with selectable difficulty (`easy` / `medium` / `hard` — `קל` / `בינוני` / `קשוח`), share deterministic **Seeded Solo Challenges** (`src/engine/soloSeedFormat.ts`) so friends play the exact same rounds asynchronously, or toggle **Host-Also-Plays** (`המארח גם משחק`) in any Lobby.
- **Team Mode:** Built-in team play (`src/engine/teams.ts`) with automatic or custom team rosters and aggregated team standings.
- **Custom Rules & Shareable Presets:** Configure **3 / 5 / 7 rounds** (default `5`), **20s / 30s / 45s** round timers (default `30s`), and custom constraint pools, save per-country rule presets locally, and share them via stateless `?preset=` deep links (`src/network/rulePresets.ts`).
- **Automatic Fun Round Constraints & Normalization:** Round 1 starts with an open warm-up (`ללא הגבלה`), followed by automatic non-repeating constraints (starting letters, length, endings, **333** CBS-verified Israeli unisex names, and country-tailored rules) with zero spoilers while typing. Hebrew normalization strips nikud, normalizes maqaf/dashes/quotes, matches final letters (`ך ם ן ף ץ`), and resolves compound names bidirectionally (`בת-שבע` ↔ `בת שבע`, `טל יה` ↔ `טל-יה`); international datasets support Latin/diacritic normalization.
- **Winner Name Insights Spotlight & Name Explorer:** After every round, explore official demographic breakdowns for the winning name — gender split, population sector split (where available), peak popularity year, and historical trend charts (lazy-loaded on demand) — or browse and search any country dataset anytime in the **Name Explorer** modal.
- **Stats Backup & Export:** 100% client-side backup and restore (`src/network/statsBackup.ts`) for Daily Challenge history, Solo career stats, player profile/avatar, and custom rule presets across all supported countries via compact versioned transfer codes (`NMS1-`) or JSON export/import with Merge or Replace modes.
- **Bilingual Privacy & Data Notice:** Accessible both as an in-app bilingual modal and as a standalone `/privacy` page (`public/privacy/index.html`) explaining local browser storage, manual backups, ephemeral party rooms, optional technical diagnostics, and font loading.
- **Dramatic Party Presentation & Audio:** 3-second pre-round constraint countdown, staggered results reveal with logarithmic rarity bars, duplicate collision callouts, confetti podium with 3 game highlights, WhatsApp-ready share summary, and 9 synthesized Web Audio SFX cues (with persistent mute toggle).
- **Offline-First PWA Service Worker:** Bundled via Vite + Tailwind CSS v4 (zero external JS CDNs) with a Workbox-generated Service Worker (`vite.config.ts`), precached app shell, runtime caching for country datasets and insights shards, offline pack manifest, and update prompts.
- **Observability, Cloud Monitoring, Alert Runbooks & RUM:** Structured server logging, `/api/health` and `/api/ready` probes, Real User Monitoring (`web-vitals` ingested by `server/rum.ts`), declarative Google Cloud Monitoring uptime checks, log metrics, SLOs, and alert policies (`monitoring/`), plus operational runbooks (`docs/runbooks/`).
- **Automated Unit & Playwright E2E Testing:** Fast split Node/jsdom Vitest unit test suite with V8 coverage thresholds, architecture and export guardrails, and Chromium Playwright E2E tests (`playwright.config.ts`, `e2e/`).

---

## How to Play

1. **Create a Room, Play Solo, or Take the Daily Challenge:** Click **יצירת משחק חדש (מארח)** to host on a shared screen (optionally enabling **המארח גם משחק** or **Team Mode**), click **שחק/י לבד מול בוטים** for Solo vs. Smart Bots (or open a Seeded Solo Challenge link), or launch the **Daily Challenge** in any of the 8 supported countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`, `CH`, `AT`).
2. **Join from Phones (Players):** Scan the QR code, open the copied invite link (`?room=XXXXX`), or enter the 5-character room code and a nickname.
3. **Configure & Start:** Pick country dataset, rounds (`3 / 5 / 7`), timer (`20s / 30s / 45s`), bot difficulty (`קל / בינוני / קשוח`), and optional custom rules or saved presets, then press **התחל משחק**.
4. **Pick the Rarest Valid Name:** After a 3-second constraint preview countdown, submit a real first name from the active country registry that matches the round's constraint and belongs to as few people as possible — without duplicating another player's choice!
5. **Scoring (Competition Ranking `1, 1, 3, 4` on ties):**
   - **1st rarest valid name:** `100` pts
   - **2nd rarest:** `70` pts
   - **3rd rarest:** `50` pts
   - **4th+ valid name:** `25` pts
   - **Uniqueness Bonus (`< 15` people in Israel / ultra-rare tier):** `+20 💎` pts
   - **Duplicate name, not in registry, wrong constraint, or no submission:** `0` pts
6. **Podium & Highlights:** Celebrate the top 3 on the confetti podium alongside the **Rarest Name 💎**, **Most Common Blunder 😅**, and **Most Consistent 🎯** awards, then share the WhatsApp-ready summary or play again instantly in the same room.

---

## Local Development

Requires **Node.js 22 LTS** (`>=22.22.2`), matching `package.json` (`engines.node`) and `.nvmrc` (`22`). See the [Contributing Guide](CONTRIBUTING.md) for local CI parity, Playwright E2E, branch protection, and PR automation, the [Architecture Guide](docs/ARCHITECTURE.md) for system topology, module layers, forbidden-import rules, file-size ratchets, Biome catch plugins, and dual TypeScript targets, the [Architecture Decision Records](docs/adr/README.md) for foundational design tradeoffs, and [CHANGELOG.md](CHANGELOG.md) for shipped milestones since `v1.0.0`.

```bash
# 1. Install dependencies (automatically runs `prepare` to install Husky pre-commit hooks)
npm install

# 2. Start the local Vite dev server
npm run dev
```

### Pre-Commit Hooks

`npm install` (or `npm ci`) runs the `prepare` script (`husky`) to configure `.husky/pre-commit` automatically. On every `git commit`, `.husky/pre-commit` runs:

1. **`npx lint-staged` (`lint-staged.config.mjs`):**
   - **Staged `*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}` files:** runs `biome check --error-on-warnings --no-errors-on-unmatched` (strict lint, formatting, and import-order verification; non-mutating).
   - **Staged `*.{ts,tsx}` files:** runs `npm run typecheck` (`tsc --noEmit` for both client and server configs) and `vitest related --run --passWithNoTests`.
   - **Staged `scripts/**/*.mjs` files:** runs `vitest related --run --passWithNoTests`; staged `scripts/**/*.d.mts` files run `npm run typecheck`.
   - **Staged `src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, or `scripts/check-internal-exports.mjs`:** runs `npm run check:exports`.
   - **Staged `src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, `shared/**/*.{ts,tsx}`, `scripts/check-architecture.mjs`, or `scripts/architecture-baseline.json`:** runs `npm run check:arch`.
   - **Staged `biome-plugins/*.grit` files:** runs `npm run check`.
2. **Staged file hygiene:** If `pre-commit` is installed on `PATH`, runs `SKIP=actionlint pre-commit run --files` on staged files (`.pre-commit-config.yaml`). Otherwise falls back to `node scripts/check-staged-hygiene.mjs --staged --hint`.
3. **GitHub Actions workflow linting:** When `.github/workflows/*.{yml,yaml}` files are staged, runs `actionlint` if installed on `PATH` (or prints a reminder; CI enforces `actionlint`).

### Available npm Scripts

All scripts defined in `package.json`:

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `npm run dev` | Start the local Vite development server |
| `build` | `npm run build` | Typecheck client (`tsc --noEmit`), build production Vite bundle (`dist/`), and compile Node.js server (`dist-server/`) |
| `build:deploy` | `npm run build:deploy` | Run full unit tests (`npm test`) followed by `npm run build` (used by Cloud Run & Vercel) |
| `start` | `npm start` | Start the compiled Node.js production server (`node dist-server/server/index.js`) |
| `smoke:server` | `npm run smoke:server` | Boot the compiled server on an ephemeral port and verify `/api/health`, `/api/ready`, and `HEAD /` (`scripts/smoke-check-server.mjs`) |
| `load:relay` | `npm run load:relay` | Run the fast CI relay load, SSE fan-out, TCP backpressure eviction, rate-limit, and room-churn check (`scripts/load-check-relay.mjs --mode ci`) |
| `soak:relay` | `npm run soak:relay` | Run an extended room-churn soak check polling `/api/ready` for clean room teardown and bounded memory (`scripts/load-check-relay.mjs --mode soak`) |
| `preview` | `npm run preview` | Preview the static production build locally with Vite |
| `test` | `npm test` | Run the Vitest unit test suite once (`vitest run`) |
| `test:coverage` | `npm run test:coverage` | Run Vitest with V8 coverage reporting and baseline threshold enforcement (`vitest run --coverage`) |
| `test:watch` | `npm run test:watch` | Run Vitest in interactive watch mode |
| `test:e2e` | `npm run test:e2e` | Run the Chromium Playwright E2E suite in `e2e/` (`playwright test --project=chromium`) against the built server |
| `test:e2e:mobile-webkit` | `npm run test:e2e:mobile-webkit` | Run the Mobile WebKit (iPhone 14 touch) Playwright E2E suite (`playwright test --project=mobile-webkit`) against the built server |
| `test:e2e:all` | `npm run test:e2e:all` | Run all Playwright E2E projects (`chromium` and `mobile-webkit`) against the built server |
| `test:e2e:install` | `npm run test:e2e:install` | Install the Playwright Chromium and WebKit browser binaries (`playwright install chromium webkit`) |
| `test:e2e:update-snapshots` | `npm run test:e2e:update-snapshots` | Update Chromium Playwright visual/snapshot baselines (`playwright test --project=chromium --update-snapshots`) |
| `typecheck` | `npm run typecheck` | Run strict TypeScript typechecking for both `tsconfig.json` and `tsconfig.server.json` |
| `check:exports` | `npm run check:exports` | Verify no `src/` or `server/` module exports unused internal symbols (`scripts/check-internal-exports.mjs`) |
| `check:arch` | `npm run check:arch` | Enforce layer import boundaries, acyclic dependencies, and file-size ceilings (`scripts/check-architecture.mjs`) |
| `lint` | `npm run lint` | Run Biome linter across the repository (`biome lint .`) |
| `format` | `npm run format` | Auto-format repository files with Biome (`biome format --write .`) |
| `format:check` | `npm run format:check` | Verify Biome formatting without modifying files (`biome format .`) |
| `check` | `npm run check` | Run unified strict Biome lint, format, and import-order checks treating warnings as errors (`biome check --error-on-warnings .`) |
| `audit` | `npm run audit` | Audit all npm dependencies for high/critical vulnerabilities (`npm audit --audit-level=high`) |
| `audit:prod` | `npm run audit:prod` | Audit production dependencies only for high/critical vulnerabilities (`npm audit --omit=dev --audit-level=high`) |
| `prepare` | `npm run prepare` | Install Husky git hooks (`.husky/pre-commit`) |

Additional verification commands:

```bash
# Run pre-commit checks manually on staged files
npx lint-staged

# Validate declarative Cloud Monitoring definitions offline
node scripts/sync-monitoring.mjs --validate-only
```

---

## Deployment

Namesis builds to a static Vite bundle (`dist/`) plus a standalone Node.js server (`dist-server/`) with security headers, immutable asset caching, `/api/room` HTTP + SSE relay, `/api/rum` ingest, `/api/health` and `/api/ready` probes, and SPA fallback routing.

### Deploy to Netlify

Netlify is configured via [`netlify.toml`](netlify.toml) (Node 22):

- **Build & Publish:** Runs `npm run build && find dist -type f -name '*.map' -delete` and publishes `dist/`.
- **Dynamic Social Preview Edge Function:** [`netlify/edge-functions/social-preview.ts`](netlify/edge-functions/social-preview.ts) intercepts HTML requests carrying dynamic share query parameters (`?room=`, `?country=`, `?lang=`, etc.) to rewrite Open Graph / Twitter Card metadata on the fly while excluding static assets, `/privacy`, `/api/*`, and service worker files.
- **Headers & Redirects:** Applies strict security headers, `Cache-Control: immutable` on `/assets/*`, `no-cache` on HTML entrypoints and service workers, `no-store` on `/api/*`, and SPA fallback redirects to `/index.html`.

### Deploy to Vercel

1. Push this repository to GitHub, GitLab, or Bitbucket.
2. Import the repository in [Vercel](https://vercel.com/new) — [`vercel.json`](vercel.json) is automatically detected (`npm run build:deploy && find dist -type f -name '*.map' -delete`, publishing `dist/` with security headers, asset caching, and SPA rewrites excluding `/privacy`, `/api`, and service worker files).
3. Click **Deploy**, or deploy via CLI:

```bash
npx vercel --prod
```

### Deploy to Google Cloud Run (Antigravity App)

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) separates PR verification from production releases:

- **Pull Request Verification Gate (`pull_request` on `main`):** Runs `deploy-pr-verification` (read-only `contents: read`) — installs dependencies, builds `dist/` and `dist-server/`, verifies hidden sourcemaps are generated and stripped from `dist/`, validates Cloud Run config files and compiled server outputs, runs `npm prune --omit=dev`, and executes `npm run smoke:server`.
- **Manual Production Canary Deploy (`workflow_dispatch` on `main`):** Cloud Run deployment is triggered **manually** via **Actions → Deploy → Run workflow** targeting `main` (bound to the `production` GitHub environment with Workload Identity Federation secrets `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT`). The `deploy-production` job runs:
  1. Fail-closed GCP secret preflight, `npm ci`, `npm run check`, and `npm run build:deploy`.
  2. Archives hidden sourcemaps (`dist/**/*.map`) as a private CI artifact, verifies no JS bundle exposes `sourceMappingURL=`, and strips `.map` files from `dist/`.
  3. Generates a deterministic **SHA-256 release checksum manifest** (`release-checksums.sha256`) over `dist/` and `dist-server/`, uploads it as a CI artifact, and publishes a signed **SLSA build provenance attestation** via `actions/attest-build-provenance`.
  4. Runs `npm prune --omit=dev` and a local `npm run smoke:server` check.
  5. Stages a new Cloud Run revision (`namesis` in `europe-west3`) with **`--no-traffic`** and a run-scoped canary tag (`canary-<run_id>-<run_attempt>`).
  6. Resolves the tagged canary URL and runs remote smoke checks (`scripts/smoke-check-server.mjs --url ...`).
  7. Promotes the verified revision to **100% traffic** (`gcloud run services update-traffic --to-revisions=<rev>=100`) and cleans up the temporary canary tag.

Or deploy directly via `gcloud`:

```bash
npm ci && npm run build && npm prune --omit=dev
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy namesis \
  --project=famous-continuum-5c43l \
  --source . --no-build --base-image=nodejs22 --run-upload \
  --region=europe-west3 --allow-unauthenticated \
  --max=5 --concurrency=250 --timeout=3600s --no-cpu-boost \
  --labels=managed-by=antigravity --quiet
```

### Cloud Monitoring Sync

[`.github/workflows/sync_monitoring.yml`](.github/workflows/sync_monitoring.yml) manages declarative Google Cloud Monitoring resources (`monitoring/` uptime checks, log metrics, SLOs, and alert policies referencing `docs/runbooks/`):

- **Offline Validation (`validate-monitoring`):** Runs `node scripts/sync-monitoring.mjs --validate-only` without GCP credentials on every `pull_request`, `push` to `main` touching `monitoring/**`, `docs/runbooks/**`, `scripts/sync-monitoring.mjs`, or `.github/workflows/sync_monitoring.yml`, daily `schedule` (`15 6 * * *`), and manual `workflow_dispatch`.
- **Scheduled Drift Audits & Live Reconciliation (`sync-monitoring` on `main`):**
  - On daily `schedule` or manual `workflow_dispatch` with `dry_run: true`, audits live Cloud Monitoring resources in read-only mode (`DRY_RUN=true`).
  - On `push` to `main` (matching monitoring/runbook paths) or manual `workflow_dispatch` with `dry_run: false`, reconciles live Cloud Monitoring resources (`DRY_RUN=false`) using Workload Identity Federation in the `production` environment.

### Any Static Host

Run `npm run build:deploy` (to verify unit tests before bundling) or `npm run build` and upload the generated `dist/` directory to Cloudflare Pages, GitHub Pages, AWS S3/CloudFront, or any static file server configured with an SPA fallback to `index.html` (preserving `/privacy/index.html` and service worker assets).

### Canonical Origin & Custom Domain Migration

All canonical HTML tags (`<link rel="canonical">`, `hreflang`, Open Graph, Twitter Card, and JSON-LD) and runtime share fallbacks derive from a single environment variable, `VITE_CANONICAL_ORIGIN` (validated as a strict `http`/`https` origin in `src/config/site.ts`, defaulting to `https://namesis.netlify.app`).

- To switch production to a custom domain (for example, `https://namesis.app`), set the `VITE_CANONICAL_ORIGIN` repository or `production` environment variable in GitHub Actions so `.github/workflows/deploy.yml` forwards it into the Vite build.
- Once DNS and TLS for the custom domain are verified live, configure an HTTP `301` redirect from any secondary/legacy hostnames to the canonical origin at the Cloud Run custom-domain mapping, load balancer, or CDN layer (before SPA fallback routing). Do not enable a host redirect until the target custom domain's DNS and TLS are active.

---

## Public Assets & Hosting Files

| Path | Purpose |
| --- | --- |
| `public/favicon.svg` | Scalable vector app icon |
| `public/icon-192.png` | 192×192 PWA app icon (`any` & `maskable`) |
| `public/icon-512.png` | 512×512 PWA app icon (`any` & `maskable`) |
| `public/apple-touch-icon.png` | 180×180 iOS home screen icon |
| `public/og-image.jpg` / `public/og-image.svg` | 1200×630 Hebrew OpenGraph / Twitter social share card |
| `public/og-image-en.jpg` / `public/og-image-en.svg` | 1200×630 English OpenGraph / Twitter social share card |
| `public/manifest.webmanifest` | Hebrew RTL PWA manifest |
| `public/manifest.en.webmanifest` | English LTR PWA manifest |
| `public/privacy/index.html` | Standalone bilingual Privacy & Data Notice page (`/privacy`) |
| `public/robots.txt` | Crawler allow-all directive |
| `public/sitemap.xml` | XML sitemap for search engines |
| `netlify.toml` | Netlify build, edge function routing, security headers, asset caching & redirects |
| `netlify/edge-functions/social-preview.ts` | Netlify Edge Function for dynamic OpenGraph / Twitter social preview rewriting |
| `vercel.json` | Vercel build, security headers, asset caching & SPA rewrite |
| `.github/workflows/deploy.yml` | GitHub Actions PR deploy gate & manual Cloud Run canary/SLSA deployment workflow |
| `.github/workflows/sync_monitoring.yml` | GitHub Actions workflow for Cloud Monitoring validation, drift audits & sync |
| `server/index.ts` / `server/room.ts` / `server/roomStream.ts` | Node.js static server, `/api/room` HTTP relay & Server-Sent Events (SSE) stream |
| `server/store.ts` / `server/rum.ts` | Redis (`ioredis`) / in-memory room store & Real User Monitoring (`/api/rum`) ingest |
