# 0003: Framework-Free TypeScript, Tailwind CSS v4 & Vite 8 SPA

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `package.json`, `vite.config.ts`, `src/ui/`, `src/styles/`

## Context

Namesis is an interactive party game with fast round countdowns, staggered result reveals, confetti animations, Web Audio cues, bilingual Hebrew RTL / English LTR layouts, and tight mobile-first performance budgets (including low-end phones joining a room via QR code on cellular connections).

Choosing a frontend stack determines initial JavaScript payload size, dependency maintenance burden, RTL/accessibility predictability, and how cleanly pure game logic (`src/engine/`) stays separated from DOM rendering (`src/ui/`).

## Decision Drivers

- **Minimal runtime footprint:** Keep initial JS small and avoid shipping a virtual DOM runtime or hydration layer for a focused single-page game.
- **Deterministic DOM, focus, and RTL/LTR control:** Direct control over focus traps, screen-reader announcements (`src/ui/announcer.ts`), bidirectional text (`src/ui/bidi.ts`), and rapid timer/countdown DOM updates.
- **Low dependency and upgrade churn:** Avoid major-version framework migrations, JSX/compiler plugins, and third-party state-management ecosystems.
- **Fast builds and fine-grained code splitting:** Leverage Vite 8 (Rolldown) tree-shaking and explicit chunk groups for optional heavy libraries (`peerjs`, `qrcode`, `canvas-confetti`, `web-vitals`).

## Considered Options

1. **Framework-free TypeScript + Tailwind CSS v4 + Vite 8 (Rolldown) (Chosen):** Author screens, modals, and components as typed TypeScript DOM modules (`src/ui/`), style with Tailwind CSS v4 (`@tailwindcss/vite`), and keep runtime dependencies strictly to purpose-built utilities.
2. **React / Next.js:** Provides a large component ecosystem and declarative templating, but adds framework runtime overhead, hooks/re-render complexity around imperative WebRTC/Web Audio/timer lifecycles, and heavier SSR/hydration machinery unnecessary for an offline-first SPA.
3. **Vue or Svelte:** Lighter than React, but still introduces a custom SFC compiler toolchain, framework-specific linter/typecheck integrations, and additional abstractions over straightforward screen-based DOM rendering.
4. **Vanilla CSS without Tailwind:** Avoids CSS tooling, but slows responsive RTL/LTR styling and increases risk of inconsistent design tokens and unused stylesheet bloat.

## Decision Outcome

Chosen option: **Framework-free TypeScript (`^7.1.2`), Tailwind CSS v4 (`@tailwindcss/vite`), and Vite 8 (`^8.4.6`) SPA**.

- **Lean production dependency set (`package.json`):** Only six runtime dependencies are installed — `canvas-confetti`, `ioredis` (server-only), `lucide`, `peerjs`, `qrcode`, and `web-vitals` — with zero UI framework or state-management runtime.
- **Explicit UI architecture (`src/ui/`):** Application state and screen transitions are coordinated by `src/ui/app.ts` and `src/ui/session/` (`lifecycle.ts`, `roundOrchestrator.ts`, `screenRouter.ts`), rendering modular screens (`src/ui/screens/`), modals (`src/ui/modals/`), and shared DOM/accessibility helpers (`src/ui/dom.ts`, `src/ui/focusTrap.ts`, `src/ui/announcer.ts`, `src/ui/bidi.ts`).
- **Tailwind CSS v4 via Vite plugin (`vite.config.ts`, `src/styles/main.css`):** Integrates directly via `@tailwindcss/vite` with Biome `tailwindDirectives: true` parsing, eliminating separate PostCSS configuration.
- **Rolldown tree-shaking and manual chunking (`vite.config.ts`):** `build.rolldownOptions` declares `treeshake.moduleSideEffects` and explicit `codeSplitting.groups` so `peerjs`, `qrcode`, `canvas-confetti`, `web-vitals`, and deferred `lucide` icons stay out of the critical boot chunk.

## Consequences

### Positive

- Zero framework runtime overhead on initial load; optional libraries (`peerjs`, `qrcode`, `canvas-confetti`, `web-vitals`) are isolated in lazy Rolldown chunks.
- Imperative browser APIs (Web Audio, PeerJS, SSE, `BroadcastChannel`, `requestAnimationFrame` timers, focus traps) integrate directly without framework lifecycle impedance mismatches.
- Pure game logic (`src/engine/`) remains completely decoupled from DOM code and runs fast in Vitest without framework test wrappers.
- Upgrading TypeScript, Vite, or Tailwind does not require waiting on framework-specific adapters.

### Negative

- Complex screens and modals (such as `src/ui/session/lifecycle.ts` and `src/ui/modals/dailyHubModal.ts`) require disciplined manual DOM lifecycle management and event-listener cleanup, which can grow verbose without strict decomposition.
- Contributors accustomed to React/Vue/Svelte must follow the repository's imperative DOM patterns and helper conventions (`src/ui/dom.ts`).
- File-size ceilings (`scripts/check-architecture.mjs`) are essential to prevent monolithic UI modules from accumulating over time.

## Code References

- `package.json` — Minimal runtime dependency list (`canvas-confetti`, `ioredis`, `lucide`, `peerjs`, `qrcode`, `web-vitals`) and Vite 8 / Tailwind CSS v4 / TypeScript 7 devDependencies
- `vite.config.ts` — `@tailwindcss/vite` integration, `build.rolldownOptions` tree-shaking, and `codeSplitting.groups`
- `src/styles/main.css` — Tailwind CSS v4 theme tokens and RTL/LTR layout rules
- `src/ui/app.ts` — Framework-free SPA bootstrap and top-level wiring
- `src/ui/session/screenRouter.ts` — Screen routing and view lifecycle coordination
- `src/ui/dom.ts` — Shared DOM construction and manipulation helpers
