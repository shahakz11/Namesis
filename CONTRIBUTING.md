# Contributing to Namesis

Thank you for your interest in contributing to **Namesis**! This guide covers local setup, verification commands, pre-commit hooks, architecture guardrails, and pull request automation so your changes pass CI cleanly on the first push.

For system topology and module layer rules, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For product rules and game mechanics, see [docs/GAME_SPEC.md](docs/GAME_SPEC.md).

---

## Prerequisites & Local Setup

- **Node.js 22 LTS** (`>=22.22.2`), matching `.nvmrc` (`22`) and `package.json` (`engines.node`).

```bash
# 1. Switch to Node.js 22 LTS (if using nvm)
nvm use

# 2. Install dependencies from package-lock.json (also activates Husky hooks via "prepare")
npm ci

# 3. Start the local Vite development server
npm run dev
```

---

## Local Verification (CI Parity)

Before pushing changes or opening a pull request, run the same verification sequence executed by `.github/workflows/ci.yml`, `.github/workflows/lint.yml`, `.github/workflows/deploy.yml`, `.github/workflows/sync_monitoring.yml`, and `.github/workflows/dependency-audit.yml`:

```bash
npm ci
npm run audit:prod
npm run audit
npm run typecheck
npm run check:exports
npm run check:arch
npm run check
pre-commit run --all-files
actionlint
node scripts/sync-monitoring.mjs --validate-only
npm test
npm run test:coverage
npm run build
npm run smoke:server
npm run test:e2e
npm run build:deploy
```

### Command Reference

