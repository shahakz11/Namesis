# AGENTS.md

Instructions for coding agents and contributors working on **Namesis**.

## Runtime & Environment

- **Node.js 22** (aligned with CI in `.github/workflows/ci.yml` and `@types/node` `^22.15.0` in `package.json`).

## Local Verification (CI Parity)

Before pushing changes or opening a pull request, run the exact same verification sequence executed by the `verify` job in `.github/workflows/ci.yml`:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

All commands must exit with status `0`.

## Guardrails

- Keep strict TypeScript compiler options in `tsconfig.json` intact.
- Do not remove, skip, or weaken existing Vitest unit tests to mask failures.
- Keep `.github/workflows/ci.yml` least-privilege (`permissions: contents: read`) and free of deployment secrets (deployments are handled by Netlify and Vercel).
