## Summary

<!-- Describe what this PR changes and why. -->

## Related Issue

<!-- Link any related issue, e.g., Closes #123 or N/A. -->

## Local Verification

Please verify your changes locally before opening or marking this PR ready for review (see `CONTRIBUTING.md` for full CI parity details):

- [ ] `npm run typecheck`
- [ ] `npm run check:exports`
- [ ] `npm run check:arch`
- [ ] `npm run check`
- [ ] `npm test` / `npm run test:coverage`
- [ ] `npm run build && npm run smoke:server`
- [ ] `npm run test:e2e` (required when UI or server flows change)
- [ ] `pre-commit run --all-files` (or `node scripts/check-staged-hygiene.mjs`)

## Visual Snapshots

- [ ] No visual snapshot updates needed
- [ ] Updated Playwright visual snapshots with `npm run test:e2e:update-snapshots` and reviewed the diffs

## Auto-Merge Notice

> **Note:** Non-draft PRs from branches in this repository have **GitHub auto-merge enabled automatically** once opened or marked ready for review (`.github/workflows/auto-merge-prs.yml`). Once all four required checks (`CI Gate (All Tests & Builds)`, `Lint Gate (All Checks)`, `Deploy PR Verification Gate`, and `npm Audit`) pass and review threads are resolved, the PR will merge automatically.
>
> If this PR is **not** ready to merge automatically, open it as a **Draft** or add the **`no-auto-merge`** or **`do-not-merge`** label.