- `npm ci` — installs locked dependencies from `package-lock.json` and runs `"prepare": "husky"` to configure `.husky/pre-commit`.
- `npm run audit:prod` — audits production dependencies for high/critical advisories (`npm audit --omit=dev --audit-level=high`).
- `npm run audit` — audits all dependencies (production and `devDependencies`) for high/critical advisories (`npm audit --audit-level=high`).
- `npm run typecheck` — runs strict TypeScript typechecking across both `tsconfig.json` (client, tests, scripts, configs) and `tsconfig.server.json` (`server/` and `shared/`).
- `npm run check:exports` — runs `node scripts/check-internal-exports.mjs` to ensure no `src/` or `server/` module exports symbols with zero external callers.
- `npm run check:arch` — runs `node scripts/check-architecture.mjs` to enforce module layer boundaries, acyclic imports, and ratcheted file-size ceilings (see [Codebase Guardrails](#codebase-guardrails)).
- `npm run check` — runs unified strict Biome linting, formatting, import-order, and custom GritQL catch-plugin checks (`biome check --error-on-warnings .`). Run `npm run format` to auto-format files.
- `pre-commit run --all-files` — runs repository hygiene hooks from `.pre-commit-config.yaml` (`trailing-whitespace`, `end-of-file-fixer`, `check-yaml`, `check-json`, `check-toml`, `check-merge-conflict`, and `check-added-large-files`). Pass `SKIP=actionlint pre-commit run --all-files` when running `actionlint` separately.
- `actionlint` — validates `.github/workflows/*.{yml,yaml}` against GitHub Actions schemas and shellcheck rules.
- `node scripts/sync-monitoring.mjs --validate-only` — validates declarative Cloud Monitoring definitions in `monitoring/` offline without GCP credentials.
- `npm test` — runs the Vitest unit test suite (`vitest run`).
- `npm run test:coverage` — runs Vitest with V8 coverage reporting (`vitest run --coverage`), generating `coverage/coverage-summary.json` and `coverage/lcov.info` and enforcing configured baseline thresholds.
- `npm run build` — runs `tsc --noEmit && vite build && tsc -p tsconfig.server.json` to produce `dist/` and `dist-server/`.
- `npm run smoke:server` — runs `node scripts/smoke-check-server.mjs`, booting `dist-server/server/index.js` on an ephemeral port and verifying HTTP 200 responses on `GET /api/health`, `GET /api/ready`, and `HEAD /`.
- `npm run test:e2e` — runs the Chromium Playwright end-to-end suite in `e2e/` against the built server (`dist-server/server/index.js`).
- `npm run build:deploy` — runs `npm test && npm run build` (used by Cloud Run and Vercel deployments).

---

## Playwright E2E & Visual Snapshots

End-to-end tests live in `e2e/` and are configured in `playwright.config.ts`:

- **Browser installation (once per machine):**

  ```bash
  npm run test:e2e:install
  ```

  This installs Playwright's Chromium binary (`playwright install chromium`) if it is not already cached under `~/.cache/ms-playwright`. `playwright.config.ts` also supports `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or system Chrome/Chromium fallbacks.

- **Running E2E tests:**

  ```bash
  npm run build
  npm run test:e2e
  ```

  Playwright automatically starts `node dist-server/server/index.js` on `http://127.0.0.1:${E2E_PORT:-4173}` and waits for `/api/ready`.

- **Updating visual snapshots:**

  When intentional UI changes affect screenshot assertions (`toHaveScreenshot` with `maxDiffPixelRatio: 0.015`), regenerate the baselines and inspect the diff before committing:

  ```bash
  npm run build
  npm run test:e2e:update-snapshots
  ```

---

## Pre-Commit Hooks

Running `npm ci` (or `npm install`) automatically activates `.husky/pre-commit`. On every `git commit`, the hook runs:

1. **`npx lint-staged`** (configured in `lint-staged.config.mjs`):
   - **Biome-supported files** (`*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}`): runs `biome check --error-on-warnings --no-errors-on-unmatched` (non-mutating; run `npm run format` if formatting fails).
   - **TypeScript files** (`*.{ts,tsx}`): runs `npm run typecheck` and `vitest related --run --passWithNoTests`.
   - **Scripts** (`scripts/**/*.mjs`, `scripts/**/*.d.mts`): runs `vitest related --run --passWithNoTests` for `.mjs` files and `npm run typecheck` for `.d.mts` files.
   - **Export audit targets** (`src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, `scripts/check-internal-exports.mjs`): runs `npm run check:exports`.
   - **Architecture targets** (`src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, `shared/**/*.{ts,tsx}`, `scripts/check-architecture.mjs`, `scripts/architecture-baseline.json`): runs `npm run check:arch`.
   - **Biome GritQL plugins** (`biome-plugins/*.grit`): runs `npm run check`.
2. **Staged file hygiene**:
   - If Python `pre-commit` is installed on `PATH`, runs `SKIP=actionlint pre-commit run --files` on staged files (`.pre-commit-config.yaml`).
   - Otherwise, runs the built-in Node fallback `node scripts/check-staged-hygiene.mjs --staged --hint` enforcing trailing whitespace (with `--markdown-linebreak-ext=md`), end-of-file newlines (excluding `src/data/*Data.json`), merge conflict markers, JSON syntax (excluding `tsconfig*.json`), and the 1,500 KB max file size limit.
3. **Optional `actionlint`**:
   - When `.github/workflows/*.{yml,yaml}` files are staged, runs `actionlint` if installed on `PATH` (or prints a reminder; CI always enforces `actionlint`).

Hooks never auto-mutate staged files. Please do not bypass hooks (`--no-verify`) or weaken lint/test rules.

---

## Codebase Guardrails

Namesis enforces structural quality automatically in both pre-commit hooks and CI (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for full details):

- **Architecture Layer Matrix, Acyclicity & File-Size Ceilings (`npm run check:arch`)**:
  - Implemented in `scripts/check-architecture.mjs` with ratcheted legacy debt tracked in `scripts/architecture-baseline.json`.
  - Enforces forbidden cross-layer imports across `shared/`, `src/types*`, `src/engine/`, `src/network/`, `src/telemetry/`, `src/ui/`, `src/i18n/`, and `server/`.
  - Enforces an acyclic module dependency graph via Tarjan's strongly connected components (SCC) algorithm across `src/`, `server/`, and `shared/`.
  - Enforces a **800-line ceiling** on production TypeScript files in `src/` and `server/`, and a **1,500-line ceiling** on test files (`*.test.ts`, `*.test.tsx`, `*.spec.ts`, `*.spec.tsx`) across `src/`, `server/`, `shared/`, `tests/`, and `e2e/`.
- **Internal Export Audit (`npm run check:exports`)**:
  - Implemented in `scripts/check-internal-exports.mjs`.
  - Ensures zero internal-only exports remain in `src/` or `server/` (every exported symbol must be referenced by at least one other file in the repository).
- **Custom Biome Catch Plugins (`npm run check`)**:
  - Registered in `biome.json`:
    - `biome-plugins/no-untagged-bare-catch.grit`
    - `biome-plugins/no-untagged-promise-catch.grit`
  - Bare `catch {}` blocks and parameterless `.catch(() => ...)` handlers are disallowed unless the error is captured and reported (`reportDiagnostic(...)` on the client or `logRelayDiagnostic(...)` on the server), or explicitly documented as benign with `// benign-catch: <reason>` as the first line of the catch block.

---

## Branch Protection & Pull Request Automation

### Required Branch Protection Gates (`main`)

Defined declaratively in `.github/rulesets/main-branch-protection.json`:

- **Four required status checks** (all must pass before merging):
  1. `CI Gate (All Tests & Builds)`
  2. `Lint Gate (All Checks)`
  3. `Deploy PR Verification Gate`
  4. `npm Audit`
- **Up-to-date branch required** (`strict_required_status_checks_policy: true`): PR branches must be up to date with `main` before merging.
- **Resolved review threads required** (`required_review_thread_resolution: true`): all PR review conversations must be resolved before merging.
- Direct deletion and force-pushes (`non_fast_forward`) to `main` are blocked.

### Automatic PR Merging & Opt-Out Labels

- **Auto-Merge (`.github/workflows/auto-merge-prs.yml`)**: Non-draft pull requests from branches in this repository automatically have GitHub auto-merge enabled when opened, reopened, or marked ready for review. Once all four required status checks pass and review threads are resolved with no merge conflicts, GitHub merges the PR automatically.
- **Auto-Update (`.github/workflows/auto-update-prs.yml`)**: Eligible open PRs are automatically updated with the latest `main` branch after pushes to `main` so required checks re-run.
- **Opting out of Auto-Merge**:
  - Open your PR as a **Draft**, **or**
  - Apply the **`no-auto-merge`** or **`do-not-merge`** label. Adding either label prevents auto-merge (and actively disables auto-merge if it was already enabled) and excludes the PR from automatic branch updates.

---

## Reporting Bugs & Requesting Features

- **Bug reports**: Use the **Bug Report** template (`.github/ISSUE_TEMPLATE/bug_report.yml`) and include reproduction steps, expected vs. actual behavior, country dataset, language, and browser/device details.
- **Feature requests**: Use the **Feature Request** template (`.github/ISSUE_TEMPLATE/feature_request.yml`) describing the use case and proposed behavior.
- **Pull requests**: Fill out `.github/PULL_REQUEST_TEMPLATE.md` with a concise summary, verification checklist results, and visual snapshot status.

---

## Maintainer Operations

Production deployment secrets, GitHub PAT provisioning, and Cloud Run / Cloud Monitoring operational setup are documented separately for maintainers in [AGENTS.md](AGENTS.md) and [docs/runbooks/](docs/runbooks/README.md).
