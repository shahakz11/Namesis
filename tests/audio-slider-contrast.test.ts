// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

const WCAG_NON_TEXT_CONTRAST_RATIO = 3.0;

function parseColor(raw: string): Rgba {
  const value = raw.trim();
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(value);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
      1,
    ];
  }
  const rgbaMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(value);
  if (rgbaMatch?.[1] && rgbaMatch[2] && rgbaMatch[3]) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
    ];
  }
  throw new Error(`Unsupported color token format: ${raw}`);
}

function blendOver(fg: Rgba, bg: Rgb): Rgb {
  const [r, g, b, a] = fg;
  return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
}

function srgbChannelToLinear(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: Rgb): number {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match?.[1]) {
    throw new Error(`Missing CSS rule block for ${selector} in src/styles/main.css`);
  }
  return match[1];
}

function extractProperty(block: string, prop: string, context: string): string {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[;\\s])${escaped}:\\s*([^;]+);`).exec(block);
  if (!match?.[1]) {
    throw new Error(`Missing ${prop} declaration in ${context}`);
  }
  return match[1].trim();
}

function extractBorderColor(block: string, context: string): Rgba {
  const borderValue = extractProperty(block, "border", context);
  const colorMatch = /(#[0-9a-f]{6}|rgba?\([^)]+\))\s*$/i.exec(borderValue);
  if (!colorMatch?.[1]) {
    throw new Error(`Could not parse border color from "${borderValue}" in ${context}`);
  }
  return parseColor(colorMatch[1]);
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

describe("Audio slider track WCAG 2.2 SC 1.4.11 non-text contrast & forced-colors guardrails", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

  it("ensures WebKit and Firefox slider track fill and border meet >= 3.0:1 against composited .namesis-audio-popover surfaces", () => {
    const bodyBlock = extractBlock(css, "body");
    const bodyBg = parseColor(extractProperty(bodyBlock, "background-color", "body"));

    const bodyBeforeBlock = extractBlock(css, "body::before");
    const linearGradientMatch = /linear-gradient\(([^)]+)\)/.exec(bodyBeforeBlock);
    if (!linearGradientMatch?.[1]) {
      throw new Error("Missing linear-gradient stops in body::before");
    }
    const gradientStopHexes = Array.from(linearGradientMatch[1].matchAll(/#[0-9a-f]{6}/gi)).map(
      (m) => m[0],
    );
    expect(gradientStopHexes.length).toBeGreaterThanOrEqual(3);

    const popoverBlock = extractBlock(css, ".namesis-audio-popover");
    const popoverBg = parseColor(
      extractProperty(popoverBlock, "background", ".namesis-audio-popover"),
    );

    const backdrops: ReadonlyArray<{ name: string; rgb: Rgb }> = [
      { name: "body background", rgb: [bodyBg[0], bodyBg[1], bodyBg[2]] },
      ...gradientStopHexes.map((hex) => {
        const parsed = parseColor(hex);
        return { name: `body::before stop ${hex}`, rgb: [parsed[0], parsed[1], parsed[2]] as Rgb };
      }),
    ];

    const compositedPopoverSurfaces = backdrops.map((backdrop) => ({
      name: `.namesis-audio-popover over ${backdrop.name}`,
      rgb: blendOver(popoverBg, backdrop.rgb),
    }));

    const trackSelectors = [
      ".namesis-audio-slider::-webkit-slider-runnable-track",
      ".namesis-audio-slider::-moz-range-track",
    ] as const;

    for (const selector of trackSelectors) {
      const block = extractBlock(css, selector);
      const trackFill = parseColor(extractProperty(block, "background", selector));
      const trackBorder = extractBorderColor(block, selector);

      expect(trackFill[3], `${selector} fill should be opaque to prevent backdrop bleed`).toBe(1);
      expect(trackBorder[3], `${selector} border should be opaque to prevent backdrop bleed`).toBe(
        1,
      );

      for (const surface of compositedPopoverSurfaces) {
        const effectiveFill = blendOver(trackFill, surface.rgb);
        const fillRatio = contrastRatio(effectiveFill, surface.rgb);
        expect(
          fillRatio,
          `${selector} fill on ${surface.name} had contrast ${fillRatio.toFixed(2)}:1 (< ${WCAG_NON_TEXT_CONTRAST_RATIO}:1)`,
        ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);

        const effectiveBorder = blendOver(trackBorder, surface.rgb);
        const borderRatio = contrastRatio(effectiveBorder, surface.rgb);
        expect(
          borderRatio,
          `${selector} border on ${surface.name} had contrast ${borderRatio.toFixed(2)}:1 (< ${WCAG_NON_TEXT_CONTRAST_RATIO}:1)`,
        ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);
      }
    }
  });

  it("keeps the #fbbf24 thumb and its border at >= 3.0:1 against both track fills and popover surfaces", () => {
    const bodyBlock = extractBlock(css, "body");
    const bodyBg = parseColor(extractProperty(bodyBlock, "background-color", "body"));
    const popoverBlock = extractBlock(css, ".namesis-audio-popover");
    const popoverBg = parseColor(
      extractProperty(popoverBlock, "background", ".namesis-audio-popover"),
    );
    const compositedPopover = blendOver(popoverBg, [bodyBg[0], bodyBg[1], bodyBg[2]]);

    const pairs = [
      {
        track: ".namesis-audio-slider::-webkit-slider-runnable-track",
        thumb: ".namesis-audio-slider::-webkit-slider-thumb",
      },
      {
        track: ".namesis-audio-slider::-moz-range-track",
        thumb: ".namesis-audio-slider::-moz-range-thumb",
      },
    ] as const;

    for (const { track, thumb } of pairs) {
      const trackBlock = extractBlock(css, track);
      const trackFill = parseColor(extractProperty(trackBlock, "background", track));
      const trackFillRgb = blendOver(trackFill, compositedPopover);

      const thumbBlock = extractBlock(css, thumb);
      const thumbBgRaw = extractProperty(thumbBlock, "background", thumb);
      expect(thumbBgRaw.toLowerCase()).toBe("#fbbf24");
      const thumbFill = parseColor(thumbBgRaw);
      const thumbFillRgb: Rgb = [thumbFill[0], thumbFill[1], thumbFill[2]];
      const thumbBorder = extractBorderColor(thumbBlock, thumb);
      const thumbBorderRgb: Rgb = [thumbBorder[0], thumbBorder[1], thumbBorder[2]];

      const thumbVsTrack = contrastRatio(thumbFillRgb, trackFillRgb);
      expect(
        thumbVsTrack,
        `${thumb} fill against ${track} fill had contrast ${thumbVsTrack.toFixed(2)}:1 (< ${WCAG_NON_TEXT_CONTRAST_RATIO}:1)`,
      ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);

      const thumbVsPopover = contrastRatio(thumbFillRgb, compositedPopover);
      expect(
        thumbVsPopover,
        `${thumb} fill against .namesis-audio-popover had contrast ${thumbVsPopover.toFixed(2)}:1 (< ${WCAG_NON_TEXT_CONTRAST_RATIO}:1)`,
      ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);

      const thumbBorderVsTrack = contrastRatio(thumbBorderRgb, trackFillRgb);
      expect(
        thumbBorderVsTrack,
        `${thumb} border against ${track} fill had contrast ${thumbBorderVsTrack.toFixed(2)}:1 (< ${WCAG_NON_TEXT_CONTRAST_RATIO}:1)`,
      ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);
    }
  });

  it("provides separate forced-colors system color rules for WebKit and Firefox tracks and thumbs while preserving focus-visible", () => {
    const forcedColorsBlock = extractBalancedAtRule(
      css,
      /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/,
    );

    for (const trackSelector of [
      ".namesis-audio-slider::-webkit-slider-runnable-track",
      ".namesis-audio-slider::-moz-range-track",
    ]) {
      const block = extractBlock(forcedColorsBlock, trackSelector);
      expect(extractProperty(block, "background", `${trackSelector} (forced-colors)`)).toBe(
        "Canvas",
      );
      expect(extractProperty(block, "border", `${trackSelector} (forced-colors)`)).toBe(
        "1px solid CanvasText",
      );
    }

    for (const thumbSelector of [
      ".namesis-audio-slider::-webkit-slider-thumb",
      ".namesis-audio-slider::-moz-range-thumb",
    ]) {
      const block = extractBlock(forcedColorsBlock, thumbSelector);
      expect(extractProperty(block, "background", `${thumbSelector} (forced-colors)`)).toBe(
        "Highlight",
      );
      expect(extractProperty(block, "border", `${thumbSelector} (forced-colors)`)).toBe(
        "2px solid CanvasText",
      );
    }

    const focusVisibleBlock = extractBlock(css, ".namesis-audio-slider:focus-visible");
    expect(
      extractProperty(focusVisibleBlock, "outline", ".namesis-audio-slider:focus-visible"),
    ).toBe("2px solid #fbbf24");
  });
});
