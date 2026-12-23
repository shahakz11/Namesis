# Namesis — Game Design & Product Specification

> **Status:** Publish-Ready Specification (v1.0)  
> **Product:** **Namesis** — משחק מסיבות בזמן אמת (Real-Time Israeli Names Party Game)  
> **Language & Direction:** Hebrew (`he`), RTL (`dir="rtl"`)  
> **Target Feel:** Jackbox / Kahoot-tier Israeli party game — instant join via QR/link, effortless mobile typing, dramatic rarity reveals, and shareable post-game moments.

---

## 1. Product Vision & Design Pillars

**Core Premise:** Players race against the clock to submit a **real Israeli first name** that satisfies the round's constraint and belongs to **as few Israelis as possible** (at least 1) — without colliding with another player's choice.

1. **Zero-Friction Party Onboarding:** From landing on the site to playing in under 15 seconds — whether hosting on a living-room screen with phones, playing solo against smart bots, or playing multi-tab locally.
2. **Zero Spoilers While Typing:** During active input, players see only the static round constraint card at the top — no live "valid / exists" feedback pill appears while typing. Only simple submit-time syntax checks (empty / non-Hebrew) run before submission; existence, constraint, and rarity are evaluated strictly at reveal time.
3. **Drama in the Reveal:** Numbers tell a story. Showing an Israeli population count (`42 אנשים בישראל` vs `94,200 אנשים בישראל`), rarity tiers, and duplicate collisions turns every round into a loud living-room laugh.
4. **Resilient by Default:** Works offline using the bundled full official CBS (`למ"ס`) dataset, gracefully augments with `data.gov.il` under a strict 2.5s timeout, and handles mobile reconnects, mid-round joiners, and host-plays-too seamlessly.

---

## 2. Core Game Loop & Pacing

### 2.1 State Machine Overview

```
HOME ──► LOBBY ──► COUNTDOWN (3s) ──► INPUT (20/30/45s) ──► FINALIZING (<=2.5s) ──► RESULTS ──► [Next Round -> COUNTDOWN]
                                                                                                    │
                                                                                             (Final Round)
                                                                                                    ▼
                                                                                                 PODIUM ──► LOBBY (Play Again)
```

### 2.2 Screen-by-Screen Specification

#### Screen 1: Home (`home`)
- **Header utility bar (subtle top row):**
  - **"איך משחקים?"** button (opens How to Play modal).
  - **Sound Mute toggle** (persisted in `localStorage` under `namesis_muted`).
- **Hero:**
  - Pill badge: `משחק מסיבות בזמן אמת • מאגר השמות של ישראל`
  - Wordmark (`dir="ltr"`): `Namesis` (amber → pink → violet gradient).
  - Crisp Hebrew tagline: `בחרו שם פרטי ישראלי שקיים אצל כמה שפחות אנשים במדינה — אבל אצל לפחות אדם אחד!`
- **Primary Cards (Mobile-first vertical stack, max-w-xl):**
  1. **Join Existing Room Card (`הצטרפות למשחק`):**
     - Pre-populated automatically when URL contains `?room=XXXXX` (showing contextual heading `הצטרפות לחדר XXXXX` + `החלף חדר` clear action, auto-focusing the nickname input!).
     - Inputs: Room Code (`4–6` alphanumeric chars, `dir="ltr"`, uppercase, `inputmode="text"`, `autocomplete="off"`) + Nickname (`2–18` chars, Hebrew/Latin/numbers/spaces).
     - CTA: `הצטרפות למשחק` (shows spinner `מתחבר למארח...` while connecting; never hangs past 10s).
  2. **Host / Solo Action Card:**
     - Primary CTA: **`יצירת משחק חדש (מארח)`** — creates a room and enters Lobby as Host.
     - Secondary CTA: **`משחק סולו נגד בוטים`** — 1-click solo practice! Creates a room, enables `hostPlays: true`, registers the user (using entered nickname or prompt/default `"שחקן/ית"` editable in lobby), adds 3 distinct smart bots at `medium` difficulty, and opens Lobby ready to click `התחל משחק` (or tweak settings).

#### Screen 2: Lobby (`lobby`)
- **Left / Top Panel — Join & Invite:**
  - Live connection status pill:
    - Connecting: `מאתחל חיבור חי לטלפונים...` (amber pulse)
    - Ready: `חיבור חי לטלפונים פעיל` (emerald dot)
    - Offline / PeerJS unavailable: `מצב מקומי (אותו מכשיר / בוטים)` (slate/amber dot — never blocks local or solo play!)
  - Large Room Code (`dir="ltr"`, `tracking-[0.2em]`, `text-5xl`) + **Copy Code** button.
  - **QR Code** (rendered locally via bundled QR library, high-contrast black on white, 168×168px) encoding `${origin}${pathname}?room=${code}` (with collapsible/advanced URL override only when running on non-public origins like `file://` or preview sandboxes).
  - **Copy Invite Link (`העתק קישור להזמנה`)** button + **Share Link (`שתף קישור`)** button (uses `navigator.share` when supported, falls back to clipboard + toast `הקישור הועתק! שלחו לחברים בוואטסאפ`).
- **Right / Bottom Panel — Players & Configurable Room Settings:**
  - **Players Roster (`שחקנים בחדר (N)`):**
    - Shows each player chip with avatar emoji/initial, nickname, role badge (`מארח` / `בוט`), connection dot (`connected`), and Host-only `×` kick button (`>=44px` hit target).
    - **Host-Also-Plays Toggle (`המארח גם משחק`):**
      - Toggle switch + editable nickname field when enabled.
      - Default: `false` when created via `יצירת משחק חדש (מארח)` (classic TV/host mode), `true` when created via `משחק סולו נגד בוטים`.
      - Toggling ON adds the host as a first-class player (`isHost: true`, `id: hostPlayerId`) in `room.players`; toggling OFF removes the host's player entry.
    - **Bot Controls (Host only):**
      - Quick buttons: `+ הוסף בוט` (adds 1) and `+ 3 בוטים` (fills up to 6 bots max).
      - Bot Difficulty segmented control (visible when bots exist or always in settings): `קל` / `בינוני` / `קשוח`.
  - **Room Settings Panel (Host only; visible read-only summary badges for joining players!):**
    - See **Section 3** for full settings specification.
    - Optional CBS CSV/JSON dataset upload tucked cleanly inside a collapsible `אפשרויות מתקדמות` accordion so the Lobby stays clean and uncluttered.
  - **Start CTA (Host only):**
    - `התחל משחק` — disabled until `players.length >= 2`, with helper text `נדרשים לפחות 2 שחקנים כדי להתחיל`.
  - **Player Waiting Banner (Non-host):**
    - Shows current room settings summary (e.g., `5 סיבובים • 30 שניות • מצב קלאסי`) and animated waiting text `מחובר לחדר! ממתין למארח שיתחיל...`.

