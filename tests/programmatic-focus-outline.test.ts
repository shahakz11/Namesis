// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface CssRule {
  selectors: string[];
  body: string;
}

function extractBalancedAtRule(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match || match.index === undefined) {
    throw new Error(`Missing at-rule matching ${headerPattern} in src/styles/main.css`);
  }
  const openBraceIndex = css.indexOf("{", match.index);
  if (openBraceIndex === -1) {
    throw new Error(`Malformed at-rule matching ${headerPattern}`);
  }
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBraceIndex + 1, i);
      }
    }
  }
  throw new Error(`Unclosed at-rule matching ${headerPattern}`);
}

function parseRules(cssBlock: string): CssRule[] {
  const withoutComments = cssBlock.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of withoutComments.matchAll(rulePattern)) {
    const rawSelectors = match[1]?.trim() ?? "";
    const body = match[2]?.trim() ?? "";
    if (!rawSelectors || rawSelectors.startsWith("@")) continue;
    const selectors = rawSelectors
      .split(",")
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    rules.push({ selectors, body });
  }
  return rules;
}

function extractProperty(block: string, prop: string): string | null {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[;\\s])${escaped}:\\s*([^;]+);`).exec(block);
  return match?.[1]?.trim() ?? null;
}

describe("Programmatic focus-visible outline suppression in src/styles/main.css", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
  const baseLayer = extractBalancedAtRule(css, /@layer\s+base\b/);
  const baseRules = parseRules(baseLayer);

  it("preserves the global :focus-visible outline for interactive elements", () => {
    const globalFocusVisible = baseRules.find(
      (rule) => rule.selectors.length === 1 && rule.selectors[0] === ":focus-visible",
    );
    expect(globalFocusVisible, "Expected global :focus-visible rule in @layer base").toBeDefined();
    expect(extractProperty(globalFocusVisible!.body, "outline")?.toLowerCase()).toBe(
      "2px solid #fbbf24",
    );
    expect(extractProperty(globalFocusVisible!.body, "outline-offset")).toBe("2px");
  });

  it("suppresses :focus and :focus-visible outlines on non-interactive programmatic focus targets", () => {
    const expectedTargets = [
      'h1[tabindex="-1"]',
      'h2[tabindex="-1"]',
      'h3[tabindex="-1"]',
      '#main-content[tabindex="-1"]',
      '[data-programmatic-focus="true"]',
    ];

    const outlineNoneRules = baseRules.filter(
      (rule) => extractProperty(rule.body, "outline") === "none",
    );
    const suppressedSelectors = new Set(outlineNoneRules.flatMap((rule) => rule.selectors));

    for (const target of expectedTargets) {
      expect(
        suppressedSelectors.has(`${target}:focus`),
        `Expected ${target}:focus to suppress outline in @layer base`,
      ).toBe(true);
      expect(
        suppressedSelectors.has(`${target}:focus-visible`),
        `Expected ${target}:focus-visible to suppress outline in @layer base`,
      ).toBe(true);
    }
  });

  it("does not suppress :focus-visible on generic [tabindex='-1'] or [tabindex='0'] selectors", () => {
    const allRules = parseRules(css);
    const outlineNoneSelectors = allRules
      .filter((rule) => extractProperty(rule.body, "outline") === "none")
      .flatMap((rule) => rule.selectors);

    const forbiddenGenericSelectors = [
      '[tabindex="-1"]:focus',
      '[tabindex="-1"]:focus-visible',
      "[tabindex='-1']:focus",
      "[tabindex='-1']:focus-visible",
      '[tabindex="0"]:focus',
      '[tabindex="0"]:focus-visible',
      "[tabindex='0']:focus",
      "[tabindex='0']:focus-visible",
    ];

    for (const forbidden of forbiddenGenericSelectors) {
      expect(
        outlineNoneSelectors,
        `Generic selector ${forbidden} must not suppress focus outlines on roving-tabindex buttons or scrollable modal containers`,
      ).not.toContain(forbidden);
    }
  });
});
