# Namesis — משחק השמות הנדירים

![Namesis Social Preview](public/og-image.png)

**Namesis** is a real-time Hebrew (RTL) multiplayer party game built around Israeli first-name rarity data. One host opens the game on a shared screen (TV, laptop, or projector), and players join straight from their phones via QR code or a 5-character room code — no app install or login required.

> **משחק מסיבות בזמן אמת • בחרו את השם הישראלי הכי נדיר!**

---

## Features

- **Real-Time P2P Multiplayer:** Instant host-to-phone room syncing over WebRTC (`PeerJS`), with local multi-tab sync (`BroadcastChannel`) and built-in demo bots for solo testing.
- **QR Code & Shareable Room Links:** Hosts display a scannable QR code (`?room=XXXXX`) and 5-character code so friends join in seconds.
- **Israeli CBS Names Dataset + Live Fallback:** Ships with an offline Israeli first-names frequency database, live fallback lookup against Israel's open data portal (`data.gov.il`), and optional custom CBS `.csv` / `.json` dataset upload.
- **Dynamic Round Constraints:** 3 fast-paced 30-second rounds featuring twists such as starting letter (`א׳`, `מ׳`, `ש׳`), unisex names, or short names (up to 3 letters).
- **Hebrew-First Normalization:** Strips nikud, normalizes quotes/hyphens, and matches final letters (`ך ם ן ף ץ`).
- **PWA & Social Sharing Ready:** Includes vector & raster app icons, Web App Manifest (`he` / `rtl`), and OpenGraph preview cards for WhatsApp, Telegram, and X.

---

## How to Play

1. **Create a Room (Host):** Click **יצירת משחק חדש (מארח)** to open the lobby on a shared screen.
2. **Join from Phones (Players):** Scan the QR code or enter the 5-character room code and choose a nickname. (Hosts can also add 3 demo bots or switch to the local player view to try it solo.)
3. **Pick the Rarest Valid Name:** Each of the **3 rounds** lasts **30 seconds** and has a round constraint. Submit a real Israeli first name that matches the constraint and is shared by as few people in Israel as possible.
4. **Scoring:**
   - **1st rarest valid name:** `+100` pts
   - **2nd rarest:** `+70` pts
   - **3rd rarest:** `+50` pts
   - **4th+ valid name:** `+25` pts
   - **Duplicate name, not in registry, wrong constraint, or no submission:** `0` pts
5. **Podium:** After 3 rounds, celebrate the winners on the confetti podium alongside the **rarest name found in the entire game**.

---

## Local Development

Requires **Node.js 18+**.

```bash
# 1. Install dependencies
npm install

# 2. Start the local Vite dev server
npm run dev
```

### Testing & Production Build

```bash
# Run automated unit tests
npm test

# Build optimized production bundle to dist/
npm run build

# Preview the production build locally
npm run preview
```

---

## Deployment

Namesis builds to a static Vite bundle (`dist/`) and includes ready-to-use security headers, immutable asset caching, and SPA fallback routing.

### Deploy to Vercel

1. Push this repository to GitHub, GitLab, or Bitbucket.
2. Import the repository in [Vercel](https://vercel.com/new) — `vercel.json` is automatically detected (`npm run build` -> `dist`).
3. Click **Deploy**.

Or via CLI:

```bash
npx vercel --prod
```

### Deploy to Netlify

1. Push this repository to your Git provider.
2. Import the repository in [Netlify](https://app.netlify.com/start) — `netlify.toml` configures `npm run build`, `dist` publish directory, security headers, and SPA redirects automatically.
3. Click **Deploy site**.

Or via CLI:

```bash
npx netlify deploy --prod
```

### Any Static Host

Run `npm run build` and upload the generated `dist/` directory to Cloudflare Pages, GitHub Pages, AWS S3/CloudFront, or any static file server configured with an SPA fallback to `index.html`.

---

## Public Assets & Hosting Files

| Path | Purpose |
| --- | --- |
| `public/favicon.svg` | Scalable vector app icon |
| `public/icon-192.png` | 192×192 PWA app icon (`any` & `maskable`) |
| `public/icon-512.png` | 512×512 PWA app icon (`any` & `maskable`) |
| `public/apple-touch-icon.png` | 180×180 iOS home screen icon |
| `public/og-image.png` / `public/og-image.svg` | 1200×630 OpenGraph / Twitter social share card |
| `public/manifest.webmanifest` | Hebrew RTL PWA manifest |
| `public/robots.txt` | Crawler allow-all directive |
| `vercel.json` | Vercel build, security headers, asset caching & SPA rewrite |
| `netlify.toml` | Netlify build, security headers, asset caching & SPA redirect |
