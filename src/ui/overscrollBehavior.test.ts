// @vitest-environment node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function extractRuleBlock(css: string, selectorPattern: RegExp): string {
  const match = css.match(selectorPattern);
  expect(match).not.toBeNull();
  return match![0];
}

describe("Vertical overscroll pull-to-refresh protection", () => {
  it("disables vertical overscroll on html and body and contains modal scroll chaining in src/styles/main.css", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const htmlRule = extractRuleBlock(mainCss, /\bhtml\s*\{[\s\S]*?\}/);
    expect(htmlRule).toContain("overscroll-behavior-y: none;");
    expect(htmlRule).not.toMatch(/overscroll-behavior-x\s*:/);
    expect(htmlRule).not.toMatch(/overscroll-behavior\s*:/);

    const bodyRule = extractRuleBlock(mainCss, /\bbody\s*\{[\s\S]*?\}/);
    expect(bodyRule).toContain("overscroll-behavior-y: none;");
    expect(bodyRule).not.toMatch(/overscroll-behavior-x\s*:/);
    expect(bodyRule).not.toMatch(/overscroll-behavior\s*:/);

    const dialogBodyRule = extractRuleBlock(mainCss, /\.namesis-dialog-scroll-body\s*\{[\s\S]*?\}/);
    expect(dialogBodyRule).toContain("overscroll-behavior-y: contain;");
    expect(dialogBodyRule).not.toMatch(/overscroll-behavior-x\s*:/);
    expect(dialogBodyRule).not.toMatch(/overscroll-behavior\s*:/);

    expect(mainCss).not.toMatch(/overscroll-behavior-x\s*:/);
  });

  it("mirrors vertical overscroll protection on pre-paint :where(html) and :where(body) in index.html", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStyleMatch = indexHtml.match(/<style\s+id="namesis-boot-styles">([\s\S]*?)<\/style>/);
    const bootCss = bootStyleMatch?.[1] ?? "";
    expect(bootCss.length).toBeGreaterThan(0);

    const htmlRule = extractRuleBlock(bootCss, /:where\(html\)\s*\{[\s\S]*?\}/);
    expect(htmlRule).toContain("overscroll-behavior-y: none;");
    expect(htmlRule).not.toMatch(/overscroll-behavior-x\s*:/);
    expect(htmlRule).not.toMatch(/overscroll-behavior\s*:/);

    const bodyRule = extractRuleBlock(bootCss, /:where\(body\)\s*\{[\s\S]*?\}/);
    expect(bodyRule).toContain("overscroll-behavior-y: none;");
    expect(bodyRule).not.toMatch(/overscroll-behavior-x\s*:/);
    expect(bodyRule).not.toMatch(/overscroll-behavior\s*:/);

    expect(bootCss).not.toMatch(/overscroll-behavior-x\s*:/);
  });
});
