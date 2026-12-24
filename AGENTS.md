# Agent & Contributor Guidelines

## Runtime Environment

- **Node.js:** Use **Node.js 22 LTS** (`>=22.12.0`), matching `.nvmrc`, `package.json` (`engines.node`), and `netlify.toml` (`NODE_VERSION = "22"`).
- Installed Netlify packages (`@netlify/functions` and `@netlify/blobs`) require Node.js `>=22.12.0`.

## Verification Commands

Run these checks locally before committing or opening a pull request:

```bash
# Install dependencies
npm ci

# Strict TypeScript typecheck
npm run typecheck

# Unit tests (Vitest)
npm test

# Production build (typecheck + Vite bundle)
npm run build
```
