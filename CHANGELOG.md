# Changelog

All notable changes to **Namesis** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Note: `package.json` remains pinned at `1.0.0` until an explicit version bump release is cut; shipped milestones since `1.0.0` are tracked below under `[Unreleased]`.

## [Unreleased]

### Added

- **Multi-Country Datasets (6 Shipped Countries):** Expanded beyond Israel (`IL`) to ship official national first-name registries across **6 countries (`IL`, `US`, `GB`, `FR`, `CA`, `IE`)** (`shared/countries.ts`, `src/data/countryDatasetManifest.ts`) with lazy-loaded binary `.bin` packs, Latin/diacritic normalization, country-calibrated rarity tiers, and sharded demographic insights.
- **Bilingual Localization (Hebrew RTL & English LTR):** Added complete English (`en`, LTR) localization (`src/i18n/en.ts`) alongside Hebrew (`he`, RTL), locale-aware Open Graph / Twitter social preview cards (`public/og-image-en.*`, `netlify/edge-functions/social-preview.ts`, `server/socialPreview.ts`), and separate Hebrew/English PWA manifests (`public/manifest.webmanifest`, `public/manifest.en.webmanifest`).
- **Daily Challenge & Archive:** Added deterministic 5-round Daily Challenges per country-local timezone (`src/engine/daily.ts`, `src/engine/dailyArchive.ts`) with streak tracking, playable archive, and shareable result summaries.
- **Team Mode:** Added built-in squad play (`src/engine/teams.ts`) with automatic or custom team rosters and aggregated team standings.
- **Custom Rules & Shareable Presets:** Added configurable round counts (`3 / 5 / 7`), round timers (`20s / 30s / 45s`), custom constraint pools, local per-country presets, and stateless `?preset=` deep-link sharing (`src/network/rulePresets.ts`).
- **Seeded Solo Challenges & Smart Bots:** Added deterministic Seeded Solo Challenges (`src/engine/soloSeedFormat.ts`) for asynchronous friend play alongside 1-click Solo vs. Smart Bots (`easy`, `medium`, `hard`) and Host-Also-Plays mode.
- **Name Explorer & Insights Spotlight:** Added the Name Explorer modal to browse and search any country dataset, plus Winner Name Insights Spotlight with gender split, population sector split (where available), peak popularity year, and historical trend charts.
- **Stats Backup & Export:** Added 100% client-side backup and restore (`src/network/statsBackup.ts`) for Daily Challenge history, Solo career stats, player profile/avatar, and custom rule presets using versioned transfer codes (`NMS1-`) or JSON export/import (Merge or Replace).
- **Bilingual Privacy & Data Notice:** Added an in-app bilingual Privacy & Data Notice modal and a standalone `/privacy` page (`public/privacy/index.html`) documenting local browser storage, manual backups, ephemeral party rooms, optional technical diagnostics, and font loading.
- **Offline-First PWA Service Worker:** Added Workbox-powered PWA service worker (`vite.config.ts`) with precached app shell, `CacheFirst` runtime caching for country datasets and insights shards, offline pack manifest, and update prompts.
- **Real-Time Redis/SSE Relay & Host Failover:** Added `/api/room` HTTP relay and `/api/room/stream` Server-Sent Events (SSE) push server (`server/room.ts`, `server/roomStream.ts`, `server/store.ts`) backed by Redis (`ioredis`) with bounded in-memory fallback and automatic host failover alongside PeerJS WebRTC and `BroadcastChannel`.
- **Observability, Cloud Monitoring, Alert Runbooks & RUM:** Added Real User Monitoring (`web-vitals` ingested at `POST /api/rum` in `server/rum.ts`), `/api/health` and `/api/ready` probes, declarative Google Cloud Monitoring uptime checks, log metrics, SLOs, and alert policies (`monitoring/`), plus operational alert runbooks (`docs/runbooks/`).
- **Playwright E2E & Visual Regression Testing:** Added Chromium Playwright E2E test suite (`playwright.config.ts`, `e2e/`) with screenshot regression baselines against the compiled Node.js server.
- **V8 Code Coverage Thresholds & Test Suite Modularization:** Added Vitest V8 coverage reporting and enforced baseline thresholds (`npm run test:coverage`), modularized oversized unit test suites across `src/`, `server/`, and `tests/`, and enforced a ratcheted **1,500-line test file ceiling** alongside the **800-line production file ceiling** in `scripts/check-architecture.mjs`.
- **Documentation & Contributor Templates:** Added `docs/ARCHITECTURE.md`, updated `docs/GAME_SPEC.md` to v2.0, overhauled `README.md` with an automated drift guard (`tests/readme-sync.test.ts`), and added `CONTRIBUTING.md`, `CHANGELOG.md`, `.github/PULL_REQUEST_TEMPLATE.md`, and `.github/ISSUE_TEMPLATE/`.

### Changed

- **CI, Supply-Chain & Deployment Hardening:** Added strict Biome linting with custom GritQL catch plugins (`biome-plugins/`), internal export auditing (`npm run check:exports`), architecture boundary/cycle auditing (`npm run check:arch`), staged-file hygiene hooks (`.husky/pre-commit`), branch protection ruleset sync, and staged Cloud Run canary deployments with SHA-256 checksum manifests and SLSA build provenance attestations.
- **Telemetry Privacy Hygiene:** Scrubbed checkpoint nicknames and challenger names from telemetry payloads.

## [1.0.0]

### Added

- Initial release of **Namesis** — a real-time Hebrew RTL party game built around the official Israeli CBS (`למ"ס`) first-name registry with live `data.gov.il` fallback lookup.
- Host-authoritative WebRTC (`PeerJS`) multiplayer and local multi-tab (`BroadcastChannel`) sync with QR code and 5-character room code joining.
- Automatic round constraints, Hebrew name normalization (nikud, maqaf, final letters, compound names), competition-ranking scoring (`100 / 70 / 50 / 25`), uniqueness bonus (`+20`), duplicate collision callouts, confetti podium with game highlights, WhatsApp share summary, and synthesized Web Audio SFX.
