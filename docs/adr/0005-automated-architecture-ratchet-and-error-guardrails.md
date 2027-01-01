# 0005: Automated Architecture Ratchet & Error Guardrails

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `scripts/check-architecture.mjs`, `scripts/architecture-baseline.json`, `scripts/check-internal-exports.mjs`, `biome.json`, `biome-plugins/`

## Context

As Namesis grew across pure game engine modules, three multiplayer transports, a Node.js relay server, and an extensive framework-free UI, three classes of structural drift became costly to catch in manual code review:

1. Cross-layer coupling, circular imports, and monolithic source/test files growing without bound.
2. Dead or internal-only exports lingering in `src/` and `server/` modules.
3. Silent error swallowing via bare `catch {}` or parameterless `.catch(() => ...)` handlers hiding real production failures.

Enforcing these rules manually does not scale across human contributors and coding agents, while adopting heavy third-party static-analysis frameworks adds dependency and supply-chain maintenance overhead.

## Decision Drivers

- **Zero extra runtime or dev dependencies:** Reuse the already-installed TypeScript compiler API and Biome toolchain rather than adding `dependency-cruiser`, `knip`, or ESLint plugins.
- **Incremental debt paydown via one-way ratchets:** Block all *new* layer violations, dependency cycles, and oversized files immediately without requiring a disruptive big-bang refactor of existing files.
- **Fast local pre-commit and CI feedback:** Run deterministically in seconds during `.husky/pre-commit` (`lint-staged.config.mjs`) and `.github/workflows/lint.yml`.
- **Intentional error observability:** Force every catch site to either report diagnostics or explicitly document why swallowing the error is benign.

## Considered Options

1. **Custom zero-dependency TS Compiler API scripts + Biome GritQL plugins (Chosen):** Maintain `scripts/check-architecture.mjs` (backed by `scripts/architecture-baseline.json`), `scripts/check-internal-exports.mjs`, and two Biome GritQL catch plugins.
2. **Third-party `dependency-cruiser` + `knip` + ESLint:** Off-the-shelf tooling, but introduces a large dependency tree, duplicates Biome's linting role, and makes custom one-way file-size and strict test-ratchet semantics harder to tailor.
3. **Code-review conventions only:** Zero tooling maintenance, but silently regresses under fast iteration and automated agent PRs.

## Decision Outcome

Chosen option: **Custom zero-dependency TypeScript Compiler API guardrails paired with Biome GritQL error-handling plugins**.

- **Architecture, cycle, and file-size ratchet (`scripts/check-architecture.mjs`, `scripts/architecture-baseline.json`):** Uses `typescript/sync` and `typescript/ast` to inspect every production file in `src/`, `server/`, and `shared/` and enforces:
  1. **Forbidden layer import matrix (`FORBIDDEN_LAYER_TARGETS`):** Keeps `shared/` free of `src/` and `server/`, `src/types` free of runtime layers, `src/engine` pure (no `src/ui`, `src/network`, `src/i18n`), `src/network` free of `src/ui`, and `src/telemetry` as a leaf utility.
  2. **Acyclicity via Tarjan SCC:** Detects any strongly connected component with `> 1` file and blocks new dependency cycles.
  3. **Production file ceiling (`DEFAULT_MAX_FILE_LINES = 800` / `fileSizes`):** Caps new production `.ts`/`.tsx` files in `src/` and `server/` at 800 lines and ratchets grandfathered files downward.
  4. **Strict test file ceiling (`DEFAULT_MAX_TEST_FILE_LINES = 1500` / `testFileLines`):** Caps test files (`*.test.ts(x)`, `*.spec.ts(x)`) across `src/`, `server/`, `shared/`, `tests/`, and `e2e/` at 1,500 lines and fails CI if stale `testFileLines` baseline entries are not tightened when grandfathered suites shrink.
- **Zero internal-only exports (`scripts/check-internal-exports.mjs`):** Uses the TypeScript compiler API to verify every exported symbol in `src/` and `server/` has at least one external caller across the repo (`npm run check:exports`).
- **Biome GritQL catch guardrails (`biome.json`, `biome-plugins/`):** `no-untagged-bare-catch.grit` and `no-untagged-promise-catch.grit` run under `npm run check` (`biome check --error-on-warnings .`), rejecting untagged `catch {}` and parameterless `.catch(() => ...)` unless the first line of the block is `// benign-catch: <reason>` (otherwise callers must bind the error and call `reportDiagnostic(...)` or `logRelayDiagnostic(...)`).

## Consequences

### Positive

- Zero additional npm dependencies; scripts use the repository's installed `typescript` and `@biomejs/biome` packages directly.
- Architectural boundaries, acyclicity, export hygiene, file-size limits, and error-reporting discipline are enforced identically in `lint-staged` pre-commit hooks and the blocking `Lint Gate (All Checks)` CI job.
- One-way ratchets prevent regressions immediately while allowing existing grandfathered files, cycles, and edges to be paid down incrementally.

### Negative

- Custom AST analysis scripts (`check-architecture.mjs`, `check-internal-exports.mjs`) are maintained in-house and require unit tests (`tests/check-architecture.test.ts`, `tests/check-internal-exports.test.ts`) when TypeScript or GritQL syntax evolves.
- Grandfathered debt in `scripts/architecture-baseline.json` remains visible until refactored, and contributors shrinking grandfathered test files must update `testFileLines` in the same PR.

## Code References

- `scripts/check-architecture.mjs` — TS Compiler API layer matrix, Tarjan SCC cycle detector, 800-line production ceiling (`DEFAULT_MAX_FILE_LINES`), and 1,500-line test ceiling (`DEFAULT_MAX_TEST_FILE_LINES`)
- `scripts/architecture-baseline.json` — One-way ratchet baseline for `fileSizes`, `testFileLines`, `cycles`, and `layerViolations`
- `scripts/check-internal-exports.mjs` — Zero internal-only export checker for `src/` and `server/`
- `biome.json` — Biome configuration registering the custom GritQL catch plugins
- `biome-plugins/no-untagged-bare-catch.grit` — GritQL error rule for untagged bare `catch {}` blocks
- `biome-plugins/no-untagged-promise-catch.grit` — GritQL error rule for untagged parameterless `.catch(() => ...)` handlers
- `lint-staged.config.mjs` — Pre-commit wiring for `check:exports`, `check:arch`, and `check`
