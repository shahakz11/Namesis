export default {
  "*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}": [
    "biome check --error-on-warnings --no-errors-on-unmatched",
  ],
  "*.{ts,tsx}": [() => "npm run typecheck", "vitest related --run --passWithNoTests"],
};
