# Architecture Decision Records (ADRs)

This directory records the foundational architectural decisions for **Namesis** — why key subsystems were designed the way they are, what alternatives were rejected, and what tradeoffs maintainers must preserve.

For current runtime topology, module boundaries, and verification commands, see [docs/ARCHITECTURE.md](../ARCHITECTURE.md).

## Index

| ID | Title | Status | Scope |
| --- | --- | --- | --- |
| [0001](./0001-hybrid-host-authoritative-multiplayer-transport.md) | Hybrid Host-Authoritative Multiplayer Transport | Accepted *(retroactive)* | `BroadcastChannel`, PeerJS WebRTC, and HTTPS/SSE/Redis relay |
| [0002](./0002-client-side-binary-country-datasets-and-offline-pwa.md) | Client-Side Binary Country Datasets & Offline PWA | Accepted *(retroactive)* | NFCB `.bin` datasets, sharded Brotli insights, Rolldown chunks, `VitePWA` |
| [0003](./0003-framework-free-typescript-tailwind-vite-spa.md) | Framework-Free TypeScript, Tailwind CSS v4 & Vite 8 SPA | Accepted *(retroactive)* | Zero-framework DOM UI, Tailwind CSS v4, Vite 8 / Rolldown |
| [0004](./0004-dual-runtime-typescript-and-shared-contracts.md) | Dual-Runtime TypeScript & Shared Contracts | Accepted *(retroactive)* | Root `bundler` vs. server `NodeNext` configs, alias-free `shared/` layer |
| [0005](./0005-automated-architecture-ratchet-and-error-guardrails.md) | Automated Architecture Ratchet & Error Guardrails | Accepted *(retroactive)* | TS Compiler API layer/cycle/size ratchets, export check, Biome GritQL plugins |
| [0006](./0006-declarative-monitoring-slsa-provenance-canary-deploy.md) | Declarative Monitoring, SLSA Provenance & Canary Deploy | Accepted *(retroactive)* | Cloud Monitoring sync, runbooks, SHA-256 + SLSA attestation, Cloud Run canary |

## Lifecycle Statuses

- **`Proposed`**: Under discussion in a pull request; not yet adopted.
- **`Accepted`**: Active architectural decision reflected in the codebase. Retroactive ADRs document decisions already shipped on `main`.
- **`Deprecated`**: Decision is no longer recommended for new code, though legacy usage may still exist during migration.
- **`Superseded`**: Replaced by a newer ADR (link to the superseding ADR in the status line).

## Authoring a New ADR

1. Copy [`0000-template.md`](./0000-template.md) to `NNNN-short-kebab-title.md` using the next sequential 4-digit number.
2. Fill in the Context, Decision Drivers, Considered Options, Decision Outcome, Positive/Negative Consequences, and exact repository Code References. Keep each ADR concise (~80–150 lines) so reviewers can scan it quickly.
3. Add a row to the [Index](#index) table in this file.
4. Run repository hygiene and lint checks (`node scripts/check-staged-hygiene.mjs` and `npm run check`) before opening your pull request.
