import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SoundController } from "@/audio";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import type { Player, RoomState } from "@/types";
import { createInputScreen } from "@/ui/screens/input";
import { createAudioPopover } from "@/ui/shell/audioPopover";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

const WCAG_AA_NORMAL_TEXT_RATIO = 4.5;
const WCAG_NON_TEXT_CONTRAST_RATIO = 3.0;

// Tailwind v4 palette colors used by #inp-guess and #btn-submit-guess
const SLATE_400: Rgb = [148, 163, 184]; // #94a3b8 (input::placeholder var(--color-slate-400))
const SLATE_300: Rgb = [203, 213, 225]; // #cbd5e1 (blocked #btn-submit-guess text-slate-300)
const WHITE: Rgb = [255, 255, 255]; // #ffffff (ready #btn-submit-guess text-white)
const SLATE_950_85: Rgba = [2, 6, 23, 0.85]; // #inp-guess bg-slate-950/85
const SLATE_800_80: Rgba = [30, 41, 59, 0.8]; // blocked #btn-submit-guess bg-slate-800/80
const INDIGO_600: Rgb = [79, 70, 229]; // #4f46e5 (ready button accent)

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

function makeMockSoundController(): SoundController {
  let muted = false;
  let musicVol = 0.35;
  let sfxVol = 0.8;
  return {
    unlock: vi.fn(),
    isMuted: () => muted,
    setMuted: (next: boolean) => {
      muted = next;
    },
    getMusicVolume: () => musicVol,
    setMusicVolume: (next: number) => {
      musicVol = next;
    },
    getSfxVolume: () => sfxVol,
    setSfxVolume: (next: number) => {
      sfxVol = next;
    },
    playCue: vi.fn(),
    startMusic: vi.fn(),
    stopMusic: vi.fn(),
    dispose: vi.fn(),
  } as unknown as SoundController;
}

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeAwayInputRoom(): RoomState {
  const room = createRoomState("AFK45", { hostPlays: true });
  room.phase = "input";
  room.round = 3;
  room.constraint = "none";
  room.roundRemainingMs = 22_000;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    host_AFK45: makePlayer({ id: "host_AFK45", nickname: "Maya", isHost: true, score: 300 }),
    p_dan: makePlayer({
      id: "p_dan",
      nickname: "Dan",
      score: 420,
      consecutiveMissedRounds: 2,
      isAfkBenched: true,
    }),
  };
  room.submittedPlayerIds = ["host_AFK45"];
  return room;
}