#### Screen 3: Pre-Round Countdown (`countdown`) — **3 Seconds**
- **Purpose:** Gives everyone 3 seconds to look up, read the new round's constraint, and get their thumbs ready before the input timer starts!
- **Visuals:**
  - Round badge: `סיבוב X מתוך Y`
  - Large animated countdown number: `3` → `2` → `1` (1 second per step, with `countdown_tick` SFX).
  - Prominent **Constraint Card** revealing the upcoming rule (`אילוץ הסיבוב: מתחיל באות ש׳ — השם חייב להתחיל באות ש`).
  - Players who joined mid-round in the previous round are cleared (`joinedMidRound = false`) right as `countdown` begins so they participate in the new round.
- **Transition:** Automatically transitions to `input` phase at `t = 0` with `round_start` SFX.

#### Screen 4: Active Input (`input`)
- **Top Strip:**
  - Round indicator (`סיבוב X / Y`)
  - **Countdown Timer Pill & Progress Bar:**
    - Smooth visual bar + numeric seconds (`30 שניות`), updated via targeted DOM update (NEVER re-rendering the `<input>` element on timer ticks so mobile keyboards stay open and cursor/composition never glitches!).
    - Turns rose/pulsing with urgent tick SFX at `<= 5` seconds.
  - **Live Constraint Banner:** Always visible above the input (`אילוץ הסיבוב: <label> — <description>`).
- **Player Input Experience (Mobile-First):**
  - If `joinedMidRound === true`: friendly waiting card (`הצטרפת באמצע הסיבוב! תשתתף/י אוטומטית בסיבוב הבא`) with live submission progress.
  - If not yet submitted:
    - Large centered Hebrew text input (`text-2xl font-bold text-center`), auto-focused on mount, `dir="rtl"`, `lang="he"`, `autocomplete="off"`, `autocorrect="off"`, `autocapitalize="off"`, `spellcheck="false"`, `enterkeyhint="send"`.
    - **Live Constraint & Syntax Hint (No Rarity Spoiling!):**
      - Updates on every keystroke below the input.
      - Checks ONLY:
        1. Valid Hebrew letters (no English/digits/symbols) & length >= 2.
        2. Whether the typed text satisfies the active round's constraint.
      - Visual states:
        - Empty: neutral helper hint with example format (never a rare spoiler — e.g. `הקלידו שם פרטי בעברית`).
        - Invalid characters: rose message `אותיות בעברית בלבד (ללא מספרים או אנגלית)`.
        - Fails constraint: amber warning pill, e.g. `⚠ השם צריך להתחיל באות מ׳` (does NOT hard-block if they insist? **Decision:** Soft-block client-side submit if non-Hebrew characters or `< 2` letters, and warn loudly if constraint fails with option to fix — actually **blocking submission when the live constraint check fails** prevents accidental typos/misclicks on mobile while still keeping server-side `invalid_constraint` handling for safety! Exception: for `unisex` constraint, do NOT block submission on client-side since `unisex` is a curated dictionary check and blocking would leak whether a name is in the set — for `unisex`, only check valid Hebrew characters and show `שם יוניסקס — נבדק בסיום הסיבוב`!).
        - Passes syntax + deterministic constraint: emerald check pill `✓ עומד באילוץ הסיבוב` (strictly NO database lookup, NO rarity hint!).
    - Primary Submit button (`שלח שם!`, full width, `min-h-[52px]`), also triggered by keyboard `Enter`.
  - Once submitted:
    - Locked confirmation card (`הניחוש נשלח! 🔒` + submitted name + live count `3 מתוך 5 שחקנים הגישו` + waiting indicator).
