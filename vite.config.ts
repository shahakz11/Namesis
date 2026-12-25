import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "/",
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("src/data/namesDb")) {
            return "names-db";
          }
          if (id.includes("node_modules/peerjs")) {
            return "peerjs";
          }
          if (id.includes("node_modules/qrcode") || id.includes("node_modules/canvas-confetti")) {
            return "party-fx";
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts", "netlify/**/*.test.ts"],
  },
});
