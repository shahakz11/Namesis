# Namesis — משחק השמות הנדירים

![Namesis Social Preview](public/og-image.jpg)

**Namesis** is a real-time Hebrew (RTL) multiplayer party game built around Israeli first-name rarity data. Host a room on a shared screen (TV, laptop, or projector) while friends join from their phones via QR code or a 5-character room code — or jump straight into **Solo vs. Smart Bots** with one click. No app install or login required.

> **משחק מסיבות בזמן אמת • בחרו את השם הישראלי הכי נדיר!**

---

## Features

- **Real-Time P2P Multiplayer + Local Multi-Tab:** Host-authoritative WebRTC syncing (`PeerJS`) with reconnection support, secret-guess wire privacy during input, and instant same-browser multi-tab sync (`BroadcastChannel`).
- **1-Click Solo Mode & Host-Also-Plays:** Launch **Solo vs. Smart Bots** (`שחק/י לבד מול בוטים`) straight from Home with 6 Hebrew bot personas and selectable difficulty (`easy` / `medium` / `hard`), or toggle **Host-Also-Plays** (`המארח גם משחק`) in any Lobby.
- **Configurable Lobby Settings:** Choose **3 / 5 / 7 rounds** (default `5`), **20s / 30s / 45s** round timers (default `30s`), and bot difficulty (`קל` / `בינוני` / `קשוח`).
- **Automatic Fun Round Constraints:** Round 1 starts with an open warm-up (`ללא הגבלה`), followed by automatic non-repeating Hebrew constraints (starting letters, length, endings, **333** CBS-verified unisex names, and more) with zero spoilers while typing.
- **Full Israeli CBS Dataset + Live Fallback:** Ships offline-ready with **19,734** official Israeli CBS (`למ"ס`, 2025/391) first names and 2.5-second timeout fallback lookup against `data.gov.il`.
- **Winner Name Insights Spotlight:** After every round, explore official CBS demographic breakdowns for the winning name — gender split, population sector split, peak popularity year, and a 1949–2024 historical trend chart (lazy-loaded on demand).
- **Hebrew-First Normalization:** Strips nikud, normalizes maqaf/dashes/quotes, matches final letters (`ך ם ן ף ץ`), and resolves compound names bidirectionally (`בת-שבע` ↔ `בת שבע`, `טל יה` ↔ `טל-יה`).
- **Dramatic Party Presentation & Audio:** 3-second pre-round constraint countdown, staggered results reveal with logarithmic rarity bars, duplicate collision callouts, confetti podium with 3 game highlights, WhatsApp-ready share summary, and 9 synthesized Web Audio SFX cues (with persistent mute toggle).
- **Bundled, Zero-CDN & PWA Ready:** All JS/CSS dependencies bundled via Vite + Tailwind CSS v4 (zero external JS CDNs), vector & raster PWA icons, Hebrew RTL Web App Manifest, and OpenGraph social cards.

---

## How to Play

1. **Create a Room or Play Solo:** Click **יצירת משחק חדש (מארח)** to host on a shared screen (and optionally enable **המארח גם משחק** to play from the same device), or click **שחק/י לבד מול בוטים** to start immediately with smart bots.
2. **Join from Phones (Players):** Scan the QR code, open the copied invite link (`?room=XXXXX`), or enter the 5-character room code and a nickname.
3. **Configure & Start:** Pick rounds (`3 / 5 / 7`), timer (`20s / 30s / 45s`), and bot difficulty (`קל / בינוני / קשוח`), then press **התחל משחק**.
4. **Pick the Rarest Valid Name:** After a 3-second constraint preview countdown, submit a real Israeli first name that matches the round's constraint and belongs to as few people in Israel as possible — without duplicating another player's choice!
5. **Scoring (Competition Ranking `1, 1, 3, 4` on ties):**
   - **1st rarest valid name:** `100` pts
   - **2nd rarest:** `70` pts
   - **3rd rarest:** `50` pts
   - **4th+ valid name:** `25` pts
   - **Uniqueness Bonus (`< 15` people in Israel):** `+20 💎` pts
   - **Duplicate name, not in registry, wrong constraint, or no submission:** `0` pts