describe("Active muted control contrast tokens & WCAG 2.2 SC 1.4.3 guardrails", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

  beforeEach(async () => {
    document.body.innerHTML = '<div id="sr-announcer" aria-live="polite"></div>';
    await setLocale("en", { includeDeferred: true });
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he", { includeDeferred: true });
    vi.restoreAllMocks();
  });

  it("ensures muted audio popover row tokens meet >= 4.5:1 text contrast and >= 3.0:1 slider non-text contrast on opaque surfaces", () => {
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

    const popoverBlock = extractBlock(css, ".namesis-audio-popover");
    const popoverBg = parseColor(
      extractProperty(popoverBlock, "background", ".namesis-audio-popover"),
    );

    const mutedControlSurface = extractCssVar(css, "--namesis-muted-control-surface");
    const mutedText = extractCssVar(css, "--namesis-muted-text");
    const mutedTextStrong = extractCssVar(css, "--namesis-muted-text-strong");

    // Must be an explicit opaque dark surface (WCAG Failure F24 guardrail)
    expect(mutedControlSurface[3]).toBe(1);

    const backdrops: ReadonlyArray<{ name: string; rgb: Rgb }> = [
      { name: "body background", rgb: [bodyBg[0], bodyBg[1], bodyBg[2]] },
      ...gradientStopHexes.map((hex) => {
        const parsed = parseColor(hex);
        return { name: `body::before stop ${hex}`, rgb: [parsed[0], parsed[1], parsed[2]] as Rgb };
      }),
    ];

    const mutedTextRgb: Rgb = [mutedText[0], mutedText[1], mutedText[2]];
    const mutedTextStrongRgb: Rgb = [mutedTextStrong[0], mutedTextStrong[1], mutedTextStrong[2]];

    for (const backdrop of backdrops) {
      const popoverSurface = blendOver(popoverBg, backdrop.rgb);
      const rowSurface = blendOver(mutedControlSurface, popoverSurface);

      // Labels and percentages (--namesis-muted-text-strong) on muted row & popover
      const strongOnRow = contrastRatio(mutedTextStrongRgb, rowSurface);
      expect(
        strongOnRow,
        `Muted audio label/pct on row over ${backdrop.name} had ${strongOnRow.toFixed(2)}:1 (< 4.5:1)`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

      const strongOnPopover = contrastRatio(mutedTextStrongRgb, popoverSurface);
      expect(strongOnPopover).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

      // Hint text (--namesis-muted-text) on muted row & popover
      const hintOnRow = contrastRatio(mutedTextRgb, rowSurface);
      expect(
        hintOnRow,
        `Muted audio hint on row over ${backdrop.name} had ${hintOnRow.toFixed(2)}:1 (< 4.5:1)`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

      const hintOnPopover = contrastRatio(mutedTextRgb, popoverSurface);
      expect(hintOnPopover).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

      // Slider track and muted thumb non-text contrast against muted row surface
      for (const trackSelector of [
        ".namesis-audio-slider::-webkit-slider-runnable-track",
        ".namesis-audio-slider::-moz-range-track",
      ]) {
        const trackBlock = extractBlock(css, trackSelector);
        const trackFill = parseColor(extractProperty(trackBlock, "background", trackSelector));
        const trackRatio = contrastRatio(blendOver(trackFill, rowSurface), rowSurface);
        expect(
          trackRatio,
          `${trackSelector} on muted row surface had ${trackRatio.toFixed(2)}:1 (< 3.0:1)`,
        ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);
      }

      for (const thumbSelector of [
        '.namesis-audio-popover[data-muted="true"] .namesis-audio-slider::-webkit-slider-thumb',
        '.namesis-audio-popover[data-muted="true"] .namesis-audio-slider::-moz-range-thumb',
      ]) {
        const thumbBlock = extractBlock(css, thumbSelector);
        const thumbFill = parseColor(extractProperty(thumbBlock, "background", thumbSelector));
        const thumbRatio = contrastRatio([thumbFill[0], thumbFill[1], thumbFill[2]], rowSurface);
        expect(
          thumbRatio,
          `${thumbSelector} on muted row surface had ${thumbRatio.toFixed(2)}:1 (< 3.0:1)`,
        ).toBeGreaterThanOrEqual(WCAG_NON_TEXT_CONTRAST_RATIO);
      }
    }
  });

  it("ensures auto-benched #guess-card-slot muted card surface keeps #inp-guess placeholder and #btn-submit-guess >= 4.5:1", () => {
    const mutedCardSurface = extractCssVar(css, "--namesis-muted-card-surface");
    expect(mutedCardSurface[3]).toBe(1);

    const cardRgb: Rgb = [mutedCardSurface[0], mutedCardSurface[1], mutedCardSurface[2]];

    // #inp-guess uses bg-slate-950/85 over .glass-card with placeholder color var(--color-slate-400) at opacity 1
    const inputBg = blendOver(SLATE_950_85, cardRgb);
    const placeholderRatio = contrastRatio(SLATE_400, inputBg);
    expect(
      placeholderRatio,
      `#inp-guess::placeholder on muted card had ${placeholderRatio.toFixed(2)}:1 (< 4.5:1)`,
    ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

    // #btn-submit-guess (blocked state: text-slate-300 on bg-slate-800/80 over muted card)
    const blockedBtnBg = blendOver(SLATE_800_80, cardRgb);
    const blockedBtnRatio = contrastRatio(SLATE_300, blockedBtnBg);
    expect(
      blockedBtnRatio,
      `#btn-submit-guess (blocked) on muted card had ${blockedBtnRatio.toFixed(2)}:1 (< 4.5:1)`,
    ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);

    // #btn-submit-guess (ready state: white text on indigo accent)
    const readyBtnRatio = contrastRatio(WHITE, INDIGO_600);
    expect(readyBtnRatio).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);
  });

  it("renders muted #audio-popover rows with shared muted-active classes and zero opacity-75 or opacity-60", () => {
    const sound = makeMockSoundController();
    const popoverCtrl = createAudioPopover({
      sound,
      showToast: vi.fn(),
      isDisposed: () => false,
    });
    document.body.appendChild(popoverCtrl.element);

    const muteBtn = popoverCtrl.element.querySelector<HTMLButtonElement>("#btn-mute")!;
    const muteAllBtn = popoverCtrl.element.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    const musicSlider = popoverCtrl.element.querySelector<HTMLInputElement>("#slider-audio-music")!;
    const sfxSlider = popoverCtrl.element.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
    const musicPct = popoverCtrl.element.querySelector<HTMLElement>("#audio-music-pct")!;
    const sfxPct = popoverCtrl.element.querySelector<HTMLElement>("#audio-sfx-pct")!;
    const musicHint = popoverCtrl.element.querySelector<HTMLElement>("#audio-music-hint")!;
    const musicLabel = popoverCtrl.element.querySelector<HTMLLabelElement>(
      'label[for="slider-audio-music"]',
    )!;
    const sfxLabel = popoverCtrl.element.querySelector<HTMLLabelElement>(
      'label[for="slider-audio-sfx"]',
    )!;

    muteBtn.click();
    muteAllBtn.click();

    const musicRow = musicSlider.parentElement!;
    const sfxRow = sfxSlider.parentElement!;

    expect(musicRow.classList.contains("namesis-muted-control-row")).toBe(true);
    expect(sfxRow.classList.contains("namesis-muted-control-row")).toBe(true);
    expect(musicRow.className).not.toMatch(/\bopacity-(?:60|75)\b/);
    expect(sfxRow.className).not.toMatch(/\bopacity-(?:60|75)\b/);

    expect(musicLabel.classList.contains("namesis-muted-control-label")).toBe(true);
    expect(sfxLabel.classList.contains("namesis-muted-control-label")).toBe(true);
    expect(musicPct.classList.contains("namesis-muted-control-value")).toBe(true);
    expect(sfxPct.classList.contains("namesis-muted-control-value")).toBe(true);
    expect(musicHint.classList.contains("namesis-muted-text")).toBe(true);

    expect(musicSlider.disabled).toBe(false);
    expect(sfxSlider.disabled).toBe(false);

    popoverCtrl.dispose();
  });

  it("applies namesis-muted-card to auto-benched #guess-card-slot without opacity-60 and clears it immediately on non-empty input", () => {
    const room = makeAwayInputRoom();
    const view = createInputScreen(
      room,
      "player",
      "p_dan",
      {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onReturnFromAfk: vi.fn(() => true),
      },
      { locale: "en" },
    );
    document.body.appendChild(view.element);

    const awayBanner = view.element.querySelector<HTMLElement>("#away-banner")!;
    const guessSlot = view.element.querySelector<HTMLElement>("#guess-card-slot")!;
    const guessInput = view.element.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = view.element.querySelector<HTMLButtonElement>("#btn-submit-guess")!;

    expect(awayBanner.hidden).toBe(false);
    expect(guessSlot.classList.contains("namesis-muted-card")).toBe(true);
    expect(guessSlot.className).not.toMatch(/\bopacity-(?:60|75)\b/);
    expect(guessInput.disabled).toBe(false);
    expect(submitBtn.className).not.toMatch(/\bopacity-(?:60|75)\b/);

    // Whitespace-only input does not clear muted-active state
    guessInput.value = "   ";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(guessSlot.classList.contains("namesis-muted-card")).toBe(true);

    // Non-empty character immediately clears muted-active card state
    guessInput.value = "ת";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(guessSlot.classList.contains("namesis-muted-card")).toBe(false);
    expect(guessSlot.className).not.toMatch(/\bopacity-(?:60|75)\b/);

    view.dispose();
  });
});
