import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyChallengeResult, DailyChallengeStorage } from "@/network/storage/dailyHistory";
import { openDailyHubModal, openDailySummaryModal, openHostShortcutsModal } from "@/ui/modals";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

const WCAG_AA_NORMAL_TEXT_RATIO = 4.5;
const SLATE_950_75: Rgba = [2, 6, 23, 0.75];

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

function extractCssVar(css: string, varName: string): Rgba {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}:\\s*([^;]+);`).exec(css);
  if (!match?.[1]) {
    throw new Error(`Missing CSS custom property ${varName} in src/styles/main.css`);
  }
  return parseColor(match[1]);
}

function extractGradientStops(css: string, className: string): [Rgba, Rgba] {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockMatch = new RegExp(`\\.${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!blockMatch?.[1]) {
    throw new Error(`Missing .${className} rule in src/styles/main.css`);
  }
  const rgbaMatches = Array.from(blockMatch[1].matchAll(/rgba\([^)]+\)/g));
  if (rgbaMatches.length < 2 || !rgbaMatches[0] || !rgbaMatches[1]) {
    throw new Error(`Expected two rgba() gradient stops in .${className}`);
  }
  return [parseColor(rgbaMatches[0][0]), parseColor(rgbaMatches[1][0])];
}

function extractSingleColorFromBlock(css: string, selectorPattern: RegExp, prop: string): Rgba {
  const blockMatch = selectorPattern.exec(css);
  if (!blockMatch?.[1]) {
    throw new Error(`Missing selector block matching ${selectorPattern}`);
  }
  const propMatch = new RegExp(`${prop}:\\s*([^;]+);`).exec(blockMatch[1]);
  if (!propMatch?.[1]) {
    throw new Error(`Missing ${prop} in selector block ${selectorPattern}`);
  }
  return parseColor(propMatch[1]);
}

