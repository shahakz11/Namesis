# Namesis — Game Design & Product Specification

> **Status:** Canonical Production Specification (v2.0)  
> **Product:** **Namesis** — Real-Time Multi-Country Rare Names Party Game (`משחק השמות הנדירים`)  
> **Shipped Country Datasets (6):** Israel (`IL`), United States (`US`), United Kingdom (`GB`), France (`FR`), Canada (`CA`), Ireland (`IE`)  
> **Languages & Direction:** Bilingual — Hebrew (`he`, RTL `dir="rtl"`) and English (`en`, LTR `dir="ltr"`)  
> **Architecture:** Offline-First PWA (VitePWA + Workbox + binary `.bin` packs) with 3-Tier Multiplayer Transport (`BroadcastChannel` v2, HTTPS/SSE/Redis relay with automatic host failover, and `PeerJS` WebRTC fallback)  
> **Target Feel:** Jackbox / Kahoot-tier party game — instant join via QR/link, effortless mobile typing, dramatic rarity reveals, daily puzzle streaks, squad battles, and shareable post-game moments.

---

## Table of Contents

- [1. Product Vision & Design Pillars](#1-product-vision--design-pillars)
- [2. Core Game Loop, State Machine & Screen Overview](#2-core-game-loop-state-machine--screen-overview)
- [3. Multi-Country Datasets, Bilingual Localization & Offline Pack Policies](#3-multi-country-datasets-bilingual-localization--offline-pack-policies)
- [4. Configurable Room Settings, Smart Bots & Verified Constraints](#4-configurable-room-settings-smart-bots--verified-constraints)
- [5. Exact Scoring, Per-Country Calibration & Lookup Specification](#5-exact-scoring-per-country-calibration--lookup-specification)
- [6. v2.0 Game Modes & Social Features](#6-v20-game-modes--social-features)
  - [6.1 Daily Challenge](#61-daily-challenge)
  - [6.2 Team Mode](#62-team-mode)
  - [6.3 Custom Rule Presets](#63-custom-rule-presets)
  - [6.4 Spectators & Shadow Guesses](#64-spectators--shadow-guesses)
  - [6.5 Stats Backup & Cross-Device Transfer](#65-stats-backup--cross-device-transfer)
- [7. Multiplayer Transport, Offline-First PWA, Security & UX/Audio](#7-multiplayer-transport-offline-first-pwa-security--uxaudio)
  - [7.1 3-Tier Multiplayer Transport & SSE/Redis Host Failover](#71-3-tier-multiplayer-transport--sseredis-host-failover)
  - [7.2 Offline-First PWA Service Worker](#72-offline-first-pwa-service-worker)
  - [7.3 Security, XSS & Storage Hygiene](#73-security-xss--storage-hygiene)
  - [7.4 Bilingual UX, Accessibility, Share Templates & Audio Cues](#74-bilingual-ux-accessibility-share-templates--audio-cues)
- [8. Publish Readiness Checklist (Release Gate)](#8-publish-readiness-checklist-release-gate)

---

## 1. Product Vision & Design Pillars

**Core Premise:** Players race against the clock to submit a **real first name** from the active country's official national dataset (`IL`, `US`, `GB`, `FR`, `CA`, or `IE`) that satisfies the round's constraint and belongs to **as few people as possible** — without colliding with another player's choice. Duplicate picks score `0`.

1. **Zero-Friction Multi-Mode Onboarding:** Go from landing page to playing in under 15 seconds — whether hosting a living-room party room (Classic or Team Mode) with phones and spectators, playing today's deterministic Daily Challenge, running a 1-click Solo match against smart bots, or launching a shared Custom Rule Preset URL.
2. **Zero Spoilers While Typing:** During active input, live client feedback validates only script/syntax and deterministic constraints — never database existence or rarity. Dictionary-backed constraints (`unisex`) are always deferred to round reveal so live input cannot leak dataset membership.
3. **Drama in the Reveal:** Real national population/birth counts, country-calibrated rarity tiers, logarithmic rarity meters, sharded demographic insights, duplicate collision callouts, and Final Round **2×** double points turn every round into a high-stakes reveal.
4. **Offline-First & Resilient by Default:** Country datasets ship as compact binary `.bin` packs cached via Workbox `CacheFirst` runtime rules (`IL` included in the default offline pack; `US`, `GB`, `FR`, `CA`, `IE` loaded on demand with idle prefetch). For `IL`, local lookups gracefully augment with `data.gov.il` under a strict `2.5s` timeout. Cross-device multiplayer uses a 3-tier transport hierarchy with automatic SSE/Redis host failover.

---

## 2. Core Game Loop, State Machine & Screen Overview

### 2.1 State Machine Overview

```text
HOME ──┬──► DAILY CHALLENGE (5 deterministic rounds, country-local timezone, 1× multiplier) ──► PODIUM / SHARE
       ├──► SOLO VS BOTS (hostPlays=true, optional untimed 0s, 3 bots) ──► LOBBY ──┐
       ├──► CUSTOM PRESET (?preset=<hex>&c=<country>) ───────────────────► LOBBY ──┤
       └──► PARTY ROOM (Host / Join Player / Join Spectator) ────────────► LOBBY ──┘
                                                                             │
                                                                             ▼
     LOBBY ──► COUNTDOWN (3s) ──► INPUT (0/20/30/45s) ──► FINALIZING (<=2.5s) ──► RESULTS ──► [Next Round -> COUNTDOWN]
                                                                                     │
                                                                              (Final Round)
                                                                                     ▼
                                                                                  PODIUM ──► LOBBY (Play Again)
```

- **Room Phases (`RoundPhase` in `src/types.ts`):** `"lobby" | "countdown" | "input" | "finalizing" | "results" | "podium"`.
- **App Roles (`AppRole` in `src/types.ts`):** `"host" | "player" | "spectator"`.

### 2.2 Screen-by-Screen Specification

#### Screen 1: Home (`home`)
- **Utility Header:** Country switcher (`IL`, `US`, `GB`, `FR`, `CA`, `IE`), UI language toggle (`he` RTL / `en` LTR), "How to Play" modal trigger, Stats Backup modal trigger, and Sound Mute toggle (persisted in `localStorage` under `namesis_muted`).
- **Hero:** Dynamic country badge, `Namesis` wordmark (`dir="ltr"`), and localized tagline adapted to the selected country dataset.
- **Primary Entry Points:**
  1. **Daily Challenge Banner:** Shows today's puzzle number (`#N`), country-local timezone reset countdown (`HH:MM:SS`), current/best streak, spoiler-free rarity grid if completed, and archive access back to `2026-01-01`.
  2. **Join Existing Room Card:** Auto-populates when URL contains `?room=XXXXX` (room code `4–6` uppercase alphanumeric chars, `dir="ltr"`), nickname (`2–18` chars), curated avatar picker (16 emojis × 8 ring colors), and option to join as a Spectator when `allowSpectators` is enabled or the room is full.
  3. **Host / Solo Action Card:**
     - **Create New Room (Host):** Opens Lobby in Host mode (`hostPlays: false` by default).
     - **Solo vs. Smart Bots:** 1-click solo session (`hostPlays: true`, 3 bots at `medium` difficulty, supports untimed `0s` rounds and 24-hour local checkpoint resume).
  4. **Imported Rule Preset Banner:** Automatically displayed when entering via a valid `?preset=` deep link, allowing immediate launch or local save.

#### Screen 2: Lobby (`lobby`)
- **Invite & Connection Panel:** Live transport status indicator (connecting / HTTPS relay / PeerJS / local-only), large room code (`5` unambiguous characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` omitting `0/O/1/I`, hideable in Streamer Mode), locally rendered QR code, Copy Link, and native Share actions.
- **Players & Spectators Roster:** Up to **24 players** (`MAX_PLAYERS_PER_ROOM = 24`) and **16 spectators** (`MAX_SPECTATORS_PER_ROOM = 16`). Displays avatar badge, role/bot badges, ready indicators, Team Mode squad badges/selectors, host kick/rename/transfer-host controls, and spectator "Claim Seat" action when slots are open in Lobby.
- **Room Settings Panel:** Full host configuration (Section 4.1) with read-only summary badges for non-host clients.
- **Start Readiness:**
  - Classic mode: requires `>= 2` active players (`connected || isBot`).
  - Team Mode: requires `>= 2` active players distributed across `>= 2` non-empty squads (`canStartTeamGame` in `src/engine/teams.ts`).

#### Screen 3: Pre-Round Countdown (`countdown`) — `3` Seconds
- Reveals `Round X / Y`, Final Round **2×** badge when `resolveRoundMultiplier` returns `2`, animated `3 → 2 → 1` ticks (`countdown_tick` SFX), and the active round's constraint card.
- Clears `joinedMidRound = false` on waiting players so they participate in the incoming round, then transitions to `input` with `round_start` SFX.

#### Screen 4: Active Input (`input`)
- **Timer & Controls:** Smooth countdown bar (`20s` / `30s` / `45s`, or untimed `0s` in Solo non-Daily mode) updated via targeted DOM patching so mobile keyboards never dismiss or lose focus. Host can pause (`isPaused`), extend (`+15s`, growing `roundTotalDurationMs`), or end the round early. Urgent tick SFX plays at `<= 5s`.
- **Active Player Input:** Script-aware input direction (`rtl` / `lang="he"` for `IL`; `ltr` / `lang="en"` or `lang="fr"` for Latin packs). Live validation checks syntax and deterministic constraints only; `unisex` is explicitly deferred (`liveClientCheck: false`).
- **Spectator & Mid-Round Joiner Experience:** Renders a strictly client-local **Shadow Guess** card (Section 6.4) so spectators and mid-round joiners can play along privately without affecting room state.
- **Host Big-Screen Mode (`hostPlays === false`):** Displays live submission status pills (`submittedPlayerIds`) without revealing secret guesses before reveal.
- **Finalizing (`finalizing`):** Triggered when all non-AFK active players submit, timer hits `0`, or host ends early. If `IL` names require `data.gov.il` fallback, bounded strictly at `<= 2.5s`. On transient DB/scoring error, holds in `finalizing` with `scoringError` so the host can retry or skip the round.

#### Screen 5: Dramatic Results Reveal (`results`)
- **Reveal Sequence:** Disqualified / duplicate collision callouts first (`duplicate_buzzer` SFX), followed by staggered reveal from most common to rarest, culminating in Rank #1 (`rare_hit` SFX + confetti on ultra-rare bonus), with instant skip and `prefers-reduced-motion` support.
- **Per-Player Card:** Canonical name, country-formatted population/birth count, rarity tier badge, logarithmic rarity meter, optional demographic insights drawer (sharded JSON), points breakdown (`basePoints`, `+20` ultra-rare bonus, and `×2` Final Round multiplier when active), and cosmetic Rank-1 win streak badge.
- **Shadow Guess Evaluation Card:** Shown privately to spectators / mid-round joiners who locked a shadow guess, displaying their hypothetical rank, points, and collision status.
- **Team Standings & Ephemeral Reactions:** When Team Mode is enabled, shows per-round squad averages alongside individual results. Includes a 6-emoji live reaction tray (`🔥`, `😂`, `🤯`, `👏`, `💎`, `💀`).
- **Auto-Advance:** Configurable results auto-advance timer (`0`, `10`, `15`, or `20` seconds; defaults to `15s` in big-screen party mode and `0s` in host-plays / Solo / Daily modes).

#### Screen 6: Podium & Highlights (`podium`)
- Responsive 3-column podium (`🥈 | 🥇 | 🥉` on desktop; `🥇 → 🥈 → 🥉` on mobile) with shared ranks on ties (individual or Team Mode squad podium).
- **Dynamic Highlights:** Rarest Valid Name, Most Common Blunder (using per-country `bigBlunderThreshold`, falling back to total duplicate collisions), and Most Consistent Player (`validRounds` desc → `firstPlaceCount` desc → `bestRarityCount` asc).
- **Actions:** Shareable summary / Daily spoiler-free rarity grid, Instant Play-Again (`lobby` reset preserving roster and settings), or Return Home.

---

## 3. Multi-Country Datasets, Bilingual Localization & Offline Pack Policies

### 3.1 Shipped Country Datasets (All 6 Countries)

Canonical country metadata lives in `shared/countries.ts`, `src/data/countryBootMeta.ts`, `src/data/countryDatasetManifest.ts`, and `src/data/countryRegistry.ts`. Every country ships as a compact binary `.bin` pack emitted via Vite virtual modules (`virtual:names-db-<slug>`) plus sharded demographic insight JSON assets.

| Country | Flag | Official Data Source | Names (`nameCount`) | Count Range | Binary Asset (`virtualModuleId`) | Insights Shards & Coverage | Metric & Layout | Fuzzy Strategy | Default Locale | Daily Timezone (IANA) | Offline Pack Policy | Idle Prefetch |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **`IL`** | 🇮🇱 | Israel CBS (`למ״ס`) | **19,734** | `5 – 130,529` | `names-db-il.bin` (`virtual:names-db-il`) | **32** shards (`nameInsightsData.json.br`, Brotli), `1949–2024` | `residents` / `sectors` | `hebrew_final_letters` | `he` | `Asia/Jerusalem` | **`default`** | `false` |
| **`US`** | 🇺🇸 | U.S. SSA | **105,940** | `5 – 5,274,520` | `names-db-us.bin` (`virtual:names-db-us`) | **256** shards (`nameInsightsData.json.br`, Brotli), `1880–2025` | `births` / `decades-only` | `none` | `en` | `America/New_York` | **`on-demand`** | `true` |
| **`GB`** | 🇬🇧 | UK ONS · NRS · NISRA | **39,751** | `3 – 216,053` | `names-db-gb.bin` (`virtual:names-db-gb`) | **64** shards (`nameInsightsData.json.br`, Brotli), `1996–2025` (NI from 1997) | `births` / `decades-only` | `dedupe_key` | `en` | `Europe/London` | **`on-demand`** | `true` |
| **`FR`** | 🇫🇷 | France INSEE | **43,459** | `5 – 2,256,975` | `names-db-fr.bin` (`virtual:names-db-fr`) | **64** shards (`nameInsightsData.json.br`, Brotli), `1900–2025` | `births` / `decades-only` | `dedupe_key` | `en` | `Europe/Paris` | **`on-demand`** | `true` |
| **`CA`** | 🇨🇦 | Statistics Canada | **18,995** | `5 – 68,025` | `names-db-ca.bin` (`virtual:names-db-ca`) | **32** shards (`nameInsightsData.json.br`, Brotli), `1991–2025` | `births` / `decades-only` | `dedupe_key` | `en` | `America/Toronto` | **`on-demand`** | `true` |
| **`IE`** | 🇮🇪 | CSO Ireland (PxStat) | **6,051** | `3 – 73,225` | `names-db-ie.bin` (`virtual:names-db-ie`) | **16** shards (`nameInsightsData.json.br`, Brotli), `1964–2025` | `births` / `decades-only` | `dedupe_key` | `en` | `Europe/Dublin` | **`on-demand`** | `true` |

- **Remote Fallback Scope:** Only `IL` supports live remote fallback (`data.gov.il` with `2.5s` timeout); `US`, `GB`, `FR`, `CA`, and `IE` run 100% against their bundled local `.bin` packs (`supportsRemoteFallback: false`, `defaultSkipNetwork: true`).
- **Offline Pack Inclusion:** `IL` (`offlinePackPolicy: "default"`) is included in `offline-pack.json` so first-time offline play works immediately. `US`, `GB`, `FR`, `CA`, and `IE` (`offlinePackPolicy: "on-demand"`, `idlePrefetchEligible: true`) are excluded from the default offline pack to keep initial downloads lean and are fetched on demand (or opportunistically during browser idle) and cached via Workbox `CacheFirst` (`namesis-names-db-v3`, 30-day expiration).

### 3.2 Bilingual Localization (`he` RTL & `en` LTR)

Implemented in `src/i18n/index.ts` with zero runtime i18n library dependencies:

- **Supported UI Locales (`UiLocale`):** `"he"` (`dir="rtl"`, number locale `"he-IL"`, manifest `/manifest.webmanifest`) and `"en"` (`dir="ltr"`, number locale `"en-US"`, manifest `/manifest.en.webmanifest`).
- **Initial Locale Resolution Precedence (`resolveInitialLocale`):**
  1. **URL Query Parameter:** Explicit `?lang=he` or `?lang=en` (highest precedence for direct entry/deep links).
  2. **Persisted User Preference:** `localStorage` key `namesis_ui_lang_v1` (stored independently from `namesis_home_country_v1` so switching country packs does not override an explicit language choice).
  3. **Country Hint Default Locale:** URL `?country=` or `?c=` hint (e.g., `US`, `GB`, `FR`, `CA`, `IE` default to `"en"`; `IL` defaults to `"he"` via `getDefaultLocaleForGameCountry`).
  4. **Browser Language Detection:** Inspects `navigator.languages` / `navigator.language` (`he*` / `iw*` → `"he"`; `en*` → `"en"`). Skipped automatically in hermetic Vitest runs unless explicitly passed.
  5. **Default Fallback:** `"he"`.
- **Lazy Catalog Loading:**
  - Core Hebrew (`./he`) is bundled inline for zero-latency RTL boot.
  - Core English (`./en`) is dynamically imported on demand (`import("./en")`) when switching to `"en"`, with build-time preload injection for English entry URLs (`englishBootPreloadHtmlPlugin`).
  - Deferred catalogs (`./deferredHe` and `./deferredEn`) load lazily via single-flight promises (`ensureDeferredHebrewCatalog`, `ensureDeferredEnglishCatalog`) when entering gameplay/modal routes so landing-page bundles stay minimal.

---

## 4. Configurable Room Settings, Smart Bots & Verified Constraints

### 4.1 Room Settings Data Contract (`GameSettings` in `src/types.ts`)

```ts
export interface GameSettings {
  country: "IL" | "US" | "GB" | "FR" | "CA" | "IE";   // Default: "IL"
  roundsCount: 3 | 5 | 7;                              // Default: 5
  roundDurationSec: 0 | 20 | 30 | 45;                  // Default: 30 (0 = untimed, Solo non-Daily only)
  constraintMode: "classic" | "spicy" | "none" | "custom"; // Default: "classic"
  customConstraintId: ConstraintId;                    // Default: "none"
  customConstraintPool?: ConstraintId[];               // Optional subset when constraintMode === "custom"
  botDifficulty: "easy" | "medium" | "hard";           // Default: "medium"
  hostPlays: boolean;                                  // Default: false (true in Solo quick-start)
  teamMode?: boolean;                                  // Default: false
  teamCount?: 2 | 3 | 4;                               // Default: 2 when teamMode is enabled
  resultsAutoAdvanceSec?: 0 | 10 | 15 | 20;            // Default: 15 (big-screen) / 0 (hostPlays, Solo, Daily)
  allowSpectators?: boolean;                           // Default: true
  friendlyNicknames?: boolean;                         // Default: false (curated safe nicknames + rerolls)
  finalRoundMultiplier?: boolean;                      // Default: true (2x final round when roundsCount >= 2)
  countdownSec: number;                                // Default: 3
}
```

### 4.2 Constraint Selection Algorithm per Mode

Rooms track `usedConstraints: ConstraintId[]` and `roundConstraints: Record<number, ConstraintId>`:
- **`classic`:**
  - Round 1 is **always `none`** (open warm-up round).
  - Rounds `2..N` sample uniformly without replacement from the country's **Classic active pool** (**10 constraints** for `IL`, `US`, `GB`, `FR`, `CA`; **9 constraints** for `IE`, which omits `unisex`).
- **`spicy`:**
  - Every round (`1..N`, including Round 1) draws without replacement: **70% probability from the Spicy pool** (7 constraints) and **30% from the Classic pool**, falling back to the other pool if exhausted.
- **`none`:**
  - Every round uses `none`.
- **`custom`:**
  - Uses `customConstraintPool` (or Round 1 `customConstraintId` plus remaining active constraints) without replacement.

### 4.3 Smart Bots & Localized Personalities

- **Roster (up to 6 bots per room):** Bot personas are keyed by active UI locale (`getBotPersonasForLocale` in `src/engine/calibration.ts`), decoupled from dataset country:
  - **Hebrew (`he`):** `יעל (בוט)` 🦊, `תומר (בוט)` 🦉, `דנה (בוט)` ✨, `איתי (בוט)` 🦁, `רוני (בוט)` 🐙, `עומר (בוט)` 🐢.
  - **English (`en`):** `Maya (Bot)` 🦊, `Noah (Bot)` 🦉, `Chloe (Bot)` ✨, `Liam (Bot)` 🦁, `Zoe (Bot)` 🐙, `Ethan (Bot)` 🐢.
- **Difficulty Tier Weights (using per-country `botBucketThresholds` from Section 5.5):**
  - `easy`: 55% Common (`>= commonMinInclusive`), 35% Medium (`mediumMinInclusive .. commonMinInclusive - 1`), 10% Uncommon (`uncommonMinInclusive .. mediumMinInclusive - 1`), 0% Rare (`< uncommonMinInclusive`).
  - `medium`: 15% Common, 30% Medium, 40% Uncommon, 15% Rare.
  - `hard`: 0% Common, 10% Medium, 35% Uncommon, 55% Rare.
- **Zero Cheating & Timing:** Bots choose strictly from the active dataset + `constraintId` + `alreadyPickedByBots` (avoiding wasteful bot-on-bot collisions when candidates exist) and never read human guesses. Staggered delays sample in `[max(3000, duration * 0.18), max(min + 2000, duration * 0.78)]` and cancel cleanly via `roundToken` on phase transitions or room exit.

### 4.4 Verified Hebrew Constraints (`IL` — `src/engine/constraints/catalogIl.ts`)

Total for `IL`: `none` + **10 Classic** + **7 Spicy** = **18 constraints** (every constraint verified against the 19,734-name CBS dataset, including 333 CBS-verified `UNISEX_NAMES`).

> Helpers: `lettersOnly(norm) = norm.replace(/[\s\-"']/g, "")`; `unifyFinalLetters(s)` maps `ך→כ, ם→מ, ן→נ, ף→פ, ץ→צ`.

| # | ID | Tier | Hebrew Label | English Label | Exact Predicate (on canonical `norm`) | Live Client Check? |
|---|---|---|---|---|---|---|
| 0 | `none` | `classic` | `ללא הגבלה` | No Restriction | `true` | Always ✓ |
| 1 | `starts_alef` | `classic` | `מתחיל באות א׳` | Starts with Alef | `norm.startsWith("א")` | Yes |
| 2 | `starts_yod` | `classic` | `מתחיל באות י׳` | Starts with Yod | `norm.startsWith("י")` | Yes |
| 3 | `starts_shin` | `classic` | `מתחיל באות ש׳` | Starts with Shin | `norm.startsWith("ש")` | Yes |
| 4 | `starts_mem` | `classic` | `מתחיל באות מ׳` | Starts with Mem | `norm.startsWith("מ")` | Yes |
| 5 | `starts_ayin` | `classic` | `מתחיל באות ע׳` | Starts with Ayin | `norm.startsWith("ע")` | Yes |
| 6 | `short_3` | `classic` | `שם קצר (עד 3 אותיות)` | Short Name (2–3 letters) | `2 <= lettersOnly(norm).length <= 3` | Yes |
| 7 | `long_5` | `classic` | `שם ארוך (5 אותיות ומעלה)` | Long Name (5+ letters) | `lettersOnly(norm).length >= 5` | Yes |
| 8 | `ends_he` | `classic` | `נגמר באות ה׳` | Ends with He | `norm.endsWith("ה")` | Yes |
| 9 | `ends_vowel` | `classic` | `נגמר באם קריאה` | Ends with a Vowel Letter | `/[אהוי]$/.test(norm)` | Yes |
| 10 | `unisex` | `classic` | `שם יוניסקס` | Unisex Name | `matchesIlUnisex(norm)` (333 CBS-verified names) | Deferred (`false`) |
| 11 | `ends_final_letter` | `spicy` | `אות סופית בסוף` | Ends with a Final Letter | `/[ךםןףץ]$/.test(norm)` | Yes |
| 12 | `no_repeated_letters` | `spicy` | `בלי אותיות חוזרות` | All Unique Letters | `s = unifyFinalLetters(lettersOnly(norm)); s.length >= 4 && unique(s)` | Yes |
| 13 | `has_repeated_letter` | `spicy` | `אות שחוזרת פעמיים` | Repeated Letter | `s = unifyFinalLetters(lettersOnly(norm)); !unique(s)` | Yes |
| 14 | `no_yod_vav` | `spicy` | `בלי י׳ ובלי ו׳` | No Yod or Vav | `norm.length > 0 && !/[יו]/.test(norm)` | Yes |
| 15 | `contains_het_or_tet` | `spicy` | `מכיל ח׳ או ט׳` | Contains Chet or Tet | `/[חט]/.test(norm)` | Yes |
| 16 | `contains_el_or_yah` | `spicy` | `מכיל "אל" או "יה"` | Contains "El" or "Yah" | `norm.includes("אל") || norm.includes("יה")` | Yes |
| 17 | `starts_rare_letter` | `spicy` | `אות פתיחה נדירה` | Rare Starting Letter | `/^[הוזטכק]/.test(norm)` | Yes |

### 4.5 Verified Latin Constraints (`US`, `GB`, `FR`, `CA`, `IE` — `src/engine/constraints/catalogUs.ts`)

Total for `US`, `GB`, `FR`, `CA`: `none` + **10 Classic** + **7 Spicy** = **18 constraints**.  
Total for **`IE`** (`IE_ACTIVE_CONSTRAINT_IDS` in `src/engine/activeConstraintIds.ts`): `none` + **9 Classic** + **7 Spicy** = **17 constraints** (`unisex` is excluded because Ireland's 6,051-name CSO pool has fewer than 100 unisex names, keeping every active `IE` constraint above 250 matching names).

> Helper: `latinLettersOnly(norm)` folds diacritics and non-NFD Latin ligatures (`æ→ae`, `œ→oe`, `ø→o`, `ł→l`, `ß→ss`, `ð→d`, `þ→th`, `đ→d`) and strips separators/non-ASCII-letters to lowercase `a-z`.

| # | ID | Tier | English Label | Hebrew Label | Exact Predicate (on folded Latin letters) | Live Client Check? |
|---|---|---|---|---|---|---|
| 0 | `none` | `classic` | No Restriction | `ללא הגבלה` | `true` | Always ✓ |
| 1 | `starts_a` | `classic` | Starts with A | `מתחיל באות A` | First letter is `a` | Yes |
| 2 | `starts_j` | `classic` | Starts with J | `מתחיל באות J` | First letter is `j` | Yes |
| 3 | `starts_m` | `classic` | Starts with M | `מתחיל באות M` | First letter is `m` | Yes |
| 4 | `starts_s` | `classic` | Starts with S | `מתחיל באות S` | First letter is `s` | Yes |
| 5 | `starts_c` | `classic` | Starts with C | `מתחיל באות C` | First letter is `c` | Yes |
| 6 | `short_4` | `classic` | Short Name (2–4 letters) | `שם קצר (2–4 אותיות)` | `2 <= countLatinLetters(norm) <= 4` | Yes |
| 7 | `long_7` | `classic` | Long Name (7+ letters) | `שם ארוך (7 אותיות ומעלה)` | `countLatinLetters(norm) >= 7` | Yes |
| 8 | `ends_a` | `classic` | Ends with A | `נגמר באות A` | Last letter is `a` | Yes |
| 9 | `ends_vowel` | `classic` | Ends with a Vowel | `נגמר באות ניקוד` | Last letter is `a / e / i / o / u` | Yes |
| 10 | `unisex` *(omitted in `IE`)* | `classic` | Unisex Name | `שם יוניסקס` | Country-specific unisex matcher (`US`/`GB`/`FR`/`CA`) | Deferred (`false`) |
| 11 | `ends_consonant` | `spicy` | Ends with a Consonant | `נגמר בעיצור` | Last letter is not `a / e / i / o / u` | Yes |
| 12 | `no_repeated_letters` | `spicy` | All Unique Letters | `בלי אותיות חוזרות` | `>= 5` letters, all unique | Yes |
| 13 | `has_double_letter` | `spicy` | Double Letter | `אות כפולה ברצף` | Contains two identical adjacent letters (e.g. `Emma`, `Aaron`) | Yes |
| 14 | `no_e_or_a` | `spicy` | No A or E | `בלי A ובלי E` | Contains neither `a` nor `e` | Yes |
| 15 | `contains_rare_letter` | `spicy` | Contains Q, X, Z, or V | `מכיל Q, X, Z או V` | Includes at least one `q`, `x`, `z`, or `v` | Yes |
| 16 | `ends_y` | `spicy` | Ends with Y | `נגמר באות Y` | Last letter is `y` | Yes |
| 17 | `starts_rare_letter` | `spicy` | Rare Starting Letter | `אות פתיחה נדירה` | First letter is `q / u / v / x / y / z` | Yes |

---

## 5. Exact Scoring, Per-Country Calibration & Lookup Specification

### 5.1 Multi-Country Text Normalization (`src/engine/normalize.ts`)

All inputs first strip invisible BiDi/zero-width control characters (`stripInvisibleBidiMarks`). Each country uses a deterministic `CountryNormalizer`:

| Country | Mode | Separators Preserved? | Length Bounds | Canonicalization & Dedupe Key |
|---|---|---|---|---|
| **`IL`** | Hebrew | Yes (` `, `-`, `'`, `"`) | `2..30` letters (`maxRawLength: 30`) | Strips nikud/cantillation, normalizes dashes/maqaf/geresh/gershayim, collapses whitespace, tightens `-`. Dedupe key: `unifyFinalLetters(normalizeHebrewName(input))`. |
| **`US`** | Latin `ascii-compact` | No (strips ` `, `-`, `'`) | `2..15` ASCII letters (`maxRawLength: 30`) | NFD diacritic strip, strips separators, Title Case (`^[A-Z][a-z]+$`). Dedupe key: lowercase normalized token. |
| **`GB`, `FR`, `CA`, `IE`** | Latin `nfc` | Yes (` `, `-`, `'`) | `2..30` letters (`maxRawLength: 30`) | Unicode NFC, normalizes dashes/apostrophes, folds non-NFD ligatures (`æ`, `œ`, `ø`, `ł`, `ß`, `ð`, `þ`, `đ`) and diacritics for matching/deduping (`Chloé` ≡ `Chloe`, `Seán` ≡ `Sean`). |

### 5.2 Database Lookup Resolution Order & `IL` Remote Fallback

1. **Hebrew (`IL`):**
   - Exact normalized match → bidirectional space ↔ hyphen exact (`בת שבע` ↔ `בת-שבע`) → final-letter-unified fuzzy match (`אברהמ` → `אברהם`) → bidirectional space ↔ hyphen fuzzy match.
   - **Live `data.gov.il` Fallback (`IL` only):** Invoked only when local steps miss AND syntax is valid AND deterministic constraints pass. Uses `AbortController` with a strict **`2,500 ms`** timeout, caches hits and misses per session by unified key, ignores metadata columns (`_id`, `rank`), and degrades silently offline or on CORS/timeout without ever stalling `finalizeRound` past `2.5s`.
2. **Latin `ascii-compact` (`US`):** Exact Title-Case match → lowercase fuzzy fallback.
3. **Latin `nfc` (`GB`, `FR`, `CA`, `IE`):** Exact NFC match → bidirectional space ↔ hyphen exact → segment Title-Case exact → diacritic-and-ligature-folded fuzzy match across space/hyphen variants.

### 5.3 Per-Submission Evaluation Order (`scoreRound` in `src/engine/scoring.ts`)

Evaluated concurrently via `Promise.all` for all active (`!player.joinedMidRound`) players:
1. **No Submission:** Empty trimmed input → `status: "no_submission"`, `points: 0`.
2. **Invalid Syntax:** `!normalizer.isValid(rawInput)` → `status: "not_found"`, `points: 0`.
3. **Synchronous Local Lookup:** `db.lookup(norm)`.
4. **Constraint Check (Before Network):** Evaluate `matchesConstraint(candidateForConstraint, constraintId, activeCountry)`. If `false` → `status: "invalid_constraint"`, `points: 0` (never triggers `data.gov.il` lookup).
5. **Optional Remote Fallback (`IL` only):** If local lookup missed, call `db.lookupWithFallback(norm)` and re-verify `matchesConstraint` on the returned canonical name.
6. **Existence Check:** If `!finalLookup.found || finalLookup.count < 1` → `status: "not_found"`, `points: 0`.
7. **Duplicate Detection:** Group tentatively valid submissions by `normalizer.toDedupeKey(canonicalName)`. Any group with `length > 1` marks **every** colliding submission as `status: "duplicate"`, `points: 0`.

### 5.4 Competition Ranking, Uniqueness Bonus & Final Round 2× Multiplier

Remaining `status === "valid"` submissions are sorted ascending by `count` (tie-breaking internally by `submittedAt`, then `player.id` for deterministic ordering) and assigned **Standard Competition Ranking (`1, 1, 3, 4`)**:
- **Base Rank Points (`RANK_BASE_POINTS`):**
  - `rank === 1`: **`100`** pts
  - `rank === 2`: **`70`** pts
  - `rank === 3`: **`50`** pts
  - `rank >= 4`: **`25`** pts
- **Country-Calibrated Uniqueness Bonus (`rarityBonus`):**
  - If `status === "valid"` and `count > 0 && count < cal.ultraRareThreshold`: **`+20` pts** (`cal.ultraRareBonusPoints = 20` across all 6 countries); otherwise `0`.
  - Exact per-country `ultraRareThreshold` values are defined in Section 5.5 (`IL: 15`, `US: 50`, `GB: 15`, `FR: 30`, `CA: 15`, `IE: 10`).
- **Final Round 2× Score Multiplier (`resolveRoundMultiplier` in `src/types.ts`, `ScoreRoundOptions.multiplier` in `src/engine/scoring.ts`):**
  - Formula for valid submissions:
    ```ts
    points = (basePoints + rarityBonus) * multiplier
    ```
  - `multiplier` resolves to **`2`** if and only if:
    1. Not in Daily Challenge (`options?.dailyChallenge` is falsy — Daily Challenge always uses `multiplier = 1`),
    2. `room.settings.finalRoundMultiplier !== false` (enabled by default in `DEFAULT_GAME_SETTINGS`),
    3. `room.settings.roundsCount >= 2`, AND
    4. `room.round === room.settings.roundsCount` (the final round).
  - Otherwise `multiplier = 1`. Disqualified/missed submissions always score `0`.
  - *(Example: On the Final Round with `finalRoundMultiplier: true`, a Rank #1 `IL` pick with `count = 9` (`< 15`) earns `(100 + 20) × 2 = 240` pts; a Rank #2 non-ultra-rare pick earns `(70 + 0) × 2 = 140` pts.)*
- **Leaderboard & Podium Tie-Breakers (`rankLeaderboard` / `computePodium`):**
  1. `score` descending
  2. `bestRarityCount` ascending (rarest valid name found in the game)
  3. `firstPlaceCount` descending (number of Rank-1 rounds)
  4. Players tied across all three criteria share the same competition rank (`1, 1, 3`).

### 5.5 Per-Country Calibration Tables (`src/engine/calibration.ts`)

All 6 shipped countries use dedicated calibration profiles. Rarity tier thresholds are **exclusive upper bounds** (`count < threshold`):
- **`legendary`:** `count < legendaryMaxExclusive`
- **`very_rare`:** `legendaryMaxExclusive <= count < veryRareMaxExclusive`
- **`rare`:** `veryRareMaxExclusive <= count < rareMaxExclusive`
- **`familiar`:** `rareMaxExclusive <= count < familiarMaxExclusive`
- **`mainstream`:** `count >= familiarMaxExclusive`

| Country | `legendary` (`<`) | `very_rare` (`<`) | `rare` (`<`) | `familiar` (`<`) | `mainstream` (`>=`) | `ultraRareThreshold` (`<` for `+20` pts) | `rarityPctMaxCount` | Bot Buckets (`common` / `medium` / `uncommon` min inclusive) | `bigBlunderThreshold` | `fallbackGuess` | `locale` / `collationLocale` |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **`IL`** | `100` (`1–99`) | `500` (`100–499`) | `2,500` (`500–2,499`) | `15,000` (`2,500–14,999`) | `15,000+` | **`15`** (`+20`) | `100,000` | `12,000` / `3,000` / `500` | `5,000` | `דוד` | `he-IL` / `he` |
| **`US`** | `500` (`1–499`) | `2,500` (`500–2,499`) | `15,000` (`2,500–14,999`) | `100,000` (`15,000–99,999`) | `100,000+` | **`50`** (`+20`) | `5,000,000` | `100,000` / `15,000` / `2,000` | `50,000` | `James` | `en-US` / `en` |
| **`GB`** | `120` (`1–119`) | `600` (`120–599`) | `3,000` (`600–2,999`) | `17,500` (`3,000–17,499`) | `17,500+` | **`15`** (`+20`) | `215,000` | `17,500` / `3,500` / `600` | `12,000` | `Jack` | `en-GB` / `en` |
| **`FR`** | `300` (`1–299`) | `1,500` (`300–1,499`) | `10,000` (`1,500–9,999`) | `60,000` (`10,000–59,999`) | `60,000+` | **`30`** (`+20`) | `2,000,000` | `50,000` / `10,000` / `1,500` | `30,000` | `Marie` | `fr-FR` / `fr` |
| **`CA`** | `80` (`1–79`) | `400` (`80–399`) | `2,000` (`400–1,999`) | `12,000` (`2,000–11,999`) | `12,000+` | **`15`** (`+20`) | `70,000` | `10,000` / `2,500` / `400` | `5,000` | `William` | `en-CA` / `en` |
| **`IE`** | `60` (`1–59`) | `300` (`60–299`) | `1,500` (`300–1,499`) | `10,000` (`1,500–9,999`) | `10,000+` | **`10`** (`+20`) | `75,000` | `8,000` / `2,000` / `300` | `4,000` | `John` | `en-IE` / `en` |

- **Logarithmic Rarity Meter (`computeRarityPct` in `src/engine/scoring.ts`):**
  ```ts
  const maxLog = Math.log10(cal.rarityPctMaxCount);
  const rarityPct = Math.round(
    Math.max(8, Math.min(100, (1 - Math.log10(Math.max(1, count)) / maxLog) * 100)),
  );
  ```

### 5.6 Edge Cases & Concurrency Matrix

| Edge Case | Required Behavior |
|---|---|
| **Double `finalizeRound` race** | Guarded by `isFinalizingRound` mutex + `phase === "input"` check + monotonic `roundToken`. Transitions immediately to `"finalizing"` before awaiting async lookups. |
| **Mid-round joiner** | Allowed during any phase (`joinedMidRound: true`). Sees Shadow Guess play-along card during `input` and automatically joins active play at the next `countdown`. |
| **AFK auto-benching** | Players missing consecutive rounds (`consecutiveMissedRounds`) can be marked `isAfkBenched: true` so disconnected/idle phones do not stall round auto-advance until they return. |
| **Player kicked mid-round** | Removed from `room.players` and active submissions; receives `{ type: "KICKED", reasonCode: "HOST_KICKED" }`; triggers immediate auto-advance check. |
| **Duplicate nickname on join** | Host normalizes nicknames (`trim().toLowerCase()`) and appends ` (2)`, ` (3)`, etc. When `friendlyNicknames` is enabled, enforces curated safe nicknames with host-authoritative reroll limits. |
| **Browser refresh / reconnect** | Persists session state in storage with 2-hour TTL (`DEFAULT_SESSION_TTL_MS`) and cryptographic `reconnectToken` (`^[A-Za-z0-9_-]{32,128}$`) so rejoining restores score and submissions without creating ghosts or allowing session hijacking. |
| **Host disconnect** | On HTTPS/SSE relay, triggers automatic host failover after `15s` grace (`HOST_FAILOVER_GRACE_MS = 15_000`) or immediate handoff on graceful host leave (Section 7.1). |
| **All players disqualified** | Displays friendly empty-round callout, awards `0` points, preserves Podium/Highlights stability, and lets host advance normally. |
| **Remote timer sync & wire privacy** | Clients derive countdowns from host-synced `roundRemainingMs` (immune to clock skew). During `input` and `finalizing`, `SanitizedRoomState` strips all other players' guesses, transmitting only `submittedPlayerIds` + the recipient's own submission. |

---

## 6. v2.0 Game Modes & Social Features

### 6.1 Daily Challenge

Implemented in `src/engine/daily.ts`, `src/engine/dailyDate.ts`, and `src/engine/dailyRarity.ts`:

- **Zero-Backend Deterministic Puzzles:** Every player on the same country-local calendar date (`YYYY-MM-DD`) receives the exact same **5-round** (`DAILY_ROUNDS_COUNT = 5`) constraint sequence.
- **Country-Local IANA Timezones:**
  - `IL`: `Asia/Jerusalem`
  - `US`: `America/New_York`
  - `GB`: `Europe/London`
  - `FR`: `Europe/Paris`
  - `CA`: `America/Toronto`
  - `IE`: `Europe/Dublin`
  - Next-midnight countdown (`getMsUntilNextDailyReset`) uses binary search over a 26-hour window so DST spring-forward and fall-back transitions remain exact to the second.
- **Launch Archive Epoch:** `DAILY_LAUNCH_DATE_KEY = "2026-01-01"`. Puzzle numbers (`#N`) are 1-indexed from `2026-01-01`. `validateDailyDateKey` enforces `dateKey` strictly within `["2026-01-01", todayDateKey]` (rejecting `"malformed"`, `"pre_launch"`, and `"future"` dates).
- **Deterministic Seeding:**
  - **Hash (FNV-1a 32-bit unsigned):** `namesis-daily:${dateKey}` for `IL` (preserving legacy Israel puzzle continuity) and `namesis-daily:${country}:${dateKey}` for `US`, `GB`, `FR`, `CA`, and `IE`.
  - **PRNG:** `createMulberry32(hashDailySeed(dateKey, country))`.
  - **Sequence:** Round 1 is always `none` (classic warm-up), followed by 4 non-repeating Classic constraints via `selectNextConstraint`.
- **Scoring & Streaks:** Final Round multiplier is always **`1`** (`resolveRoundMultiplier` returns `1` when `dailyChallenge: true`). Persisted per country under `namesis_daily_challenge_v1:<country>`, tracking `currentStreak`, `bestStreak`, `lastCompletedDateKey`, and pruned 365-day `history` (plus 24-hour in-progress archive checkpoints under `namesis_daily_checkpoint_v1:<country>`).
- **Spoiler-Free Emoji Rarity Grid (`src/engine/dailyRarity.ts`):**
  - `legendary` → `🟪` | `very_rare` → `🟨` | `rare` → `🟩` | `familiar` → `🟦` | `mainstream` → `⬜` | invalid/duplicate/missed (`miss`) → `⬛`.
  - Paired with emoji-free localized screen-reader summaries (`formatDailyRarityGridLabel`) in Hebrew and English.

### 6.2 Team Mode

Implemented in `src/engine/teams.ts`, `src/data/teamNames.ts`, and `src/engine/scoring.ts`:

- **Squad Configuration:** `teamMode: true` with `teamCount: 2 | 3 | 4` (default `2`). Squads use IDs `team_1 .. team_N` and curated colors `crimson`, `cobalt`, `emerald`, `amber`.
- **Localized Default Squad Names (`DEFAULT_TEAM_NAMES`):**
  - **English (`en`):** `Team Crimson`, `Team Cobalt`, `Team Emerald`, `Team Amber`.
  - **Hebrew (`he`):** `קבוצת ארגמן`, `קבוצת כחול`, `קבוצת אזמרגד`, `קבוצת ענבר`.
  - Switching UI locale automatically re-localizes untouched default squad names (`relocalizeDefaultTeams`) while preserving host-customized names.
- **Squad Management:**
  - Inline host rename trims whitespace and caps length at **24 characters** (`MAX_TEAM_NAME_LENGTH = 24`).
  - Joining players auto-assign to the smallest squad (`pickSmallestTeamId`); hosts can cycle assignments or click **Auto-Balance** (`autoBalanceTeams`, ensuring squad sizes differ by at most 1).
- **Start Readiness (`canStartTeamGame`):** Requires at least **2 active players** (`connected || isBot`) distributed across at least **2 non-empty squads**.
- **Fair Per-Round Average Scoring (`computeTeamRoundStandings`, `rankTeamLeaderboard`, `computeTeamPodium`):**
  - Each round, a squad's round score is the **mean points of its active teammates in that round**, rounded to 1 decimal place (`Math.round(value * 10) / 10`), preventing larger squads from winning by raw headcount.
  - Cumulative team `averageScore` sums each completed round's rounded `averagePoints` (or falls back to averaging active members' cumulative scores when `roundResults` is absent).
- **Team Standings & Podium Tie-Breakers:**
  1. `averagePoints` / `averageScore` descending
  2. Lowest squad `bestRarityCount` ascending (rarest valid name across squad members)
  3. `firstPlaceCount` descending (total Rank-1 finishes by squad members)
  4. Squads tied across all three criteria share the same competition rank.

### 6.3 Custom Rule Presets

Implemented in `src/network/rulePresets.ts`:

- **Local Storage:** Persisted per country under `namesis_custom_rule_presets_v1:<country>`, capped at **12 saved presets per country** (`MAX_SAVED_RULE_PRESETS_PER_COUNTRY = 12`).
- **Preset Naming & Collision Policies:** Preset names are sanitized against HTML/script/control characters and capped at **24 characters** (`MAX_RULE_PRESET_NAME_LENGTH = 24`). Saving supports `"error"` (default), `"auto_suffix"` (appending ` (2)`, ` (3)`, etc. within 24 UTF-16 code units), or `"overwrite"`.
- **Stateless Shareable `?preset=` URLs:**
  - Format: `https://<origin>/?preset=<hexBitmask>&c=<country>[&n=<name>][&lang=he|en]`
  - Encodes the selected rule subset as a compact hexadecimal bitmask (`^[0-9a-f]{1,5}$`, up to 17 bits against the country's canonical `activeConstraintIds`).
  - Strictly capped at **240 characters** (`MAX_RULE_PRESET_URL_LENGTH = 240`); if adding `&n=<name>` exceeds 240 chars, `&n` is dropped first so the shareable link remains valid.
  - Appends `&lang=` only when the active UI locale differs from the country's default locale.

### 6.4 Spectators & Shadow Guesses

Implemented in `src/types.ts`, `src/engine/shadowGuess.ts`, `src/ui/shadowGuessStore.ts`, `src/ui/screens/input/shadowGuessCard.ts`, and `src/ui/screens/results/shadowEvaluationCard.ts`:

- **Room Capacity & Controls:** Rooms support up to **24 active players** (`MAX_PLAYERS_PER_ROOM = 24`) and **16 read-only spectators** (`MAX_SPECTATORS_PER_ROOM = 16`), controlled by `settings.allowSpectators` (default `true`).
- **Seat Claiming:** Spectators in `lobby` phase can claim an open player seat (`CLAIM_SEAT` flow) if the room is below 24 players. Spectators are never scored or counted toward round auto-advance gates.
- **Shadow Guesses (Client-Local Play-Along):**
  - During `input`, spectators and mid-round joiners can lock a private **Shadow Guess** stored strictly client-side (`shadowGuessStore`, zero network traffic sent to host or peers).
  - On `results`, `evaluateShadowGuess` evaluates the saved guess locally against official `room.roundResults[round]` using the exact same normalization, constraint, duplicate-key, rarity tier, Final Round `multiplier` (`1 | 2`), and competition ranking rules as `scoreRound` (with a `1,200 ms` remote fallback timeout cap for `IL` when online, skipped offline).
  - Never mutates `room.roundResults`, player scores, streaks, or leaderboard standings.

### 6.5 Stats Backup & Cross-Device Transfer

Implemented in `src/network/statsBackup.ts`:

- **Backup Scope (`StatsBackupEnvelopeV1`):**
  - Envelope header: `format: "namesis-backup"`, `version: 1`, `exportedAt: number`.
  - Includes persistent player data across **all 6 shipped countries** (`GAME_COUNTRIES`): `profile` (nickname + curated avatar), per-country `daily` history/streaks, per-country `solo` career stats, and per-country custom rule `presets`.
  - Explicitly excludes ephemeral room sessions (`namesis_player_session_v1`, `namesis_host_session_v1`) and UI dismissal cooldowns.
- **Export / Import Formats:**
  1. **Compact Versioned Transfer Code (`NMS1-...`):** Encodes UTF-8 JSON with a 1-byte codec framing header (`0x01` `deflate-raw` via `CompressionStream` when smaller, else `0x00` raw UTF-8) + URL-safe Base64 (`base64url`).
  2. **Formatted `.json` File Export / Import.**
- **Safety Cap:** Hard **`512 KB`** (`MAX_BACKUP_PAYLOAD_BYTES = 512 * 1024` bytes) cap enforced on both raw JSON and bounded streaming decompression (`decompressDeflateRawBounded`) to prevent memory exhaustion or quota DoS.
- **Deterministic Restore Modes (`BackupRestoreMode`):**
  - **`merge`:** Unions Daily history by `dateKey` (keeping higher score / richer details / better rank), recalculates streaks while preserving highest historical `bestStreak`, takes monotonic maxima on Solo career stats while preserving invariants (`wins <= gamesPlayed`, `currentStreak <= bestStreak <= wins`), and deduplicates presets by `id` and case-insensitive `name` (keeping newer `updatedAt`, capped at 12 per country).
  - **`replace`:** Replaces local persistent profile, stats, and presets with the validated backup envelope.

---

## 7. Multiplayer Transport, Offline-First PWA, Security & UX/Audio

### 7.1 3-Tier Multiplayer Transport & SSE/Redis Host Failover

Implemented across `src/network/hostTransport.ts`, `server/roomStream.ts`, `server/store.ts`, and `server/room/`:

| Tier | Transport | Scope & Role | Key Mechanics |
|---|---|---|---|
| **Tier 1** | **`BroadcastChannel` v2** (`hostLocalChannel`) | Same-origin multi-tab local play | Always opened on start; zero network latency for multi-tab testing or local screens. |
| **Tier 2 (Primary)** | **HTTPS / SSE / Redis Relay** (`hostRelayChannel`, `/api/room/stream`) | Primary cross-device multiplayer | Real-time Server-Sent Events (`text/event-stream`, `20s` keepalive `DEFAULT_SSE_KEEPALIVE_INTERVAL_MS`, `MAX_SENDERS_PER_ROOM = 40`, per-IP & global stream capacity limits) backed by Redis (`ioredis` with atomic CAS/Lua scripts `CAS_SET_LUA`/`DELETE_LUA`/`INCR_BY_LUA`/`LIST_SET_LUA`, `2h` active room TTL, `15m` idle room TTL, `namesis:` key prefix) or in-memory fallback store. |
| **Tier 3 (Fallback)** | **`PeerJS` WebRTC P2P** (`hostPeerChannel`) | Cross-device fallback | Automatically activated if HTTPS relay is unavailable (or via `eagerPeerFallback`). Automatically rotates room code on `unavailable-id` or `relay_conflict` up to `MAX_UNAVAILABLE_ID_RETRIES`. |

- **Automatic Host Failover & Handoff (Tier 2 Relay):**
  - Triggered immediately on graceful host leave (`leaveRoom({ handoff: true })`), explicit host transfer (`transferHost(targetPlayerId)`), or automatically after **`15,000 ms`** (`HOST_FAILOVER_GRACE_MS = 15_000`) of host inactivity.
  - Coordinated via monotonic `hostEpoch` and SSE frames: the promoted client receives `host_promotion` to assume host authority, other clients receive `host_migrating`, and any stale previous host receives `host_superseded` and closes cleanly.
- **Anti-Hijacking & Wire Validation:** Host binds each player to a single active channel/sender (unbinding stale channels on authenticated reconnect with `reconnectToken`) and validates every incoming `ClientToHostMessage` against strict schemas and rate limits.

### 7.2 Offline-First PWA Service Worker

Configured in `vite.config.ts` and `src/data/countryDatasetManifest.ts`:

- **Service Worker Strategy:** `VitePWA` with `strategies: "generateSW"`, `registerType: "prompt"`, `skipWaiting: false`, `clientsClaim: true`, `cleanupOutdatedCaches: true`, and `navigateFallback: "/index.html"` (denylisting `/api`, `/sitemap.xml`, `/robots.txt`, `/offline-pack.json`).
- **Precache vs. Runtime Caching:**
  - **Precache (`globPatterns`):** Home app shell (`index.html`, `manifest.webmanifest`, `manifest.en.webmanifest`, `favicon.svg`, entry JS/CSS, core `types`, `storage`, `i18n`, `en`, `dom`, `dailyRarity`, `engineLoaders`). Heavy datasets, insight shards, `peerjs`, `qrcode`, and `web-vitals` are excluded via `globIgnores`.
  - **Offline Pack Manifest (`offline-pack.json` + `sw-offline-pack.js`):** Emitted at build time with gameplay chunks and the `default` (`IL`) binary dataset (`names-db-il.bin`). `offline-pack.json` uses `NetworkFirst` (`namesis-offline-manifest-v1`, 30d). On activation, `sw-offline-pack.js` purges legacy duplicate offline-pack caches, superseded per-country v1/v2 dataset and v1 insights caches, and Google Fonts buckets.
  - **Shared Dataset Runtime Cache:** `CacheFirst` (`namesis-names-db-v3`, `maxEntries` derived from `COUNTRY_DATASET_LIST` [12 for 6 binary countries], `maxAgeSeconds: 2,592,000` [30 days]).
  - **Shared Sharded Insights Cache:** `CacheFirst` (`namesis-name-insights-v2`, `maxEntries` derived from total `shardCount` across `COUNTRY_DATASET_LIST` [464 across 6 countries], 30 days).
  - **Lazy Assets & Icons:** `CacheFirst` for `/assets/*.{js,css,woff2}` (`namesis-lazy-assets-v1`, `maxEntries` derived from `COUNTRY_DATASET_LIST` [176 for 6 countries], 30d); `StaleWhileRevalidate` for PWA icons.

### 7.3 Security, XSS & Storage Hygiene

- **Zero Raw `innerHTML` Interpolation:** All user-controlled and external strings (`nickname`, `submittedName`, `canonicalName`, `roomCode`, `toast`, `publicBaseUrl`, uploaded filenames, `data.gov.il` values, preset names) are strictly escaped or inserted via `textContent` / safe DOM builders.
- **URL & Prototype-Pollution Guards:** Base URLs and share links validate against `^https?://` via `new URL()`. All dynamic object lookups use `Object.hasOwn` (`getOwnRecordValue`) and reject `__proto__`, `constructor`, and `prototype` (`isUnsafePropertyKey`).
- **Bounded Local Persistence (`src/network/storageKeys.ts`):**
  - Player/host session recovery: 2-hour TTL (`DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000`).
  - Solo and Daily archive checkpoints: 24-hour TTL (`SOLO_DAILY_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000`).
  - PWA install prompt dismissal cooldown: 14 days (`PWA_INSTALL_DISMISS_COOLDOWN_MS`).
  - Stale local room entries pruned automatically; all storage writes guard against `QuotaExceededError` and private-browsing `SecurityError`.

### 7.4 Bilingual UX, Accessibility, Share Templates & Audio Cues

- **RTL/LTR Fidelity:** `<html lang="he" dir="rtl">` for Hebrew and `<html lang="en" dir="ltr">` for English; explicit `dir="ltr"` on the `Namesis` wordmark, room codes, URLs, and signed point deltas; CSS logical properties (`ms-`, `me-`, `ps-`, `pe-`, `text-start`) throughout.
- **Keyboard Shortcuts & Focus Stability:**
  - `Enter` submits active Join/Guess forms; `Escape` closes active modals; `Alt+M` toggles audio mute outside text inputs; optional single-key host shortcuts (`F`, `?`, `P`, `+`/`=`, `Space`) toggled via `namesis_single_key_shortcuts_v1`.
  - Timer ticks and `SYNC_ROOM` broadcasts patch only status/timer DOM nodes so `<input id="inp-guess">` and `<input id="inp-shadow-guess">` never lose focus or dismiss mobile keyboards.
- **Accessibility & Responsive Targets:** Interactive controls `>= 44×44px`, WCAG AA contrast on dark slate/indigo surfaces, localized `aria-label`s, `aria-live="polite"` toasts, `aria-live="assertive"` errors/urgent timers, `prefers-reduced-motion` compliance, zero horizontal overflow across `360px–1920px`.
- **Shareable Post-Game & Daily Summaries:** Localized WhatsApp/social-ready templates for Party Podiums (including Team Mode squad winners and rarest gem) and spoiler-free Daily Challenge emoji grids (`🟪🟨🟩🟦⬜⬛`).
- **9 Synthesized Web Audio API Cues (`AudioCue` in `src/types.ts` — zero external audio files):**
  - `AudioContext` lazy-created and resumed on first user gesture; mute persisted under `namesis_muted`.

| Cue ID | Trigger | Synthesis Recipe |
|---|---|---|
| `join` | Player joins Lobby / Bot added | 2-note sine chime: `523Hz (C5, 80ms)` → `659Hz (E5, 110ms)` |
| `countdown_tick` | Pre-round `3`, `2`, `1` | Short triangle pip: `440Hz (A4, 90ms)` |
| `round_start` | Active Input starts | Rising triad: `523Hz → 659Hz → 784Hz` (triangle, 70ms each) |
| `timer_urgent` | `5..1` seconds left in Input | Crisp square tick: `660Hz` at low gain (`0.04`, 50ms) |
| `submit` | Player submits guess | Pop: `740Hz → 988Hz` sine (60ms + 90ms) |
| `reveal_step` | Each result card reveals | Soft rising sine plink (`440Hz + idx * 45Hz`, 80ms) |
| `rare_hit` | Rank #1 reveal or ultra-rare (`< ultraRareThreshold`) hit | Sparkling arpeggio: `523 → 659 → 784 → 1046Hz` triangle (85ms each) |
| `duplicate_buzzer` | Duplicate collision callout | Descending sawtooth/triangle: `311Hz → 233Hz` (120ms + 180ms) |
| `podium_fanfare` | Podium screen loads | Triumphant major chord arpeggio: `523 → 659 → 784 → 1046Hz` + sustained chord (350ms) |

---

## 8. Publish Readiness Checklist (Release Gate)

Every item below reflects verified v2.0 production requirements enforced by automated unit, architecture, server smoke, and E2E gates:

### 8.1 Multi-Country Gameplay, Modes & Calibration
- [x] **6 Shipped Country Datasets:** `IL` (19,734), `US` (105,940), `GB` (39,751), `FR` (43,459), `CA` (18,995), and `IE` (6,051) shipped as binary `.bin` packs with sharded demographic insights, verified by dataset and calibration unit tests.
- [x] **Verified Constraints & Normalization:** `IL` (18: `none` + 10 Classic + 7 Spicy, 333 CBS-verified unisex names), `US`/`GB`/`FR`/`CA` (18: `none` + 10 Classic + 7 Spicy), and `IE` (17: `none` + 9 Classic + 7 Spicy, `unisex` excluded) plus multi-country Hebrew/ASCII/NFC diacritic & ligature normalization covered by unit tests.
- [x] **Scoring, Calibration & Final Round 2×:** Standard competition ranking (`1, 1, 3, 4`), per-country `rarityTierThresholds`, country-calibrated `+20` ultra-rare bonus (`< ultraRareThreshold`), Final Round **2×** multiplier (`resolveRoundMultiplier`, `1×` in Daily), and podium tie-breakers verified by unit tests.
- [x] **Daily Challenge:** Deterministic FNV-1a + Mulberry32 5-round puzzles across all 6 country IANA timezones, `2026-01-01` archive validation, streaks, and spoiler-free emoji rarity grids (`🟪🟨🟩🟦⬜⬛`).
- [x] **Team Mode:** 2–4 squads with localized default names, auto-balancing, start readiness (`>= 2` active players across `>= 2` non-empty squads), per-round active-teammate average scoring, and team podium tie-breakers.
- [x] **Solo vs. Smart Bots, Host-Also-Plays & Custom Rule Presets:** 1-click Solo (including untimed `0s` option), bilingual bot personas, per-country bot buckets, up to 12 saved presets per country, and stateless hex-bitmask `?preset=` deep links (`<= 240` chars).
- [x] **Spectators, Shadow Guesses & Stats Backup:** Room caps (24 players / 16 spectators), Lobby seat claiming, client-local Shadow Guess evaluation, and `NMS1-` / JSON backup/restore (`512 KB` cap, Merge/Replace modes across all 6 countries).

### 8.2 Multiplayer Transport, Resilience & Security
- [x] **3-Tier Transport & Host Failover:** Local `BroadcastChannel` v2, primary HTTPS/SSE/Redis relay (`/api/room/stream`, atomic Lua CAS store, `15s` automatic host failover & graceful handoff), and `PeerJS` WebRTC fallback verified by server and transport tests.
- [x] **Offline-First PWA & Timeout Resilience:** `VitePWA` Service Worker with Workbox precache, `offline-pack.json` (`default` for `IL`, `on-demand` + idle prefetch for `US`/`GB`/`FR`/`CA`/`IE`), `CacheFirst` dataset/insight caches, and strict `2.5s` `data.gov.il` abort timeout.
- [x] **Zero XSS, Wire Validation & Concurrency Safety:** Strict HTML escaping, `https?://` URL validation, prototype-pollution guards, `SanitizedRoomState` guess stripping during `input`/`finalizing`, `isFinalizingRound` mutex, and leak-free timer/socket cleanup.

### 8.3 Bilingual UX, Accessibility & Audio
- [x] **Bilingual RTL/LTR Localization:** Hebrew (`he` RTL) and English (`en` LTR) with `?lang=` precedence, `namesis_ui_lang_v1` persistence, country-default fallback, browser detection, lazy English/deferred catalogs, and dynamic manifest switching.
- [x] **Mobile Ergonomics & Accessibility:** Zero input focus loss on timer/sync ticks, responsive `360px–1920px` layouts, `>= 44×44px` touch targets, WCAG AA contrast, localized `aria-label`/`aria-live` regions, `Escape` modal dismissal, `prefers-reduced-motion`, and Web Audio autoplay compliance.

### 8.4 CI, Build Quality & Deployment Verification
- [x] **Static & Architectural Gates:** `npm run typecheck`, `npm run check:exports`, `npm run check:arch`, and `npm run check` (Biome) pass with exit code `0`.
- [x] **Automated Test & Runtime Gates:** Full Vitest suite (`npm test`), production build (`npm run build`), server health/readiness smoke check (`npm run smoke:server`), and Playwright E2E suite (`npm run test:e2e`) pass cleanly with zero console errors or broken assets.
- [x] **SEO, Social Previews & Deployment Hygiene:** Canonical origin transforms, `hreflang` alternates (`he-IL`, `en`, `x-default`), country-specific social preview metadata, `robots.txt`, `sitemap.xml`, `manifest.webmanifest` + `manifest.en.webmanifest`, and Cloud Run / Netlify / Vercel deployment configs verified.
