# Agent Instructions

## Local Verification Commands

Run these commands from the repository root after making changes:

- `npm run typecheck` — runs `tsc --noEmit` against the root `tsconfig.json`.
- `npm run build` — runs `tsc --noEmit && vite build` (also used by Netlify deployments in `netlify.toml`).
- `npm test` — runs the Vitest unit test suite (`vitest run`).

Both `npm run typecheck` and `npm run build` typecheck `src`, `netlify`, and `vite.config.ts` with `tsc --noEmit`.