describe("Modal muted contrast tokens and WCAG 2.2 SC 1.4.3 guardrails", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("ensures every shared muted token pair meets >= 4.5:1 across .namesis-dialog-surface and .glass-card-highlight stops", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const bodyBg = extractSingleColorFromBlock(css, /\bbody\s*\{([^}]*)\}/, "background-color");
    const backdrop = extractSingleColorFromBlock(
      css,
      /dialog::backdrop\s*\{([^}]*)\}/,
      "background",
    );
    const baseBackdropRgb = blendOver(backdrop, [bodyBg[0], bodyBg[1], bodyBg[2]]);

    const [dialogSurfaceStart, dialogSurfaceEnd] = extractGradientStops(
      css,
      "namesis-dialog-surface",
    );
    const [glassHighlightStart, glassHighlightEnd] = extractGradientStops(
      css,
      "glass-card-highlight",
    );

    const dialogSurfaces: ReadonlyArray<{ name: string; rgb: Rgb }> = [
      { name: ".namesis-dialog-surface (0%)", rgb: blendOver(dialogSurfaceStart, baseBackdropRgb) },
      { name: ".namesis-dialog-surface (100%)", rgb: blendOver(dialogSurfaceEnd, baseBackdropRgb) },
      { name: ".glass-card-highlight (0%)", rgb: blendOver(glassHighlightStart, baseBackdropRgb) },
      { name: ".glass-card-highlight (100%)", rgb: blendOver(glassHighlightEnd, baseBackdropRgb) },
    ];

    const mutedText = extractCssVar(css, "--namesis-muted-text");
    const mutedTextStrong = extractCssVar(css, "--namesis-muted-text-strong");
    const mutedAmber = extractCssVar(css, "--namesis-muted-accent-amber");
    const mutedAmberHover = extractCssVar(css, "--namesis-muted-accent-amber-hover");
    const mutedSurface = extractCssVar(css, "--namesis-muted-surface");
    const mutedSurfaceHover = extractCssVar(css, "--namesis-muted-surface-hover");
    const mutedKbdSurface = extractCssVar(css, "--namesis-muted-kbd-surface");
    const mutedKbdText = extractCssVar(css, "--namesis-muted-kbd-text");
    const mutedBadgeSurface = extractCssVar(css, "--namesis-muted-badge-surface");
    const mutedBadgeText = extractCssVar(css, "--namesis-muted-badge-text");

    const tokenPairs: ReadonlyArray<{
      label: string;
      fg: Rgba;
      overlays: readonly Rgba[];
    }> = [
      { label: "Daily Hub dimmed day number (default)", fg: mutedText, overlays: [mutedSurface] },
      {
        label: "Daily Hub dimmed day number (hover)",
        fg: mutedTextStrong,
        overlays: [mutedSurfaceHover],
      },
      { label: "Daily Hub dimmed Today label (default)", fg: mutedAmber, overlays: [mutedSurface] },
      {
        label: "Daily Hub dimmed Today label (hover)",
        fg: mutedAmberHover,
        overlays: [mutedSurfaceHover],
      },
      {
        label: "Daily Summary noSubmission / zeroPoints on bg-slate-950/75",
        fg: mutedText,
        overlays: [SLATE_950_75],
      },
      {
        label: "Host Shortcuts disabled row description",
        fg: mutedText,
        overlays: [mutedSurface],
      },
      {
        label: "Host Shortcuts disabled <kbd> badge",
        fg: mutedKbdText,
        overlays: [mutedSurface, mutedKbdSurface],
      },
      {
        label: "Host Shortcuts Off badge",
        fg: mutedBadgeText,
        overlays: [mutedSurface, mutedBadgeSurface],
      },
    ];

    for (const pair of tokenPairs) {
      const fgRgb: Rgb = [pair.fg[0], pair.fg[1], pair.fg[2]];
      for (const surface of dialogSurfaces) {
        const effectiveBg = pair.overlays.reduce<Rgb>(
          (bg, overlay) => blendOver(overlay, bg),
          surface.rgb,
        );
        const ratio = contrastRatio(fgRgb, effectiveBg);
        expect(
          ratio,
          `${pair.label} on ${surface.name} had contrast ${ratio.toFixed(2)}:1 (< ${WCAG_AA_NORMAL_TEXT_RATIO}:1)`,
        ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);
      }
    }
  });

  it("renders Daily Hub Unplayed filter with shared muted tile/text classes and zero opacity-* dimming on active completed buttons", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const storage: DailyChallengeStorage = {
      version: 1,
      currentStreak: 2,
      bestStreak: 2,
      lastCompletedDateKey: "2026-05-12",
      streakFreezes: 0,
      streakFreezeProgress: 0,
      frozenDateKeys: [],
      updatedAt: Date.parse("2026-05-12T12:00:00Z"),
      history: {
        "2026-05-10": {
          dateKey: "2026-05-10",
          puzzleNumber: 40,
          score: 320,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
          completedAt: Date.parse("2026-05-10T12:00:00Z"),
        },
        "2026-05-12": {
          dateKey: "2026-05-12",
          puzzleNumber: 42,
          score: 420,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
          completedAt: Date.parse("2026-05-12T12:00:00Z"),
        },
      },
    };

    const handle = openDailyHubModal(container, {
      country: "IL",
      todayDateKey: "2026-05-12",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const toggleBtn = handle.element.querySelector<HTMLButtonElement>(
      "#daily-archive-unplayed-toggle",
    );
    expect(toggleBtn).not.toBeNull();
    toggleBtn?.click();

    const dimmedButtons = Array.from(
      handle.element.querySelectorAll<HTMLButtonElement>('button[data-archive-dimmed="true"]'),
    );
    expect(dimmedButtons.length).toBeGreaterThanOrEqual(2);

    for (const btn of dimmedButtons) {
      expect(btn.disabled).toBe(false);
      expect(btn.className).toContain("namesis-muted-tile");
      expect(btn.className).not.toMatch(/\bopacity-/);
      const dayNumber = btn.querySelector("span");
      expect(dayNumber?.className).toContain("namesis-muted-tile-number");
      expect(dayNumber?.className).not.toMatch(/\bopacity-/);
    }

    const todayBtn = handle.element.querySelector<HTMLButtonElement>(
      'button[data-date-key="2026-05-12"]',
    );
    expect(todayBtn?.dataset["archiveDimmed"]).toBe("true");
    expect(todayBtn?.querySelector(".namesis-muted-tile-today-label")).not.toBeNull();

    handle.close();
  });

  it("renders Daily Summary noSubmission and zeroPoints spans with namesis-muted-text instead of text-slate-500", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const result: DailyChallengeResult = {
      dateKey: "2026-05-12",
      puzzleNumber: 42,
      score: 120,
      rank: 3,
      rounds: ["legendary", "miss", "miss", "miss", "miss"],
      roundDetails: [
        {
          constraintId: "starts_with_a",
          submittedName: "Aurelia",
          canonicalName: "Aurelia",
          status: "valid",
          outcome: "legendary",
          points: 120,
          count: 42,
        },
        {
          constraintId: "starts_with_m",
          submittedName: "",
          canonicalName: "",
          status: "no_submission",
          outcome: "miss",
          points: 0,
          count: 0,
        },
      ],
      completedAt: Date.parse("2026-05-12T12:00:00Z"),
    };

    const handle = openDailySummaryModal(container, {
      result,
      currentStreak: 1,
      bestStreak: 1,
      shareUrl: "https://namesis.netlify.app/?daily=2026-05-12&country=US&lang=en",
      country: "US",
      locale: "en",
      onNotify: vi.fn(),
    });

    const toggleBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-daily-modal-review-toggle",
    );
    toggleBtn?.click();

    const missedRow = handle.element.querySelector<HTMLLIElement>(
      '#daily-modal-review-list > li[data-daily-review-status="no_submission"]',
    );
    expect(missedRow).not.toBeNull();
    expect(missedRow?.className).not.toMatch(/\bopacity-/);

    const mutedSpans = Array.from(
      missedRow?.querySelectorAll<HTMLSpanElement>(".namesis-muted-text") ?? [],
    );
    expect(mutedSpans).toHaveLength(2);
    for (const span of mutedSpans) {
      expect(span.className).not.toContain("text-slate-500");
      expect(span.className).not.toMatch(/\bopacity-/);
    }

    handle.close();
  });

  it("renders Host Shortcuts disabled rows with shared muted classes and zero opacity-* dimming", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = openHostShortcutsModal(container, {
      isHost: true,
      isSoloSession: false,
      showFullscreenShortcut: true,
      singleKeyShortcutsEnabled: false,
    });

    const disabledRows = Array.from(
      handle.element.querySelectorAll<HTMLLIElement>(
        '#host-shortcuts-list > li[data-shortcut-disabled="true"]',
      ),
    );
    expect(disabledRows.length).toBeGreaterThanOrEqual(3);

    for (const row of disabledRows) {
      expect(row.className).toContain("namesis-muted-row");
      expect(row.className).not.toMatch(/\bopacity-/);

      const kbd = row.querySelector("kbd");
      expect(kbd?.className).toContain("namesis-muted-kbd");
      expect(kbd?.className).not.toMatch(/\bopacity-/);

      const desc = row.querySelector(":scope > span");
      expect(desc?.className).toContain("namesis-muted-row-desc");
      expect(desc?.className).not.toMatch(/\bopacity-/);

      const offBadge = row.querySelector<HTMLElement>('[data-shortcut-off-badge="true"]');
      expect(offBadge?.hidden).toBe(false);
      expect(offBadge?.className).toContain("namesis-muted-badge");
      expect(offBadge?.className).not.toMatch(/\bopacity-/);
    }

    // Re-enabling single-key shortcuts removes muted classes and hides Off badges
    const switchBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-toggle-single-key-shortcuts",
    );
    switchBtn?.click();
    expect(
      handle.element.querySelectorAll('#host-shortcuts-list > li[data-shortcut-disabled="true"]'),
    ).toHaveLength(0);
    for (const row of handle.element.querySelectorAll<HTMLLIElement>("#host-shortcuts-list > li")) {
      expect(row.className).not.toContain("namesis-muted-row");
      expect(row.className).not.toMatch(/\bopacity-/);
    }

    handle.close();
  });
});