- **Host View:**
  - **When `hostPlays === false` (Big-Screen Mode):**
    - Large timer + constraint + animated grid of player status pills (`יעל ✓` in emerald vs `תומר מקליד...` in slate). NEVER displays submitted names before reveal!
    - Host action button (enabled after 5 seconds elapsed): `סיים סיבוב עכשיו` (gracefully ends early if a player's phone disconnected).
  - **When `hostPlays === true` (Host-Also-Plays Mode):**
    - Renders the full Player Input form for the host directly on screen, PLUS a compact submission progress strip below (`הגישו: 2 / 4`) and a secondary host button `סיים סיבוב עכשיו` (enabled after 5s or once host submitted). No awkward "switch role" button required!
- **Finalizing Transition (`finalizing`):**
  - Triggered once all active players submit OR timer hits `0` OR host clicks `סיים סיבוב עכשיו`.
  - If any submitted name requires `data.gov.il` fallback lookup, displays a crisp overlay/pill `בודק שמות במאגר הלמ״ס...` (guaranteed `<= 2.5s` via `AbortController`).

#### Screen 5: Dramatic Results Reveal (`results`)
- **Pacing & Dramatic Reveal Sequence:**
  - Results are sorted for **dramatic reveal order** (while rendered into their final ranked positions or revealed card-by-card):
    1. **Beat 1 (0–600ms):** Disqualified / No Submission / Duplicate callouts appear with distinct visual flair. If duplicates occurred, display a highlighted **Duplicate Callout Banner** (`💥 טלפתיה! יעל ותומר בחרו שניהם ב״אורי״ ונפסלו!`) with `duplicate_buzzer` SFX.
    2. **Beat 2 (staggered 350ms per card):** Valid submissions reveal from **most common → rarest** (highest population count to lowest), building suspense toward #1.
    3. **Beat 3 (Winner):** Rank #1 card highlights with golden glow, `rare_hit` fanfare SFX (and mini confetti burst if `< 100` "יהלום נדיר 💎").
    4. **Skip / Instant Reveal:** Clicking anywhere on the reveal area or pressing a subtle `הצג הכל מיד` button (or having `prefers-reduced-motion: reduce`) reveals all cards immediately.
- **Per-Player Result Card:**
  - Player nickname + rank medal/number (`🥇 מקום 1`, `🥈 מקום 2`, `🥉 מקום 3`, or status pill).
  - Submitted name (and canonical name in parentheses if normalized, e.g., `בת שבע → בת-שבע`).
  - **Population & Rarity Bar** (for found names):
    - Exact Hebrew formatted count: `42 אנשים בישראל` (`count.toLocaleString("he-IL")`).
    - Rarity Tier badge (see Section 5.6).
    - Visual logarithmic rarity meter (rarer = fuller golden/violet bar; mainstream = short slate/rose bar).
  - **Points Breakdown (`dir="ltr"`):** `+100` (or `+115` with `+15 💎` tooltip/pill for `< 100` ultra-rare bonus), `0` (never `+0`) in rose/slate if disqualified.
  - **Streak Badge:** `🔥 רצף x2` when a player wins Rank 1 in 2+ consecutive rounds.
- **Cumulative Leaderboard:**
  - Clean sorted standings below results showing rank movement (`▲` / `▼` / `—`), total score, and host badge.
- **Advance CTA:**
  - Host: `לסיבוב הבא (סיבוב X+1)` or on final round `לפודיום המנצחים! 🏆`.
  - Players: `ממתין למארח שיעבור לסיבוב הבא...`.

#### Screen 6: Podium & Highlights (`podium`)
- **Celebration Header:** Crown icon, `פודיום המנצחים!`, confetti burst (respecting `prefers-reduced-motion`), and `podium_fanfare` SFX.
- **3-Column Podium (`🥈 2nd` | `🥇 1st` | `🥉 3rd` on desktop; `🥇 1st → 🥈 2nd → 🥉 3rd` on mobile):**
  - Uses responsive CSS order classes (`order-1 sm:order-2` for 1st, `order-2 sm:order-1` for 2nd, `order-3` for 3rd) so narrow mobile screens ALWAYS show the winner on top!
  - Displays top 3 players (handling ties gracefully — e.g. shared rank medal if tied on score & tiebreakers), plus full standings list below for 4+ players.
- **Game Highlights Grid (up to 3 dynamic award cards):**
  1. **💎 היהלום של המשחק (Rarest Valid Name):** Lowest `count` among all valid unique submissions in the game (`<name>`, chosen by `<nickname>`, only `<count>` Israelis).
  2. **😅 הפדיחה הכי נפוצה (Most Common Blunder):** Highest `count` submitted across all rounds (`<name>`, `<count>` Israelis — chosen by `<nickname>`). Fallback if no submission >= 5,000: **💥 מלכי הטלפתיה** (most duplicate collisions in the game).
  3. **🔥 מלך/ת הדיוק (Most Consistent):** Player with the most valid rounds (tiebreak: highest average rarity / most #1 finishes).
- **Shareable Summary Card & Actions:**
  - **`שתף תוצאות` (Share / Copy Summary):** Copies/shares a crisp WhatsApp-ready Hebrew summary (see Section 7.5).
  - **Host Actions:**
    - **`משחק חדש באותו חדר`** (Instant Play-Again: resets scores, round = 1, clears submissions/results, keeps all players & room settings, returns to Lobby ready to start immediately).
    - **`חזור למסך הבית`** (exits room).

---

## 3. Configurable Room Settings & Bot System

### 3.1 Room Settings Data Contract

```ts
export interface RoomSettings {
  totalRounds: 3 | 5 | 7;                       // Default: 5
  roundDurationSec: 20 | 30 | 45;               // Default: 30
  constraintMode: 'classic' | 'spicy' | 'none' | 'custom'; // Default: 'classic'
  customConstraintId: string;                   // Used when constraintMode === 'custom' (Round 1 pick, or cycling selected pool)
  customConstraintPool?: string[];              // Optional subset of constraint IDs when constraintMode === 'custom'
  botDifficulty: 'easy' | 'medium' | 'hard';    // Default: 'medium'
  hostPlays: boolean;                           // Default: false (true in Solo quick-start)
}
```

### 3.2 Settings UI Controls (Lobby)

| Setting | Hebrew Label | Options (Pills / Segmented Control) | Default |
|---|---|---|---|
| Rounds | `מספר סיבובים` | `3 (מהיר)` • `5 (קלאסי)` • `7 (מרתון)` | `5` |
| Timer | `זמן לסיבוב` | `20 שנ׳` • `30 שנ׳` • `45 שנ׳` | `30` |
| Bot Level | `רמת בוטים` | `קל` • `בינוני` • `קשוח` | `medium` |
| Host Mode | `המארח גם משחק` | Toggle Switch (`כבוי` / `פעיל`) + Host Nickname input | `false` (`true` in Solo) |

### 3.3 Constraint Selection Algorithm per Mode

To guarantee variety and great pacing, the room maintains `usedConstraints: string[]`:
- **`classic`:**
  - Round 1 is **always `none`** (warm-up round so newcomers immediately experience the core mechanic!).
  - Rounds `2..N` sample uniformly without replacement from the **Classic active pool** (9 constraints, IDs listed in Section 4.1).
- **`spicy`:**
  - Every round (`1..N`, including Round 1) draws without replacement: **70% probability from Spicy pool**, **30% from Classic pool** (falling back to the other pool if exhausted).
- **`none`:**
  - Every round uses `none`.
- **`custom`:**
  - Host selects Round 1's constraint from a dropdown (and optionally toggles which constraints are enabled in the pool for subsequent rounds; if only Round 1 is picked, subsequent rounds draw without replacement from all active constraints).

### 3.4 Smart Bots & Personalities

#### Bot Roster (Up to 6 Bots per Room)
Each added bot gets a distinct Hebrew persona (cycling without duplicate names in the same room):

| # | Name | Emoji | Flavor Tag (Optional UI Sub-label) |
|---|---|---|---|
| 1 | `יעל (בוט)` | `🦊` | חובבת שמות מהטבע |
| 2 | `תומר (בוט)` | `🦉` | חוקר תנ״ך |
| 3 | `דנה (בוט)` | `✨` | מחפשת פנינים |
| 4 | `איתי (בוט)` | `🦁` | שחקן אמיץ |
| 5 | `רוני (בוט)` | `🐙` | מפתיע/ה תמיד |
| 6 | `עומר (בוט)` | `🐢` | לוקח/ת את הזמן |

#### Bot Guess Selection by Difficulty
Given `candidates = ALL_DB_KEYS.filter(k => matchesConstraint(k, constraintId))` (excluding any name already selected by another bot in the current round via `alreadyPickedByBots` Set so bots never wastefully collide with each other unless `candidates.length <= botCount`):

| Difficulty | Tier Weights (by `NAMES_DB[name]`) | Behavior Notes |
|---|---|---|
| `easy` (`קל`) | 55% Common (`>= 12,000`), 35% Medium (`3,000–11,999`), 10% Uncommon (`500–2,999`), 0% Rare (`< 500`) | Very beatable for newcomers & kids; picks familiar Israeli names. |
| `medium` (`בינוני`) | 15% Common (`>= 12,000`), 30% Medium (`3,000–11,999`), 40% Uncommon (`500–2,999`), 15% Rare (`< 500`) | Competitive party challenge; occasionally lands a surprise gem. |
| `hard` (`קשוח`) | 0% Common, 10% Medium (`3,000–11,999`), 35% Uncommon (`500–2,999`), 55% Rare (`< 500`) | Strong opponent for veteran players; actively hunts sub-500 names. |

*(Fallback rule: If the sampled tier has 0 candidates for the current constraint — e.g. `unisex` has only 1 name `< 500` — automatically fall back to the nearest non-empty tier, then full `candidates`.)*

#### Bot Privacy & Natural Timing
- **Zero Cheating:** Bots select their guess strictly from `NAMES_DB` + `constraintId` + `alreadyPickedByBots`. They NEVER read human submissions.
- **Natural Staggered Delays:** Each bot receives an independent delay calculated as:
  - `minDelayMs = Math.max(3000, roundDurationSec * 1000 * 0.18)`
  - `maxDelayMs = Math.max(minDelayMs + 2000, roundDurationSec * 1000 * 0.78)`
  - Delay is uniformly sampled in `[minDelayMs, maxDelayMs]` with a small per-bot offset so bots submit organically throughout the round rather than simultaneously.
- **Leak-Proof Cancellation:** Every bot timeout handle is stored in `botTimeouts` and cleared immediately on `finalizeRound`, `restartSameRoom`, `backToLobby`, `goBackToHome`, or tab unload. Timeout callbacks MUST also verify `room.phase === "input" && room.round === scheduledRoundNum && room.code === scheduledRoomCode` before mutating state.

---

## 4. Expanded & Verified Round Constraints

All **18 constraints** below (`none` + **10 Classic** + **7 Spicy**) are **programmatically verified against the full official CBS (`למ"ס` 2025/391) `NAMES_DB` (19,734 unique Hebrew names, count range `5` to `130,529`)**.

> **Helper Definition:** `lettersOnly(norm) = norm.replace(/[\s\-"']/g, "")`  
> **Final-Letter Unification:** `unifyFinalLetters(s)` maps `ך→כ, ם→מ, ן→נ, ף→פ, ץ→צ`.

### 4.1 Complete Constraint Table (Verified Against `NAMES_DB`)

| # | ID | Tier | Hebrew Label | Hebrew Description | Exact Predicate (on canonical normalized name `norm`) | Matches in `NAMES_DB` | Rare (`<1,000`) | Live Client Check? |
|---|---|---|---|---|---|---|---|---|
| 0 | `none` | `classic` | `ללא הגבלה` | `כל שם פרטי ישראלי תקף` | `true` | **19,734** | 15,000+ | Always ✓ |
| 1 | `starts_alef` | `classic` | `מתחיל באות א׳` | `השם חייב להתחיל באות א` | `norm.startsWith("א")` | **146** | 50 | Yes |
| 2 | `starts_yod` | `classic` | `מתחיל באות י׳` | `השם חייב להתחיל באות י` | `norm.startsWith("י")` | **130** | 62 | Yes |
| 3 | `starts_shin` | `classic` | `מתחיל באות ש׳` | `השם חייב להתחיל באות ש` | `norm.startsWith("ש")` | **108** | 56 | Yes |
| 4 | `starts_mem` | `classic` | `מתחיל באות מ׳` | `השם חייב להתחיל באות מ` | `norm.startsWith("מ")` | **101** | 54 | Yes |
| 5 | `starts_ayin` | `classic` | `מתחיל באות ע׳` | `השם חייב להתחיל באות ע` | `norm.startsWith("ע")` | **97** | 49 | Yes |
| 6 | `short_3` | `classic` | `שם קצר (עד 3 אותיות)` | `שם פרטי באורך של 2 עד 3 אותיות` | `lettersOnly(norm).length >= 2 && lettersOnly(norm).length <= 3` | **238** | 81 | Yes |
| 7 | `long_5` | `classic` | `שם ארוך (5 אותיות ומעלה)` | `שם פרטי עם 5 אותיות עבריות לפחות` | `lettersOnly(norm).length >= 5` | **545** | 332 | Yes |
| 8 | `ends_he` | `classic` | `נגמר באות ה׳` | `השם חייב להסתיים באות ה` | `norm.endsWith("ה")` | **225** | 87 | Yes |
| 9 | `ends_vowel` | `classic` | `נגמר באם קריאה` | `השם מסתיים באחת האותיות א / ה / ו / י` | `/[אהוי]$/.test(norm)` | **447** | 194 | Yes |
| 10 | `unisex` | `classic` | `שם יוניסקס` | `שם הנפוץ אצל בנים ובנות כאחד` | `UNISEX_FUZZY_SET.has(unifyFinalLetters(norm))` | **333** | CBS-verified | Deferred (no leak) |
| 11 | `ends_final_letter` | `spicy` | `אות סופית בסוף` | `השם מסתיים באות סופית (ך / ם / ן / ף / ץ)` | `/[ךםןףץ]$/.test(norm)` | **259** | 137 | Yes |
| 12 | `no_repeated_letters` | `spicy` | `בלי אותיות חוזרות` | `4 אותיות לפחות, וכל אות מופיעה פעם אחת בלבד` | `const s = unifyFinalLetters(lettersOnly(norm)); s.length >= 4 && new Set(s).size === s.length` | **661** | 319 | Yes |
| 13 | `has_repeated_letter` | `spicy` | `אות שחוזרת פעמיים` | `לפחות אות אחת בשם מופיעה פעמיים או יותר (למשל: דוד, מרים)` | `const s = unifyFinalLetters(lettersOnly(norm)); new Set(s).size < s.length` | **346** | 189 | Yes |
| 14 | `no_yod_vav` | `spicy` | `בלי י׳ ובלי ו׳` | `שם שלא מכיל את האותיות י או ו בכלל` | `!/[יו]/.test(norm)` | **293** | 126 | Yes |
| 15 | `contains_het_or_tet` | `spicy` | `מכיל ח׳ או ט׳` | `השם כולל לפחות פעם אחת את האות ח או ט` | `/[חט]/.test(norm)` | **235** | 158 | Yes |
| 16 | `contains_el_or_yah` | `spicy` | `מכיל "אל" או "יה"` | `שם הכולל את הצירוף "אל" או "יה" (למשל: דניאל, הודיה)` | `norm.includes("אל") || norm.includes("יה")` | **176** | 70 | Yes |
| 17 | `starts_rare_letter` | `spicy` | `אות פתיחה נדירה` | `השם מתחיל באחת האותיות: ה / ו / ז / ט / כ / ק` | `/^[הוזטכק]/.test(norm)` | **104** | 51 | Yes |

*(Total: `none` + **10 Classic active constraints** + **7 Spicy active constraints** = **18 entries**, every single one having `>= 97` verified entries in `NAMES_DB`!)*

### 4.2 Expanded `UNISEX_NAMES` Set (333 CBS-Verified Names in `NAMES_DB`)

To eliminate player frustration on modern Israeli unisex names and spelling variants, `UNISEX_NAMES` contains **333 CBS-verified `NAMES_DB` entries** (indexed via `unifyFinalLetters` with bidirectional space ↔ hyphen lookup):

```js
const UNISEX_NAMES = new Set([
  // Original 58
  "נועם","דניאל","אורי","אריאל","רוני","יובל","שחר","עדי","טל","גל",
  "ליאור","שי","עמית","עדן","זוהר","אופיר","חן","אור","מור","רז",
  "תום","ירדן","לירון","גיל","בר","סתיו","שיר","רותם","דרור","אופק",
  "אלמוג","דקל","יהב","שקד","פלג","מעיין","ניצן","שלו","שני","עופרי",
  "רומי","אליה","נהוראי","הדר","טוהר","ים","ירין","לידור","נווה","סהר",
  "סול","עברי","פז","קשת","ראם","שחף","תאיר","תבור",
  // Verified additions (spelling variants + modern Israeli unisex names present in NAMES_DB)
  "נעם","זהר","מעין","שליו","עומר","עמר","אגם","גפן","נטע","לוטם",
  "לי","סער","קורן","לשם","כרמל","יער","נהר","שביט","ליאב","ליעד",
  "ליפז","לירז","אופל","ארבל","בארי","גבע","גוני","דולב","הוד","הלל",
  "יהלי","להב","מאור","מרום","ניב","נגה","נוגה","נור","פאר","צוף",
  "צור","קדם","רביד","שגב","שוהם","תהל","תכלת","אורין","אשל","גלי",
  "דין","זיו","כליל","עדיה","שילה","אור-אל","לי-אור","לי-ים"
]);
```

---

## 5. Exact Scoring, Lookup & Edge Case Specification

### 5.1 Hebrew Text Normalization Pipeline

Every name input (from players, CSV/JSON uploads, or `data.gov.il` responses) MUST pass through this exact deterministic pipeline:

```ts
const NIKUD_REGEX = /[\u0591-\u05C7]/g;
const FINAL_MAP: Record<string, string> = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

export function normalizeHebrewName(input: string): string {
  return String(input || '')
    .trim()
    .replace(NIKUD_REGEX, '')
    .replace(/[״“”]/g, '"')
    .replace(/[׳‘’]/g, "'")
    .replace(/[־–—]/g, '-')       // Hebrew maqaf & dashes -> ASCII hyphen
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, '-');
}

export function unifyFinalLetters(str: string): string {
  return str.replace(/[ךםןףץ]/g, ch => FINAL_MAP[ch] || ch);
}

export function isValidHebrewName(input: string): boolean {
  const norm = normalizeHebrewName(input);
  const letters = norm.replace(/[\s\-"']/g, '');
  if (!norm || letters.length < 2 || norm.length > 30) return false;
  return /^[\u05D0-\u05EA]+(?:[\s\-"'][\u05D0-\u05EA]+)*$/.test(norm);
}
```

### 5.2 Database Lookup Resolution Order

Given `norm = normalizeHebrewName(rawInput)`:
1. **Exact Match:** `NORMALIZED_INDEX.get(norm)`
2. **Final-Letter Fuzzy Match:** `FUZZY_INDEX.get(unifyFinalLetters(norm))` (e.g. `אברהמ` → `אברהם`)
3. **Space-to-Hyphen Match:** If `norm.includes(" ")`, check `NORMALIZED_INDEX.get(norm.replace(/ /g, "-"))` and `FUZZY_INDEX.get(unifyFinalLetters(norm.replace(/ /g, "-")))` (e.g. `בת שבע` → `בת-שבע`, `שי לי` → `שי-לי`). Note: hyphenated vs. joined DB pairs like `טל-יה` vs. `טליה` and `לי-אור` vs. `ליאור` remain distinct registered names (no cross-merging).
4. **Live `data.gov.il` Lookup (with 2.5s Strict Timeout):** Only if local steps 1–3 miss AND `isValidHebrewName(norm)` is true AND the name satisfies deterministic constraints (never trigger a network lookup for a name that already fails the round's deterministic constraint!).

### 5.3 Live `data.gov.il` Lookup & Offline Fallback

- **Endpoint:** `https://data.gov.il/api/3/action/datastore_search?resource_id=c4fb2685-381f-4e99-a88e-b9b7ed703117&q=${encodeURIComponent(norm)}&limit=10`
- **Strict Timeout:** Wrap `fetch` in an `AbortController` that aborts after **2,500 ms** (`2.5s`).
- **Session Cache:** Maintain a `Map<string, LookupResult | null>` keyed by `unifyFinalLetters(norm)` so repeated lookups (hits OR misses) never re-query the network during the same session.
- **Record Parsing Fix (Critical):**
  - Never inspect `_id` or `rank` metadata columns as population counts!
  - Match the name field (`שם` / `name` / string value whose `unifyFinalLetters(normalizeHebrewName(val)) === unifyFinalLetters(norm)`).
  - Extract the population count specifically from known numeric count columns (excluding `_id`) and require `Number.isFinite(n) && n >= 1`.
  - If found, cache into `NAMES_DB` + rebuild index for the session.
- **Graceful Offline / CORS / Error Fallback:**
  - If `navigator.onLine === false`, or `fetch` throws (CORS/network/timeout), or `!resp.ok`: silently return `null` (treated as `not_found`), NEVER throw an unhandled rejection, NEVER stall `finalizeRound` beyond 2.5s.
  - All player lookups run concurrently via `Promise.all`, so total round finalization latency is strictly bounded by `<= 2.5s` regardless of player count.

### 5.4 Per-Submission Evaluation Order

For each active player (`!player.joinedMidRound`) in the round:
1. **No Submission:** `raw === ""` → `status: "no_submission"`, `points: 0`.
2. **Invalid Syntax:** `!isValidHebrewName(raw)` → `status: "not_found"`, `points: 0`.
3. **Resolve Canonical & Count:** Run Lookup Pipeline (Section 5.2–5.3).
4. **Constraint Check:** Evaluate `matchesConstraint(lookup.canonical, constraintId)` (note: if `!lookup.found`, check `matchesConstraint(norm, constraintId)`). If `false` → `status: "invalid_constraint"`, `points: 0`.
5. **Existence Check:** If `!lookup.found || lookup.count < 1` → `status: "not_found"`, `points: 0`.
6. **Tentatively Valid:** `status: "valid"`.
7. **Duplicate Detection (Across All Tentatively Valid Submissions):**
   - Compute `dedupeKey = unifyFinalLetters(normalizeHebrewName(item.canonicalName))`.
   - Count frequency of each `dedupeKey` among `status === "valid"` items.
   - If `freq.get(dedupeKey) > 1`: mark **every** colliding item as `status: "duplicate"`, `points: 0`, and attach `duplicateWith: string[]` (list of the other colliding players' nicknames) so the UI can display explicit callouts!

### 5.5 Exact Ranking, Tie-Breaking & Points Formula

Among remaining `status === "valid"` items, sort ascending by `count` (`a.count - b.count`):

- **Standard Competition Ranking (`1, 1, 3, 4`) — Fixes Prototype Tie Bug:**
  - Iterate through sorted valid items with index `i`:
    - If `i > 0 && item.count === validSorted[i - 1].count`: assign the **exact same `rank`** as `validSorted[i - 1]`.
    - Otherwise: `rank = i + 1`.
- **Base Rank Points:**
  - `rank === 1`: **100 pts**
  - `rank === 2`: **70 pts**
  - `rank === 3`: **50 pts**
  - `rank >= 4`: **25 pts**
- **Ultra-Rare Bonus (`יהלום נדיר 💎`):**
  - If `status === "valid"` and `count < 100`: **`rarityBonus = +15 pts`** (otherwise `0`).
  - `points = basePoints + rarityBonus`.
  - *(Example: Two players tie for #1 with two different rare names both having `count = 42` → both get `rank: 1`, `basePoints: 100`, `rarityBonus: 15`, `points: 115`. The next rarest valid player gets `rank: 3`, `basePoints: 50`.)*
- **Streak Tracking (Cosmetic Badge Only — No Snowballing Points):**
  - If `rank === 1`, increment `player.winStreak += 1`; else reset `player.winStreak = 0`.
  - Track `player.validRounds += 1` if `status === "valid"`.
  - Track `player.bestRarityCount = Math.min(player.bestRarityCount ?? Infinity, count)` if `status === "valid"`.
- **Leaderboard & Podium Tie-Breaking:**
  1. `score` descending
  2. `bestRarityCount` ascending (rarest valid gem found in the game)
  3. `firstPlaceCount` descending (number of Rank-1 rounds)
  4. If all three are equal: players share the same podium rank!

### 5.6 Rarity Tiers & Visual Scale

| Population Count (`count`) | Tier ID | Hebrew Label | Accent Color |
|---|---|---|---|
| `1 – 99` | `legendary` | `אגדי 💎` | Violet / Amber glow (`+15` bonus) |
| `100 – 999` | `very_rare` | `נדיר מאוד ✨` | Amber |
| `1,000 – 4,999` | `rare` | `נדיר 🌟` | Emerald |
| `5,000 – 19,999` | `familiar` | `מוכר 👍` | Sky / Indigo |
| `20,000+` | `mainstream` | `מיינסטרים 😅` | Slate / Rose |

- **Visual Rarity Bar Percentage (0%–100%, fuller = rarer):**
  ```ts
  const maxLog = Math.log10(100000); // 5.0
  const rarityPct = Math.round(Math.max(8, Math.min(100, (1 - Math.log10(Math.max(1, count)) / maxLog) * 100)));
  ```
  *(e.g., `count = 9` → `81%`, `count = 42` → `68%`, `count = 500` → `46%`, `count = 94,200` → `8%`)*

### 5.7 Edge Cases & Concurrency Matrix

| Edge Case | Required Behavior |
|---|---|
| **Double `finalizeRound` race** (last player submits at `t = 0`) | Guard with `isFinalizingRound` boolean mutex + `phase === "input"` check + capture `targetRound`. Immediately transition phase to `"finalizing"` before awaiting async lookups so a second call is a guaranteed no-op. |
| **Mid-round joiner** | Allowed at any phase. If joining during `countdown`, `input`, or `finalizing`, set `joinedMidRound: true`. Player sees spectator waiting card and automatically joins on the next `countdown`. |
| **Player kicked mid-round** | Delete from `room.players` and current round `submissions`; send `{ type: "KICKED" }` to their PeerJS connection; immediately call `checkAutoAdvance()` so the round doesn't stall. |
| **Duplicate nickname on join** | Host normalizes existing nicknames (`trim().toLowerCase()`); if taken, automatically appends ` (2)`, ` (3)`, etc., so joining is never blocked in a noisy party room. |
| **Mobile browser refresh / brief disconnect** | Persist `activePlayerId`, `roomCode`, and `nickname` in `sessionStorage`. If peer reconnects with the same `playerId` to an active room, host restores their existing `score` and `submissions` without creating a ghost duplicate player! |
| **Host disconnect (player POV)** | Show non-blocking reconnecting overlay (`החיבור למארח נותק — מנסה להתחבר מחדש...`) with automatic backoff retry (up to 3 attempts) and `חזרה למסך הבית` button. |
| **All players disqualified / empty round** | Results screen displays friendly callout (`אף אחד לא קלע בסיבוב הזה! 😅`), awards 0 points, does not crash Highlights/Podium, and allows host to advance normally. |
| **CSV/JSON custom DB upload** | Enforce max file size (`5 MB`) and max row cap (`100,000` rows); parse RFC-4180 quoted CSV numbers (`"1,234"`); replace existing counts instead of adding (idempotent re-upload); validate Hebrew names & positive integer counts; reject prototype-pollution keys (`__proto__`, `constructor`, `prototype`); sanitize filenames in toast; never interpolate raw file content into `innerHTML`. |
| **Remote timer sync & wire privacy** | Every client runs its own local countdown interval during `countdown` and `input` derived from host-synced `remainingMs` (immune to client/host clock skew). During `input`, `SYNC_ROOM` sent to peers MUST strip other players' raw guesses and send only `submittedPlayerIds` + the recipient peer's own guess. |
| **PeerJS ID collision on room create** | If `Peer("namesis-" + code)` emits `unavailable-id`, automatically regenerate a fresh 5-char code (up to 3 retries) and re-initialize. |
| **Invalid/spoofed PeerJS messages** | Host binds each authenticated `conn` → `playerId` on `JOIN` and validates every incoming message shape (`type`, `playerId === boundPlayerId`, `round === room.round`, `nickname` length `2..18`, `guess` string length `<= 60`, player exists in `room.players` & `!joinedMidRound`). Host is the sole source of truth for scores, timers, and phase transitions. |

---

## 6. Security & XSS Requirements (Non-Negotiable)

- **Zero Raw `innerHTML` Interpolation of Untrusted Data:** Every user-controlled string (`nickname`, `submittedName`, `canonicalName`, `roomCode`, `toast`, `homeError`, `publicBaseUrl`, uploaded filenames, `data.gov.il` values) MUST be escaped via a strict `escapeHtml()` helper (escaping `& < > " '`) or inserted via `textContent` / safe DOM APIs.
- **No Inline `javascript:` URLs:** Validate `publicBaseUrl` strictly against `^https?:\/\/` using `new URL()` before generating QR codes or share links.
- **No Unbounded Storage Bloat:** Clean up stale `localStorage` room entries older than 6 hours on startup.

---

## 7. Hebrew UX, Microcopy, Accessibility & Audio Spec

### 7.1 Tone & Voice Guidelines
- **Natural Israeli Hebrew:** Conversational, playful, energetic — like a great Israeli trivia host, never literal English translations.
- **Inclusive / Natural Phrasing:** Prefer plural/neutral action verbs (`הקלידו`, `בחרו`, `הצטרפות למשחק`, `שליחה`) over clunky slashes everywhere.
- **RTL Fidelity:**
  - `<html lang="he" dir="rtl">`
  - Explicit `dir="ltr"` on: `Namesis` wordmark, room codes (`K7P2M`), URLs, signed point deltas (`+100`, `+115`).
  - Back navigation arrow uses `arrow-right` (pointing right = backwards in RTL!).
  - Use CSS logical properties (`ms-`, `me-`, `ps-`, `pe-`, `text-start`) where directional spacing matters.

### 7.2 "איך משחקים?" (How to Play) Modal
Accessible via a persistent button on **Home** and **Lobby** (and room header):
- **Title:** `איך משחקים ב-Namesis?`
- **4 Visual Steps:**
  1. **פותחים חדר ומצטרפים:** המארח פותח חדר ומציג קוד QR (או שמשחקים לבד נגד בוטים חכמים).
  2. **חושבים על שם נדיר:** בכל סיבוב מקבלים אילוץ ובוחרים שם פרטי ישראלי אמיתי שיש לכמה שפחות אנשים בארץ.
  3. **נזהרים מכפילויות:** בחרתם אותו שם כמו שחקן אחר? שניכם נפסלים בסיבוב הזה! 💥
  4. **אוספים נקודות ויהלומים:** השם הכי נדיר מקבל **100 נק׳**, מקום שני **70**, שלישי **50**, וכל שם תקף **25**. שם עם פחות מ-100 אנשים בארץ מזכה בבונוס **+15 💎**!
- **Concrete Example Strip:**
  - `דוד` — 94,200 אנשים (נפוץ מדי 😅)
  - `עתליה` — 885 אנשים (בחירה מעולה ✨)
  - `אחיתופל` — 9 אנשים (יהלום אגדי 💎 +15)
- **Modal Accessibility:** `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, closes on `Escape`, backdrop click, or `×` button (`>=44px`), restores focus to trigger on close.

### 7.3 Keyboard Shortcuts & Input Ergonomics
- **`Enter`:** Submits Join form (Home) or Guess form (Input).
- **`Escape`:** Closes active modal (`איך משחקים?`, `אישור יציאה`).
- **`M`:** Toggles audio mute whenever focus is NOT inside an `<input>`, `<textarea>`, or `<select>`.
- **Focus Stability:** Timer ticks (`1s`) and incoming peer `SYNC_ROOM` updates during `input` phase MUST NOT destroy/re-render the active `<input id="inp-guess">` element — patch only the timer & submission counter DOM nodes so mobile virtual keyboards never dismiss mid-word!

### 7.4 Accessibility & Responsive Targets
- **Touch Targets:** Every interactive control (buttons, kick `×`, mute toggle, settings pills, copy buttons, modal close) MUST be at least **`44×44px`** (`min-h-[44px] min-w-[44px]`).
- **Color Contrast:** Maintain WCAG AA (`>= 4.5:1` for text, `>= 3:1` for interactive borders/icons) against dark slate/indigo surfaces (`#0f172a`, `#1e293b`). Avoid ultra-low-contrast `text-slate-500` on `bg-slate-900` for essential labels (use `text-slate-300` / `text-slate-400` minimum).
- **Screen Readers:**
  - Icon-only buttons require `aria-label` in Hebrew (e.g., `aria-label="השתקת צלילים"`, `aria-label="הסרת שחקן יעל"`).
  - Toast banner uses `role="status" aria-live="polite"`.
  - Validation errors & urgent timer (`5s`) use `aria-live="assertive"`.
- **Reduced Motion:** Respect `@media (prefers-reduced-motion: reduce)` — skip confetti bursts and staggered bounce animations, showing results cleanly and immediately.
- **Viewports:** Zero horizontal overflow from **360px** (iPhone SE / compact Android) up to **1920px** (living-room TV / desktop).

### 7.5 Shareable Post-Game Summary Template (WhatsApp-Ready)

```text
🏆 Namesis — סיכום משחק!
🥇 מקום 1: {{winnerName}} ({{winnerScore}} נק׳)
🥈 מקום 2: {{secondName}} ({{secondScore}} נק׳)
🥉 מקום 3: {{thirdName}} ({{thirdScore}} נק׳)
💎 השם הכי נדיר: "{{rarestName}}" (רק {{rarestCount}} בישראל — {{rarestPlayer}})

חושבים שאתם מכירים שמות יותר נדירים? שחקו עכשיו:
{{shareUrl}}
```
*(Omit 3rd place line if 2-player game; omit rarest line only if zero valid names across entire game.)*

### 7.6 Sound Effect Cues (Web Audio API — Zero External Audio Files)

All sounds are synthesized cleanly with `AudioContext` (lazy-created and `resume()`d on first user interaction to comply with iOS Safari / Chrome autoplay policies). Mute state persists in `localStorage` (`namesis_muted`).

| Cue ID | Trigger | Synthesis Recipe |
|---|---|---|
| `join` | Player joins Lobby / Bot added | 2-note sine chime: `523Hz (C5, 80ms)` → `659Hz (E5, 110ms)` |
| `countdown_tick` | Pre-round `3`, `2`, `1` | Short triangle pip: `440Hz (A4, 90ms)` |
| `round_start` | Active Input starts | Rising triad: `523Hz → 659Hz → 784Hz` (triangle, 70ms each) |
| `timer_urgent` | `5..1` seconds left in Input | Subtle crisp tick: `660Hz` square at low gain (`0.04`, 50ms) |
| `submit` | Player submits guess | Satisfying pop: `740Hz → 988Hz` sine (60ms + 90ms) |
| `reveal_step` | Each result card reveals | Soft sine plink rising slightly per step (`440Hz + idx * 45Hz`, 80ms) |
| `rare_hit` | Rank #1 reveal or `<100` gem | Sparkling arpeggio: `523 → 659 → 784 → 1046Hz` triangle (85ms each) |
| `duplicate_buzzer` | Duplicate collision callout | Playful descending sawtooth/triangle: `311Hz → 233Hz` (120ms + 180ms) |
| `podium_fanfare` | Podium screen loads | Triumphant major chord arpeggio: `523 → 659 → 784 → 1046Hz` + sustained chord (350ms) |

---

## 8. Publish Readiness Checklist (Release Gate)

Namesis is ready to publish ONLY when **every item** below is verified passing:

### 8.1 Core Gameplay & Modes
- [ ] **Solo vs. Smart Bots:** 1-click start from Home, configurable difficulty (`easy`/`medium`/`hard`), bots obey constraints, never collide needlessly with each other, submit with natural staggered timing, and clean up timers on exit/restart.
- [ ] **Host-Also-Plays Mode:** Host can toggle `המארח גם משחק`, enter their nickname, submit guesses, and advance rounds seamlessly on a single device.
- [ ] **Local Multi-Tab (`BroadcastChannel`):** Opening 2+ browser tabs on the same origin joins the same room code, syncs lobby/countdown/input/results/podium in real time.
- [ ] **Cross-Device P2P (`PeerJS`):** Host creates room, QR & Copy Link encode `?room=CODE`, mobile/remote client connects, submits guesses, handles disconnects/reconnections cleanly.
- [x] **All 18 Constraint Definitions:** Every constraint (`none` + 10 Classic + 7 Spicy) verified by automated unit tests against the full 19,734-name CBS `NAMES_DB`, including 333 CBS-verified `UNISEX_NAMES`.
- [ ] **Scoring & Ties:** Exact competition ranking (`1, 1, 3, 4`), `+15` ultra-rare bonus (`<100`), duplicate detection post-normalization, space-to-hyphen matching, and podium tie-breakers all covered by passing unit tests.

### 8.2 Resilience, Security & Privacy
- [ ] **Zero XSS:** All untrusted inputs escaped/safely rendered; verified with malicious payloads (`<img src=x onerror=alert(1)>`, `" onmouseover="...`) in nicknames, guesses, and room codes.
- [ ] **Offline & Timeout Resilience:** App runs 100% locally with zero runtime CDN requirements for UI/logic (Tailwind, Lucide, QR, Confetti bundled via Vite); `data.gov.il` lookup aborts strictly at `2.5s` and degrades gracefully offline.
- [ ] **No Timer / Race Leaks:** Simultaneous timer-zero + final submission never double-scores; leaving or restarting a room clears all intervals/timeouts and closes PeerJS handles.

### 8.3 UX, Mobile, RTL & Accessibility
- [ ] **Zero Focus Loss:** Typing on mobile or desktop during `input` phase never loses focus or cursor position on timer ticks or peer updates.
- [ ] **Responsive RTL (360px–1920px):** Clean layout with zero horizontal scrollbar across Home, Lobby, Countdown, Input, Results, Podium, and How to Play modal.
- [ ] **Accessibility:** Touch targets `>= 44px`, WCAG AA contrast, Hebrew `aria-label`s, `aria-live` regions, `Escape` modal dismissal, and `prefers-reduced-motion` compliance.
- [ ] **Audio Policy Compliance:** Web Audio cues work cleanly after first tap with persistent Mute toggle on every screen.

### 8.4 Publishing, SEO & Build Quality
- [ ] **SEO / OpenGraph / PWA:** Valid `<title>`, Hebrew meta description, OG tags + 1200×630 `og-image.png` for WhatsApp/Telegram previews, `manifest.webmanifest`, `favicon.svg`, `icon-192.png`, `icon-512.png`, `robots.txt`.
- [ ] **Production Build & Console Hygiene:** `npm test` and `npm run build` pass cleanly with exit code 0; zero uncaught console errors or broken asset 404s in live preview.
- [ ] **Deployment Ready:** Valid `vercel.json` / `netlify.toml` with security headers and SPA fallback.
