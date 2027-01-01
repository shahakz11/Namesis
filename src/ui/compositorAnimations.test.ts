import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createReactionOverlay, MAX_CONCURRENT_REACTION_NODES } from "./components/reactions";

describe("GPU-composited animations & transitions regression checks", () => {
  it("removes backdrop-blur-md from reaction pills while preserving high-opacity surface and node cap", () => {
    const reactionsSource = readFileSync(
      resolve(process.cwd(), "src/ui/components/reactions.ts"),
      "utf8",
    );

    expect(reactionsSource).not.toContain("backdrop-blur-md");
    expect(reactionsSource).toContain("bg-[#1a1d38]/95");
    expect(MAX_CONCURRENT_REACTION_NODES).toBe(12);

    const overlay = createReactionOverlay();
    document.body.appendChild(overlay.element);
    try {
      overlay.pushBurst({
        playerId: "p1",
        nickname: "Noa",
        avatarEmoji: "🦊",
        avatarColor: "amber",
        emoji: "🔥",
        sentAt: Date.now(),
      });

      const bubble = overlay.element.querySelector(".reaction-bubble");
      expect(bubble).not.toBeNull();
      expect(bubble?.className).not.toContain("backdrop-blur-md");
      expect(bubble?.className).toContain("bg-[#1a1d38]/95");
      expect(bubble?.className).toContain("border-amber-400/35");
    } finally {
      overlay.dispose();
    }
  });

  it("refactors urgentPulse to animate a GPU-composited ::after ring without box-shadow", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const urgentPulseKeyframes = mainCss.match(/@keyframes\s+urgentPulse\s*\{[\s\S]*?\n\}/);
    const timerUrgentRule = mainCss.match(/\.timer-urgent\s*\{[\s\S]*?\}/);
    const timerUrgentAfterRule = mainCss.match(/\.timer-urgent::after\s*\{[\s\S]*?\}/);

    expect(urgentPulseKeyframes).not.toBeNull();
    expect(timerUrgentRule).not.toBeNull();
    expect(timerUrgentAfterRule).not.toBeNull();

    expect(urgentPulseKeyframes![0]).not.toMatch(/box-shadow/);
    expect(urgentPulseKeyframes![0]).toMatch(/transform:\s*scale\(/);
    expect(urgentPulseKeyframes![0]).toMatch(/opacity:/);
    expect(timerUrgentRule![0]).toContain("position: relative;");
    expect(timerUrgentAfterRule![0]).toContain("pointer-events: none;");
    expect(timerUrgentAfterRule![0]).toMatch(/animation:\s*urgentPulse/);

    const reducedMotionBlock = mainCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*$/,
    );
    expect(reducedMotionBlock).not.toBeNull();
    expect(reducedMotionBlock![0]).toContain(".timer-urgent::after");
    expect(reducedMotionBlock![0]).toContain(".reaction-bubble");
  });

  it("replaces width transitions on rarity-bar-fill and insights-bar-segment with RTL-aware transform transitions", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const resultCardsSource = readFileSync(
      resolve(process.cwd(), "src/ui/screens/results/resultCards.ts"),
      "utf8",
    );
    const shadowCardSource = readFileSync(
      resolve(process.cwd(), "src/ui/screens/results/shadowEvaluationCard.ts"),
      "utf8",
    );

    const rarityBarRule = mainCss.match(/\.rarity-bar-fill\s*\{[\s\S]*?\}/);
    const rarityBarRtlRule = mainCss.match(/\[dir="rtl"\]\s+\.rarity-bar-fill\s*\{[\s\S]*?\}/);
    const insightsBarRule = mainCss.match(/\.insights-bar-segment\s*\{[\s\S]*?\}/);
    const insightsBarRtlRule = mainCss.match(
      /\[dir="rtl"\]\s+\.insights-bar-segment\s*\{[\s\S]*?\}/,
    );

    expect(rarityBarRule).not.toBeNull();
    expect(rarityBarRtlRule).not.toBeNull();
    expect(insightsBarRule).not.toBeNull();
    expect(insightsBarRtlRule).not.toBeNull();

    expect(rarityBarRule![0]).not.toMatch(/transition:\s*width/);
    expect(rarityBarRule![0]).toContain(
      "transition: transform 650ms cubic-bezier(0.22, 1, 0.36, 1);",
    );
    expect(rarityBarRule![0]).toContain("transform-origin: left center;");
    expect(rarityBarRtlRule![0]).toContain("transform-origin: right center;");

    expect(insightsBarRule![0]).not.toMatch(/transition:\s*width/);
    expect(insightsBarRule![0]).toContain(
      "transition: transform 550ms cubic-bezier(0.22, 1, 0.36, 1);",
    );
    expect(insightsBarRule![0]).toContain("transform-origin: left center;");
    expect(insightsBarRtlRule![0]).toContain("transform-origin: right center;");

    expect(resultCardsSource).toContain("rarity-bar-fill w-full h-full");
    expect(resultCardsSource).toContain("transform: scaleX(");
    expect(shadowCardSource).toContain("rarity-bar-fill w-full h-full");
    expect(shadowCardSource).toContain("transform: scaleX(");
  });
});
