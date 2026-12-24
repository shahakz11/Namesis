# Agent Instructions

## Runtime Environment

- **Node.js:** Use **Node.js 22 LTS** (`>=22.12.0`), matching `.nvmrc`, `package.json` (`engines.node`), and `netlify.toml` (`NODE_VERSION = "22"`).
- Installed Netlify packages (`@netlify/functions` and `@netlify/blobs`) require Node.js `>=22.12.0`.

## Local Verification Commands

Run these commands from the repository root after making changes:

- `npm ci` — installs dependencies from `package-lock.json`.
- `npm run typecheck` — runs `tsc --noEmit` against the root `tsconfig.json`.
- `npm test` — runs the Vitest unit test suite (`vitest run`).
- `npm run build` — runs `tsc --noEmit && vite build` (also used by Netlify deployments in `netlify.toml`).

Both `npm run typecheck` and `npm run build` typecheck `src`, `netlify`, and `vite.config.ts` with `tsc --noEmit`.
