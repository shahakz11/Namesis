export default {
  "*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}": [
    "biome check --error-on-warnings --no-errors-on-unmatched",
  ],
  "*.{ts,tsx}": [() => "npm run typecheck", "vitest related --run --passWithNoTests"],
  "scripts/*.mjs": ["vitest related --run --passWithNoTests"],
  "scripts/*.d.mts": [() => "npm run typecheck"],
  "{src/**/*.{ts,tsx},server/**/*.{ts,tsx},scripts/check-internal-exports.mjs}": [
    () => "npm run check:exports",
  ],
};
