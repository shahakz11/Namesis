export default {
  "*.{ts,tsx}": [() => "npm run typecheck", "vitest related --run --passWithNoTests"],
};
