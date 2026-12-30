// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CANONICAL_ORIGIN } from "../src/config/site.ts";
import { transformCanonicalOriginHtml } from "../vite.config.ts";

const INDEX_HTML_PATH = resolve(import.meta.dirname, "..", "index.html");

function extractJsonLd(html: string): Record<string, unknown> {
  const match = html.match(
    /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  expect(match?.[1]).toBeDefined();
  return JSON.parse(match?.[1] ?? "{}") as Record<string, unknown>;
}

describe("canonical origin HTML transform", () => {
  const originalEnv = process.env["VITE_CANONICAL_ORIGIN"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["VITE_CANONICAL_ORIGIN"];
    } else {
      process.env["VITE_CANONICAL_ORIGIN"] = originalEnv;
    }
  });

  it("rewrites canonical, hreflang, OpenGraph, Twitter, and JSON-LD URLs to a custom origin while preserving /og-image.jpg", () => {
    const sourceHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    const transformed = transformCanonicalOriginHtml(sourceHtml, "https://namesis.app");

    expect(transformed).toContain('<link rel="canonical" href="https://namesis.app/" />');
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="he-IL" href="https://namesis.app/" />',
    );
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="en" href="https://namesis.app/?lang=en" />',
    );
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="x-default" href="https://namesis.app/" />',
    );
    expect(transformed).toContain('<meta property="og:url" content="https://namesis.app/" />');
    expect(transformed).toContain(
      '<meta property="og:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain(
      '<meta property="og:image:secure_url" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain('<meta property="og:image:type" content="image/jpeg" />');
    expect(transformed).toContain(
      '<meta name="twitter:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain('name="twitter:image:alt"');
    expect(transformed).not.toContain("namesis.netlify.app");
    expect(transformed).not.toContain("og-image.png");

    const jsonLd = extractJsonLd(transformed);
    expect(jsonLd["url"]).toBe("https://namesis.app/");
    expect(jsonLd["image"]).toBe("https://namesis.app/og-image.jpg");
    expect(jsonLd["name"]).toBe("Namesis");
    expect(jsonLd["applicationCategory"]).toBe("Game");
  });

  it("falls back to DEFAULT_CANONICAL_ORIGIN on invalid origin and injects missing canonical/og:url tags", () => {
    const minimalHtml = "<!DOCTYPE html><html><head><title>Test</title></head><body></body></html>";
    const transformed = transformCanonicalOriginHtml(minimalHtml, "javascript:alert(1)");

    expect(transformed).toContain(`<link rel="canonical" href="${DEFAULT_CANONICAL_ORIGIN}/" />`);
    expect(transformed).toContain(
      `<meta property="og:url" content="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(transformed).toContain(
      `<meta property="og:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(transformed).toContain(
      `<meta property="og:image:secure_url" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(transformed).toContain(
      `<meta name="twitter:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
  });

  it("emits consistent canonical metadata in Vite production builds for default and custom VITE_CANONICAL_ORIGIN", async () => {
    const runBuild = async (origin?: string) => {
      if (origin === undefined) {
        delete process.env["VITE_CANONICAL_ORIGIN"];
      } else {
        process.env["VITE_CANONICAL_ORIGIN"] = origin;
      }

      const result = await build({
        logLevel: "silent",
        build: { write: false },
      });

      const outputs = Array.isArray(result)
        ? result.flatMap((item) => ("output" in item ? item.output : []))
        : "output" in result
          ? result.output
          : [];

      const htmlAsset = outputs.find(
        (item) => item.type === "asset" && item.fileName === "index.html",
      );
      expect(htmlAsset).toBeDefined();
      const html = htmlAsset && htmlAsset.type === "asset" ? String(htmlAsset.source) : "";
      const jsCode = outputs
        .filter((item) => item.type === "chunk")
        .map((chunk) => chunk.code)
        .join("\n");

      return { html, jsCode };
    };

    const defaultBuild = await runBuild(undefined);
    expect(defaultBuild.html).toContain(
      `<link rel="canonical" href="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:url" content="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:image:secure_url" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta name="twitter:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(extractJsonLd(defaultBuild.html)["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
    expect(extractJsonLd(defaultBuild.html)["image"]).toBe(
      `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
    );
    expect(defaultBuild.jsCode).toContain(DEFAULT_CANONICAL_ORIGIN);

    const customBuild = await runBuild("https://namesis.app");
    expect(customBuild.html).toContain('<link rel="canonical" href="https://namesis.app/" />');
    expect(customBuild.html).toContain('<meta property="og:url" content="https://namesis.app/" />');
    expect(customBuild.html).toContain(
      '<meta property="og:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).toContain(
      '<meta property="og:image:secure_url" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).toContain(
      '<meta name="twitter:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).not.toContain("namesis.netlify.app");
    expect(extractJsonLd(customBuild.html)["url"]).toBe("https://namesis.app/");
    expect(extractJsonLd(customBuild.html)["image"]).toBe("https://namesis.app/og-image.jpg");
    expect(customBuild.jsCode).toContain("https://namesis.app");
  }, 60_000);
});
