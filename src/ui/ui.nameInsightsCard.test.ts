import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import {
  installUiTestLifecycle,
  MOCK_INSIGHTS_MAP,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import type { NameInsights } from "../data/nameInsights";
import {
  buildNameInsightsBody,
  createNameInsightsCard,
} from "./components/nameInsights/nameInsightsCard";
import { triggerConfetti } from "./dom";
import { createResultsScreen } from "./screens/results";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

installUiTestLifecycle();

describe("Winner Name Insights Card", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("renders gender bar, non-zero sector chips, peak year pill, and SVG trend chart", () => {
    const sample: NameInsights = {
      name: "נועם",
      total: 42500,
      gender: { male: 26350, female: 16150 },
      sectors: { jewish: 41000, muslim: 1200, christian: 300, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 120 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 380 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 950 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 2400 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 6500 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 12500 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 14200 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 5450 },
      ],
      peakYear: 2018,
      peakYearCount: 1420,
    };

    const body = buildNameInsightsBody(sample);
    root.appendChild(body);

    // Total badge + peak year pill
    expect(root.textContent).toContain("42,500 אנשים בישראל");
    expect(root.textContent).toContain("שיא פופולריות: 2018 (1,420)");

    // Gender split bars & formatted counts
    expect(root.querySelector('[data-gender-segment="male"]')).not.toBeNull();
    expect(root.querySelector('[data-gender-segment="female"]')).not.toBeNull();
    expect(root.textContent).toContain("בנים 62% (26,350)");
    expect(root.textContent).toContain("בנות 38% (16,150)");

    // Non-zero sectors only (druze === 0 omitted) with accessible role="img" summary
    expect(root.querySelector('[data-sector-chip="jewish"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="muslim"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="christian"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="druze"]')).toBeNull();
    expect(root.textContent).toContain("יהודים");
    expect(root.textContent).toContain("מוסלמים");
    expect(root.textContent).toContain("נוצרים ערבים");
    expect(root.textContent).not.toContain("דרוזים");

    const sectorBar = root.querySelector('[data-sector-segment="jewish"]')?.parentElement;
    expect(sectorBar?.getAttribute("role")).toBe("img");
    expect(sectorBar?.getAttribute("aria-label")).toBe(
      "פיצול לפי אוכלוסייה: יהודים 96%, מוסלמים 3%, נוצרים ערבים <1%",
    );

    // Chronological LTR SVG chart with 8 decade points, peak label, and sr-only RTL summary
    const svg = root.querySelector("svg.insights-chart-svg");
    expect(svg).not.toBeNull();
    expect(svg?.closest('[dir="ltr"]')).not.toBeNull();
    expect(svg?.querySelectorAll("[data-decade-point]").length).toBe(8);
    expect(svg?.querySelector("[data-peak-decade-label]")?.textContent).toBe("14,200 בעשור");
    expect(svg?.textContent).toContain("50׳");
    expect(svg?.textContent).not.toContain("50s");
    expect(svg?.textContent).toContain("2020+");

    const summaryId = svg?.getAttribute("aria-describedby");
    expect(summaryId).toBeTruthy();
    const srSummary = summaryId ? root.querySelector(`#${summaryId}`) : null;
    expect(srSummary).not.toBeNull();
    expect(srSummary?.tagName).toBe("UL");
    expect(srSummary?.classList.contains("sr-only")).toBe(true);
    expect(srSummary?.getAttribute("dir")).toBe("rtl");
    const srItems = Array.from(srSummary?.querySelectorAll("li") ?? []).map((li) => li.textContent);
    expect(srItems).toEqual([
      "שנות ה-50: 120",
      "שנות ה-60: 380",
      "שנות ה-70: 950",
      "שנות ה-80: 2,400",
      "שנות ה-90: 6,500",
      "שנות ה-2000: 12,500",
      "שנות ה-2010: 14,200",
      "2020–2024: 5,450",
    ]);
  });

  it("silently omits the trend chart section (and renders NO fallback text) when all decade counts are 0, while keeping gender & sector splits", async () => {
    const rareSample: NameInsights = {
      name: "אחיתופל",
      total: 9,
      gender: { male: 9, female: 0 },
      sectors: { jewish: 9, muslim: 0, christian: 0, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 0 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 0 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 0 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 0 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 0 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 0 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 0 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 0 },
      ],
      peakYear: null,
      peakYearCount: 0,
    };

    const body = buildNameInsightsBody(rareSample);
    root.appendChild(body);

    // No trend chart, no sr-only decade summary, no trend heading, and NO privacy-suppression fallback text
    expect(root.querySelector("svg.insights-chart-svg")).toBeNull();
    expect(root.querySelector("[data-insights-trend-summary]")).toBeNull();
    expect(root.querySelector("[data-insights-trend-section]")).toBeNull();
    expect(root.querySelector("[data-insights-empty-trend]")).toBeNull();
    expect(root.querySelector("[data-insights-peak-year]")).toBeNull();
    expect(root.textContent).not.toContain("הלמ״ס אינה מפרסמת");
    expect(root.textContent).not.toContain("פירוט שנתי");
    expect(root.textContent).not.toContain("גרף פופולריות");

    // Total, gender split, and sector split are still rendered cleanly
    expect(root.textContent).toContain("9 אנשים בישראל");
    expect(root.querySelector('[data-gender-segment="male"]')).not.toBeNull();
    expect(root.textContent).toContain("בנים 100% (9)");
    expect(root.querySelector('[data-sector-chip="jewish"]')).not.toBeNull();
    expect(root.textContent).toContain("יהודים 100% (9)");
    const rareSectorBar = root.querySelector('[data-sector-segment="jewish"]')?.parentElement;
    expect(rareSectorBar?.getAttribute("role")).toBe("img");
    expect(rareSectorBar?.getAttribute("aria-label")).toBe("פיצול לפי אוכלוסייה: יהודים 100%");

    // Card stays hidden when insights is null or total <= 0
    const zeroHandle = createNameInsightsCard({
      candidates: [{ name: "לאקיים", playerNames: ["יעל"], isWinner: true }],
      loader: async () => ({ ...rareSample, total: 0 }),
    });
    root.appendChild(zeroHandle.element);
    await Promise.resolve();
    await Promise.resolve();
    expect(zeroHandle.element.hidden).toBe(true);
    zeroHandle.dispose();
  });

  it("renders decorative confetti on a shared aria-hidden canvas and never leaves an unhidden canvas on error", async () => {
    const confettiMod = await import("canvas-confetti");
    const createMock = vi.mocked(confettiMod.default.create);

    // Clear any existing confetti canvases from earlier tests
    for (const canvas of Array.from(document.body.querySelectorAll("canvas"))) {
      canvas.remove();
    }
    createMock.mockClear();

    triggerConfetti("gem");
    triggerConfetti("gem");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const canvases = Array.from(document.body.querySelectorAll("canvas"));
    expect(canvases.length).toBe(1);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledWith(canvases[0], { resize: true, useWorker: false });
    expect(canvases[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(canvases[0]?.getAttribute("tabindex")).toBe("-1");
    expect(canvases[0]?.className).toContain("pointer-events-none");
    expect(canvases[0]?.className).toContain("fixed");

    // If confetti.create throws (e.g. canvas context failure), no unhidden canvas is left behind
    canvases[0]?.remove();
    createMock.mockImplementationOnce(() => {
      throw new Error("canvas 2d context unavailable");
    });

    expect(() => triggerConfetti("gem")).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.body.querySelectorAll("canvas").length).toBe(0);
  });

  it("supports tied winners pill switching with >=44px touch targets and XSS-safe name display", async () => {
    const xssName = "<img src=x onerror=alert(1)>";
    const dataByName: Record<string, NameInsights> = {
      [xssName]: {
        name: xssName,
        total: 12,
        gender: { male: 12, female: 0 },
        sectors: { jewish: 12, muslim: 0, christian: 0, druze: 0 },
        decades: [
          { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 12 },
        ],
        peakYear: 2021,
        peakYearCount: 6,
      },
      עתליה: MOCK_INSIGHTS_MAP["עתליה"]!,
    };

    const handle = createNameInsightsCard({
      candidates: [
        { name: xssName, playerNames: ["יעל"], isWinner: true },
        { name: "עתליה", playerNames: ["תומר"], isWinner: true },
      ],
      loader: async (n) => dataByName[n] ?? null,
    });
    root.appendChild(handle.element);

    // Wait for initial async load
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("#winner-insights-card")).not.toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).toContain(`מאחורי השם המנצח: ${xssName}`);

    const pills = root.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(2);
    const pill0 = pills[0]!;
    const pill1 = pills[1]!;
    expect(pill0.className).toContain("min-h-[44px]");
    expect(pill1.className).toContain("min-h-[44px]");
    expect(pill0.getAttribute("aria-pressed")).toBe("true");

    // Switch to second tied winner
    pill1.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(pill1.getAttribute("aria-pressed")).toBe("true");
    expect(root.textContent).toContain("מאחורי השם המנצח: עתליה");
    expect(root.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("renders Hebrew error and retry button when loader rejects for a single winner, and recovers on retry", async () => {
    let attempts = 0;
    const loader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Chunk load failed");
      }
      return MOCK_INSIGHTS_MAP["עתליה"]!;
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.textContent).toContain("מאחורי השם המנצח: עתליה");

    const alertBox = handle.element.querySelector<HTMLElement>('[data-insights-error="true"]');
    expect(alertBox).not.toBeNull();
    expect(alertBox?.textContent).toContain("לא הצלחנו לטעון את נתוני הלמ״ס");
    expect(alertBox?.textContent).toContain("אפשר לנסות שוב בלי לעזוב את המשחק");

    const retryBtn = handle.element.querySelector<HTMLButtonElement>("[data-insights-retry-btn]");
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain("נסה שוב");
    expect(retryBtn?.className).toContain("min-h-[44px]");
    expect(retryBtn?.getAttribute("aria-label")).toContain("נסה שוב");

    // Click retry -> recovers and renders demographic insights
    retryBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(loader).toHaveBeenCalledTimes(2);
    expect(handle.element.querySelector('[data-insights-error="true"]')).toBeNull();
    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(handle.element.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("preserves keyboard focus across retry loading, repeated error, and successful reload", async () => {
    let settleAttempt!: (action: "resolve" | "reject") => void;
    let attempts = 0;
    const loader = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("Initial load failed"));
      }
      return new Promise<NameInsights | null>((resolve, reject) => {
        settleAttempt = (action) => {
          if (action === "reject") {
            reject(new Error("Retry failed"));
          } else {
            resolve(MOCK_INSIGHTS_MAP["עתליה"]!);
          }
        };
      });
    });

    const externalBtn = document.createElement("button");
    externalBtn.type = "button";
    externalBtn.textContent = "External";
    root.appendChild(externalBtn);
    externalBtn.focus();

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Initial load / error must not steal focus from outside the card
    expect(document.activeElement).toBe(externalBtn);

    const headingTitle = handle.element.querySelector<HTMLElement>("h2");
    expect(headingTitle).not.toBeNull();
    expect(headingTitle?.getAttribute("tabindex")).toBe("-1");

    const firstRetryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(firstRetryBtn).not.toBeNull();

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    firstRetryBtn!.focus();
    focusSpy.mockClear();

    // 1. Activate retry -> focus moves to loading status container with preventScroll: true
    firstRetryBtn!.click();
    const loadingEl = handle.element.querySelector<HTMLElement>(
      '[data-insights-skeleton="true"][role="status"]',
    );
    expect(loadingEl).not.toBeNull();
    expect(loadingEl?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(loadingEl);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 2. Repeated error -> focus moves to the newly rendered retry button
    focusSpy.mockClear();
    settleAttempt("reject");
    await Promise.resolve();
    await Promise.resolve();

    const secondRetryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(secondRetryBtn).not.toBeNull();
    expect(secondRetryBtn).not.toBe(firstRetryBtn);
    expect(document.activeElement).toBe(secondRetryBtn);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 3. Second retry succeeds -> loading gets focus while pending, then headingTitle gets focus
    focusSpy.mockClear();
    secondRetryBtn!.click();
    const secondLoadingEl = handle.element.querySelector<HTMLElement>(
      '[data-insights-skeleton="true"][role="status"]',
    );
    expect(document.activeElement).toBe(secondLoadingEl);

    focusSpy.mockClear();
    settleAttempt("resolve");
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(headingTitle);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    focusSpy.mockRestore();
    handle.dispose();
  });

  it("restores focus to headingTitle on visible multi-candidate empty state and skips when single-candidate empty hides the card", async () => {
    let multiAttempts = 0;
    const multiLoader = vi.fn(async () => {
      multiAttempts += 1;
      if (multiAttempts === 1) throw new Error("Network error");
      return null;
    });

    const multiHandle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "יואל", playerNames: ["דנה"], isWinner: true },
      ],
      loader: multiLoader,
    });
    root.appendChild(multiHandle.element);

    await Promise.resolve();
    await Promise.resolve();

    const multiRetryBtn = multiHandle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(multiRetryBtn).not.toBeNull();
    multiRetryBtn!.focus();
    multiRetryBtn!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(multiHandle.element.hidden).toBe(false);
    expect(multiHandle.element.querySelector('[data-insights-empty="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(multiHandle.element.querySelector("h2"));
    multiHandle.dispose();

    // Single-candidate empty hides the card -> must NOT focus hidden headingTitle
    let singleAttempts = 0;
    const singleLoader = vi.fn(async () => {
      singleAttempts += 1;
      if (singleAttempts === 1) throw new Error("Network error");
      return null;
    });

    const singleHandle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader: singleLoader,
    });
    root.appendChild(singleHandle.element);

    await Promise.resolve();
    await Promise.resolve();

    const singleHeading = singleHandle.element.querySelector<HTMLElement>("h2")!;
    const headingFocusSpy = vi.spyOn(singleHeading, "focus");
    const singleRetryBtn = singleHandle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    singleRetryBtn!.focus();
    singleRetryBtn!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(singleHandle.element.hidden).toBe(true);
    expect(headingFocusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(singleHeading);
    headingFocusSpy.mockRestore();
    singleHandle.dispose();
  });

  it("does not steal focus if user tabs away or switches pills during a pending retry", async () => {
    let resolvePending!: (val: NameInsights | null) => void;
    let attempts = 0;
    const loader = vi.fn((name: string) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("Initial error"));
      if (name === "עתליה") {
        return new Promise<NameInsights | null>((resolve) => {
          resolvePending = resolve;
        });
      }
      return Promise.resolve(MOCK_INSIGHTS_MAP["יואל"]!);
    });

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside control";
    root.appendChild(outsideBtn);

    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "יואל", playerNames: ["דנה"], isWinner: true },
      ],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Case 1: user focuses retry, activates it, then tabs to outsideBtn before request settles
    const retryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    retryBtn!.focus();
    retryBtn!.click();
    expect(document.activeElement).toBe(
      handle.element.querySelector('[data-insights-skeleton="true"][role="status"]'),
    );

    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);

    resolvePending(MOCK_INSIGHTS_MAP["עתליה"]!);
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(outsideBtn);

    // Case 2: switching pills from switcherRow keeps focus on the clicked pill
    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    pills[1]!.focus();
    pills[1]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.activeElement).toBe(pills[1]);

    handle.dispose();
  });

  it("preserves focus across handleWindowOnline auto-reload when offline retry button is focused", async () => {
    let offline = true;
    let attempts = 0;
    const loader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Offline");
      return MOCK_INSIGHTS_MAP["עתליה"]!;
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
      isOffline: () => offline,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    const retryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(retryBtn).not.toBeNull();
    retryBtn!.focus();
    expect(document.activeElement).toBe(retryBtn);

    offline = false;
    window.dispatchEvent(new Event("online"));

    expect(document.activeElement).toBe(
      handle.element.querySelector('[data-insights-skeleton="true"][role="status"]'),
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(handle.element.querySelector("h2"));

    handle.dispose();
  });

  it("keeps tied-winner pills interactive on error, guards against stale rejections, and shows neutral no-data note for null", async () => {
    let rejectFirst!: (err: Error) => void;
    let firstAttemptCount = 0;

    const loader = vi.fn((name: string) => {
      if (name === "עתליה") {
        firstAttemptCount += 1;
        if (firstAttemptCount === 1) {
          return new Promise<NameInsights | null>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve(MOCK_INSIGHTS_MAP["עתליה"]!);
      }
      if (name === "שםחסר") {
        return Promise.resolve(null);
      }
      return Promise.reject(new Error("Network error"));
    });

    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "שםחסר", playerNames: ["דנה"], isWinner: true },
        { name: "שגיאה", playerNames: ["תומר"], isWinner: true },
      ],
      loader,
    });
    root.appendChild(handle.element);

    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(3);

    // Switch to null-data tied winner while first request is still pending
    pills[1]!.click();
    await Promise.resolve();
    await Promise.resolve();

    // Now reject the stale first request; renderToken must ignore it
    rejectFirst(new Error("Stale chunk error"));
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.querySelector('[role="alert"]')).toBeNull();
    expect(handle.element.querySelector("[data-insights-retry-btn]")).toBeNull();
    expect(handle.element.querySelector('[data-insights-no-data="true"]')).not.toBeNull();
    expect(handle.element.textContent).toContain("אין נתוני למ״ס זמינים עבור שםחסר");

    // Switch to failing tied winner -> shows error box while keeping pills interactive
    pills[2]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.querySelector('[data-insights-error="true"]')).not.toBeNull();
    expect(handle.element.querySelector("[data-insights-retry-btn]")).not.toBeNull();

    // Switch back to first winner -> loads cleanly on second attempt
    pills[0]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-error="true"]')).toBeNull();
    expect(handle.element.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("mounts #winner-insights-card inside Results screen for the round winner", async () => {
    const room = createRoomState("INSG1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    await Promise.resolve();
    await Promise.resolve();

    const card = root.querySelector<HTMLElement>("#winner-insights-card");
    expect(card).not.toBeNull();
    expect(card?.hidden).toBe(false);
    expect(card?.textContent).toContain("מאחורי השם המנצח: עתליה");
    expect(card?.textContent).toContain("שיא פופולריות: 2018 (42)");

    resultsView.dispose();
  });

  it("prefetches all unique rank-1 tied winner names on Results mount and makes zero insight requests when all players are disqualified", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );

    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Case 1: Tied rank-1 winners -> prefetches every unique rank-1 winner name
    const tiedRoom = createRoomState("INSG2", { hostPlays: false });
    tiedRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    tiedRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דני", score: 100 });
    tiedRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "דני",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];

    const tiedView = createResultsScreen(tiedRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(tiedView.element);
    await Promise.resolve();

    expect(mockedPreload).toHaveBeenCalledTimes(2);
    expect(mockedPreload).toHaveBeenCalledWith("עתליה");
    expect(mockedPreload).toHaveBeenCalledWith("דוד");
    expect(mockedLoad).toHaveBeenCalledTimes(1);
    expect(mockedLoad).toHaveBeenCalledWith("עתליה");
    tiedView.dispose();

    // Case 2: All players disqualified -> zero preload or load calls, no trivia card
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    const disqRoom = createRoomState("INSG3", { hostPlays: false });
    disqRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    disqRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דני", score: 0 });
    disqRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "דני",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
    ];

    const disqView = createResultsScreen(disqRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(disqView.element);
    await Promise.resolve();

    expect(root.querySelector("#winner-insights-card")).toBeNull();
    expect(mockedPreload).not.toHaveBeenCalled();
    expect(mockedLoad).not.toHaveBeenCalled();
    disqView.dispose();
  });

  it("renders a reserved-height structured pulsing skeleton while loading and recovers cleanly on Retry after shard errors", async () => {
    let attempt = 0;
    let resolveSecond!: (value: NameInsights | null) => void;
    let rejectFirst!: (reason?: unknown) => void;

    const loader = vi.fn((_rawName: string) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<NameInsights | null>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<NameInsights | null>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    // Pending state: structured skeleton with reserved >=420px body height, role="status", aria-busy, and reduced-motion safeguard
    const skeleton = root.querySelector<HTMLElement>("[data-insights-skeleton]");
    expect(skeleton).not.toBeNull();
    expect(skeleton?.className).toContain("min-h-[420px]");
    expect(skeleton?.getAttribute("role")).toBe("status");
    expect(skeleton?.getAttribute("aria-busy")).toBe("true");
    expect(skeleton?.hasAttribute("aria-label")).toBe(false);
    const srOnlySpans = skeleton?.querySelectorAll(".sr-only");
    expect(srOnlySpans?.length).toBe(1);
    expect(srOnlySpans?.[0]?.textContent).toBe("טוען נתוני למ״ס על השם המנצח...");
    const pulseEl = skeleton?.querySelector<HTMLElement>(".insights-skeleton");
    expect(pulseEl).not.toBeNull();
    expect(pulseEl?.className).toContain("animate-pulse");
    expect(pulseEl?.className).toContain("motion-reduce:animate-none");
    expect(skeleton?.querySelector(".h-\\[160px\\]")).not.toBeNull();

    // Reject first attempt -> card stays visible with inline Hebrew error & 44px Retry button
    rejectFirst(new Error("Network error"));
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    const errorPanel = root.querySelector<HTMLElement>("[data-insights-error]");
    expect(errorPanel).not.toBeNull();
    expect(errorPanel?.className).toContain("min-h-[420px]");
    expect(errorPanel?.textContent).toContain("לא הצלחנו לטעון את נתוני הלמ״ס");

    const retryBtn = root.querySelector<HTMLButtonElement>("[data-insights-retry]");
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.className).toContain("min-h-[44px]");
    expect(retryBtn?.textContent).toContain("נסה שוב");

    // Click Retry -> re-invokes loader, shows skeleton, then renders insights on resolve
    retryBtn!.click();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(root.querySelector("[data-insights-skeleton]")).not.toBeNull();

    resolveSecond(MOCK_INSIGHTS_MAP["עתליה"]!);
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("[data-insights-error]")).toBeNull();
    expect(root.querySelector("[data-insights-loaded]")).not.toBeNull();
    expect(root.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("renders an XSS-safe inline Hebrew empty-state notice for tied winners missing CBS data", async () => {
    const xssMissingName = "<img src=x onerror=alert(1)>";
    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: xssMissingName, playerNames: ["דני"], isWinner: true },
      ],
      loader: async (n) => MOCK_INSIGHTS_MAP[n] ?? null,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    const pills = root.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(2);
    pills[1]!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    const emptyPanel = root.querySelector<HTMLElement>("[data-insights-empty]");
    expect(emptyPanel).not.toBeNull();
    expect(emptyPanel?.className).toContain("min-h-[420px]");
    expect(emptyPanel?.textContent).toContain(`אין נתוני למ״ס זמינים עבור ${xssMissingName}`);
    expect(root.querySelector("img")).toBeNull();

    handle.dispose();
  });

  it("omits min-h-[420px] on bodySlot after loading a rare name without decade data while preserving 420px on loading state", async () => {
    let resolveRare!: (value: NameInsights | null) => void;
    const rareWithoutDecades: NameInsights = {
      name: "עוודאללה",
      total: 13,
      gender: { male: 13, female: 0 },
      sectors: { jewish: 0, muslim: 13, christian: 0, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 0 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 0 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 0 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 0 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 0 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 0 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 0 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 0 },
      ],
      peakYear: null,
      peakYearCount: 0,
    };

    const handle = createNameInsightsCard({
      candidates: [{ name: "עוודאללה", playerNames: ["דנה"], isWinner: true }],
      loader: () =>
        new Promise<NameInsights | null>((resolve) => {
          resolveRare = resolve;
        }),
    });
    root.appendChild(handle.element);

    // Loading state still reserves 420px height via the skeleton wrapper, not bodySlot
    const skeleton = handle.element.querySelector<HTMLElement>("[data-insights-skeleton]");
    expect(skeleton?.className).toContain("min-h-[420px]");
    const bodySlot = skeleton?.parentElement;
    expect(bodySlot).not.toBeNull();
    expect(bodySlot?.className).not.toContain("min-h-[420px]");

    resolveRare(rareWithoutDecades);
    await Promise.resolve();
    await Promise.resolve();

    const loadedBody = handle.element.querySelector<HTMLElement>('[data-insights-loaded="true"]');
    expect(loadedBody).not.toBeNull();
    expect(loadedBody?.parentElement?.className).not.toContain("min-h-[420px]");
    expect(loadedBody?.className).not.toContain("min-h-[420px]");
    expect(handle.element.querySelector("[data-insights-trend-section]")).toBeNull();
    expect(handle.element.textContent).toContain("בנים 100% (13)");
    expect(handle.element.textContent).toContain("בנות 0% (0)");
    expect(handle.element.textContent).toContain("מוסלמים 100% (13)");

    handle.dispose();
  });
});