6. **Podium & Highlights:** Celebrate the top 3 on the confetti podium alongside the **Rarest Name 💎**, **Most Common Blunder 😅**, and **Most Consistent 🎯** awards, then share the WhatsApp-ready summary or play again instantly in the same room.

---

## Local Development

Requires **Node.js 22 LTS** (`>=22.12.0`).

```bash
# 1. Install dependencies (automatically installs Husky pre-commit hooks)
npm install

# 2. Start the local Vite dev server
npm run dev
```

### Pre-Commit Hooks

`npm install` runs the `prepare` script (`husky`) to configure `.husky/pre-commit` automatically. On every `git commit`, Husky runs `npx lint-staged` (`lint-staged.config.mjs`):

- **Staged `.ts` / `.tsx` files:** runs `npm run typecheck` (`tsc --noEmit`) and `vitest related --run --passWithNoTests` for tests affected by the staged files. If either check fails, the commit is aborted.
- **Docs or asset-only commits** (no `.ts` / `.tsx` files staged): skips TypeScript compilation and Vitest so commits complete immediately.

### Linting, Formatting, Typecheck, Testing & Production Build

```bash
# Run Biome linter across src/, server/, vite.config.ts, and CSS
npm run lint

# Auto-format files with Biome
npm run format

# Verify formatting without modifying files (CI parity)
npm run format:check

# Run unified Biome lint, format, and import-order checks
npm run check

# Run strict TypeScript typecheck
npm run typecheck

# Run automated unit tests (Vitest)
npm test

# Watch mode for unit tests
npm run test:watch

# Run pre-commit checks manually on staged files
npx lint-staged

# Build optimized production bundle to dist/
npm run build

# Run unit tests and build production bundle & server (used by Cloud Run & Vercel)
npm run build:deploy

# Preview the production build locally
npm run preview
```

---

## Deployment

Namesis builds to a static Vite bundle (`dist/`) plus a standalone Node.js server (`dist-server/`) with ready-to-use security headers, immutable asset caching, `/api/room` relay, and SPA fallback routing. Both Cloud Run and Vercel run `npm run build:deploy` (`npm test && npm run build`) so the full Vitest unit test suite must pass before production builds are deployed.

### Deploy to Vercel

1. Push this repository to GitHub, GitLab, or Bitbucket.
2. Import the repository in [Vercel](https://vercel.com/new) — `vercel.json` is automatically detected (`npm run build:deploy` -> runs `npm test` before `npm run build` -> strips hidden `.map` files from `dist/` -> publishes `dist/`).
3. Click **Deploy**.

Or via CLI:

```bash
npx vercel --prod
```

### Deploy to Google Cloud Run (Antigravity App)

1. Push to `main` — [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs `npm ci`, `npm run check`, `npm run build:deploy` (`npm test && npm run build`), and deploys to Google Cloud Run (`namesis` in `europe-west3`).
2. Configure `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT` in GitHub repository secrets for automated CI/CD deploys.

Or deploy directly via `gcloud`:

```bash
npm ci && npm run build && npm prune --omit=dev
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy namesis \
  --project=famous-continuum-5c43l \
  --source . --no-build --base-image=nodejs22 --run-upload \
  --region=europe-west3 --allow-unauthenticated \
  --max=1 --no-cpu-boost --labels=managed-by=antigravity --quiet
```

### Any Static Host

Run `npm run build:deploy` (to verify unit tests before bundling) or `npm run build` and upload the generated `dist/` directory to Cloudflare Pages, GitHub Pages, AWS S3/CloudFront, or any static file server configured with an SPA fallback to `index.html`.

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
| `public/og-image.jpg` / `public/og-image.svg` | 1200×630 OpenGraph / Twitter social share card |
| `public/manifest.webmanifest` | Hebrew RTL PWA manifest |
| `public/robots.txt` | Crawler allow-all directive |
| `vercel.json` | Vercel build, security headers, asset caching & SPA rewrite |
| `.github/workflows/deploy.yml` | GitHub Actions workflow for Google Cloud Run deployment |
| `server/index.ts` / `server/room.ts` | Node.js static + `/api/room` relay server for Cloud Run |
