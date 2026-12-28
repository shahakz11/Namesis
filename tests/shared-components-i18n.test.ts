import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getNameInsightsAttribution,
  IL_INSIGHTS_ATTRIBUTION,
  type NameInsights,
  US_INSIGHTS_ATTRIBUTION,
} from "@/data/nameInsights";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { SoloCareerStats } from "@/network/storage";
import { AVATAR_COLORS, AVATAR_EMOJIS, type Player, REACTION_EMOJIS } from "@/types";
import {
  AVATAR_COLOR_STYLES,
  AVATAR_EMOJI_LABELS,
  describeAvatar,
  getAvatarColorLabel,
  getAvatarEmojiLabel,
} from "@/ui/components/avatarBadge";
import {
  createAvatarControlGroup,
  getAvatarPickerLoadErrorMessage,
} from "@/ui/components/avatarControlGroup";
import { createAvatarPicker } from "@/ui/components/avatarPicker";
import { createHostStatusBanner } from "@/ui/components/hostStatusBanner";
import { createInvitePanel } from "@/ui/components/invitePanel";
import {
  createKickConfirmationController,
  createKickPlayerButton,
  createKickPlayerControls,
} from "@/ui/components/kickPlayerButton";
import { buildNameInsightsBody, createNameInsightsCard } from "@/ui/components/nameInsightsCard";
import {
  createReactionOverlay,
  createReactionTray,
  getReactionLabel,
  REACTION_LABELS,
} from "@/ui/components/reactions";
import {
  getNonValidStatusBadge,
  getRarityTierLabel,
  RARITY_TIER_META,
} from "@/ui/components/roundBadges";
import { createSoloCareerStrip } from "@/ui/components/soloCareerStrip";

const HEBREW_RE = /[\u0590-\u05FF]/;

function assertNoHebrew(text: string | null | undefined, context: string): void {
  expect(text ?? "", `${context} must not contain Hebrew characters in English mode`).not.toMatch(
    HEBREW_RE,
  );
}

function makeIlInsights(name = "Noam"): NameInsights {
  return {
    name,
    country: "IL",
    total: 12345,
    peakYear: 2016,
    peakYearCount: 842,
    gender: { male: 9000, female: 3345 },
    sectors: { jewish: 11800, muslim: 300, christian: 145, druze: 100 },
    decades: [
      { startYear: 1949, endYear: 1959, label: "1950s", shortLabel: "1950s", count: 120 },
      { startYear: 2010, endYear: 2019, label: "2010s", shortLabel: "2010s", count: 6500 },
    ],
    attribution: IL_INSIGHTS_ATTRIBUTION,
  };
}

function makeUsInsights(name = "Zephaniah"): NameInsights {
  return {
    name,
    country: "US",
    total: 3857,
    peakYear: 2019,
    peakYearCount: 210,
    gender: { male: 3700, female: 157 },
    decades: [
      { startYear: 2000, endYear: 2009, label: "2000s", shortLabel: "2000s", count: 800 },
      { startYear: 2010, endYear: 2019, label: "2010s", shortLabel: "2010s", count: 2100 },
    ],
    attribution: US_INSIGHTS_ATTRIBUTION,
  };
}

describe("Shared UI components & nameInsights localization (he / en)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("localizes nameInsights attribution dynamically in Hebrew and English", async () => {
    expect(IL_INSIGHTS_ATTRIBUTION.sourceName).toBe("נתוני הלמ״ס הרשמיים");
    expect(IL_INSIGHTS_ATTRIBUTION.shortSource).toBe("למ״ס (1949–2024)");
    expect(US_INSIGHTS_ATTRIBUTION.sourceName).toBe("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(US_INSIGHTS_ATTRIBUTION.shortSource).toBe("SSA (1880–2025)");

    await setLocale("en");
    expect(getNameInsightsAttribution("IL").sourceName).toBe("Official Israeli CBS Data");
    expect(getNameInsightsAttribution("IL").shortSource).toBe("CBS (1949–2024)");
    expect(getNameInsightsAttribution("US").sourceName).toBe("Official U.S. SSA Data (1880–2025)");
    expect(getNameInsightsAttribution("US").shortSource).toBe("SSA (1880–2025)");
    assertNoHebrew(IL_INSIGHTS_ATTRIBUTION.sourceName, "IL attribution");
    assertNoHebrew(US_INSIGHTS_ATTRIBUTION.sourceName, "US attribution");
  });

  it("renders nameInsightsCard driven by active UI locale (IL in English, US in Hebrew)", async () => {
    // 1. US insights in Hebrew UI locale -> Hebrew UI chrome + LTR bdi on name
    const heCard = createNameInsightsCard({
      country: "US",
      candidates: [{ name: "Zephaniah", playerNames: ["Alex"], isWinner: true }],
      loader: async () => makeUsInsights("Zephaniah"),
    });
    root.replaceChildren(heCard.element);
    await vi.waitFor(() => {
      expect(heCard.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    });
    expect(heCard.element.textContent).toContain("מאחורי השם המנצח");
    expect(heCard.element.textContent).toContain("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(heCard.element.textContent).toContain("מקור: SSA (1880–2025)");
    const loadedHe = heCard.element.querySelector<HTMLElement>('[data-insights-loaded="true"]');
    expect(loadedHe?.getAttribute("dir")).toBe("rtl");
    expect(loadedHe?.getAttribute("lang")).toBe("he");
    heCard.dispose();

    // 2. IL insights in English UI locale -> English UI chrome + all 4 English CBS sectors, zero Hebrew
    await setLocale("en");
    const enCard = createNameInsightsCard({
      country: "IL",
      candidates: [
        { name: "Noam", playerNames: ["Alex"], isWinner: true },
        { name: "Yael", playerNames: ["Sam"] },
      ],
      loader: async (name) => (name === "Noam" ? makeIlInsights("Noam") : null),
    });
    root.replaceChildren(enCard.element);
    await vi.waitFor(() => {
      expect(enCard.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    });
    const text = enCard.element.textContent ?? "";
    assertNoHebrew(text, "nameInsightsCard (IL in English)");
    expect(text).toContain("Behind the Winning Name");
    expect(text).toContain("Official Israeli CBS Data");
    expect(text).toContain("12,345 people in Israel");
    expect(text).toContain("Gender split");
    expect(text).toContain("Population breakdown");
    expect(text).toContain("Jewish");
    expect(text).toContain("Muslim");
    expect(text).toContain("Christian Arab");
    expect(text).toContain("Druze");
    expect(text).toContain("Source: CBS (1949–2024)");

    // Switch to empty candidate ("Yael") and verify empty state has zero Hebrew
    const secondBtn =
      enCard.element.querySelectorAll<HTMLButtonElement>('[role="group"] button')[1];
    secondBtn?.click();
    await vi.waitFor(() => {
      expect(enCard.element.querySelector('[data-insights-empty="true"]')).not.toBeNull();
    });
    assertNoHebrew(enCard.element.textContent, "nameInsightsCard empty state");
    enCard.dispose();

    // 3. Error state in English
    const errCard = createNameInsightsCard({
      country: "IL",
      candidates: [{ name: "Noam", playerNames: ["Alex"], isWinner: true }],
      loader: async () => {
        throw new Error("boom");
      },
    });
    root.replaceChildren(errCard.element);
    await vi.waitFor(() => {
      expect(errCard.element.querySelector('[data-insights-error="true"]')).not.toBeNull();
    });
    assertNoHebrew(errCard.element.textContent, "nameInsightsCard error state");
    const retryBtn = errCard.element.querySelector<HTMLButtonElement>("[data-insights-retry-btn]");
    assertNoHebrew(retryBtn?.getAttribute("aria-label"), "retry button aria-label");
    errCard.dispose();

    // Verify buildNameInsightsBody sets dir="ltr" and lang="en" in English
    const enBody = buildNameInsightsBody(makeIlInsights("Noam"));
    expect(enBody.getAttribute("dir")).toBe("ltr");
    expect(enBody.getAttribute("lang")).toBe("en");
  });

  it("renders invitePanel in English (zero Hebrew) including Web Share and clipboard fallback", async () => {
    await setLocale("en");
    const onNotify = vi.fn();
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
    });

    const panel = createInvitePanel({
      roomCode: "K7P2M",
      baseUrl: "https://namesis.app/",
      canToggleLock: true,
      isLocked: true,
      canToggleSpectators: true,
      allowSpectators: true,
      onToggleLock: vi.fn(),
      onToggleSpectators: vi.fn(),
      onNotify,
    });
    root.replaceChildren(panel.element);

    assertNoHebrew(panel.element.textContent, "invitePanel text");
    expect(panel.element.textContent).toContain("Room Code to Join");
    expect(panel.element.textContent).toContain("Copy Invite Link");
    expect(panel.element.textContent).toContain("Allow spectators");
    expect(panel.element.textContent).toContain("New joiners are blocked");

    // Check Web Share payload in English
    const shareBtn = Array.from(panel.element.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Share"),
    );
    expect(shareBtn).toBeDefined();
    shareBtn?.click();
    await vi.waitFor(() => {
      expect(shareSpy).toHaveBeenCalledWith({
        title: "Namesis — Join Room K7P2M",
        text: "Come play Namesis! Room code: K7P2M",
        url: "https://namesis.app/?room=K7P2M",
      });
    });

    // Check clipboard fallback toast when navigator.share is unavailable
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    shareBtn?.click();
    await vi.waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith("Link copied! Send it to friends on WhatsApp");
    });

    // Check ARIA attributes for zero Hebrew
    for (const node of panel.element.querySelectorAll("[aria-label], img[alt]")) {
      assertNoHebrew(node.getAttribute("aria-label"), "invitePanel aria-label");
      assertNoHebrew(node.getAttribute("alt"), "invitePanel img alt");
    }
    panel.dispose();
  });

  it("localizes avatarBadge, avatarControlGroup, and avatarPicker with direction-aware arrow navigation", async () => {
    // Hebrew labels
    expect(getAvatarEmojiLabel("🦁")).toBe("אריה");
    expect(getAvatarColorLabel("amber")).toBe("ענבר");
    expect(describeAvatar({ emoji: "🦁", color: "amber" })).toBe("אריה, צבע מסגרת ענבר");

    // RTL keyboard navigation in avatarPicker
    const onChangeRtl = vi.fn();
    const rtlPicker = createAvatarPicker({
      value: { emoji: AVATAR_EMOJIS[0], color: AVATAR_COLORS[0] },
      onChange: onChangeRtl,
    });
    root.replaceChildren(rtlPicker.element);

    const rtlEmojiBtns = Array.from(
      rtlPicker.element.querySelectorAll<HTMLButtonElement>("[data-avatar-emoji-option]"),
    );
    // In RTL, ArrowLeft moves visually left = NEXT item (index 0 -> 1)
    rtlEmojiBtns[0]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(onChangeRtl).toHaveBeenLastCalledWith({
      emoji: AVATAR_EMOJIS[1],
      color: AVATAR_COLORS[0],
    });
    // In RTL, ArrowRight moves visually right = PREVIOUS item (index 1 -> 0)
    rtlEmojiBtns[1]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(onChangeRtl).toHaveBeenLastCalledWith({
      emoji: AVATAR_EMOJIS[0],
      color: AVATAR_COLORS[0],
    });

    // Switch to English (LTR)
    await setLocale("en");
    for (const emoji of AVATAR_EMOJIS) {
      assertNoHebrew(AVATAR_EMOJI_LABELS[emoji], `AVATAR_EMOJI_LABELS[${emoji}]`);
      assertNoHebrew(getAvatarEmojiLabel(emoji), `getAvatarEmojiLabel(${emoji})`);
    }
    for (const color of AVATAR_COLORS) {
      assertNoHebrew(AVATAR_COLOR_STYLES[color].label, `AVATAR_COLOR_STYLES[${color}]`);
      assertNoHebrew(getAvatarColorLabel(color), `getAvatarColorLabel(${color})`);
    }
    expect(describeAvatar({ emoji: "🦁", color: "amber" })).toBe("Lion, Amber ring");
    assertNoHebrew(getAvatarPickerLoadErrorMessage(), "avatar picker load error");

    // LTR keyboard navigation in avatarPicker
    const onChangeLtr = vi.fn();
    const ltrPicker = createAvatarPicker({
      value: { emoji: AVATAR_EMOJIS[0], color: AVATAR_COLORS[0] },
      onChange: onChangeLtr,
    });
    root.replaceChildren(ltrPicker.element);
    assertNoHebrew(ltrPicker.element.textContent, "avatarPicker English text");
    for (const node of ltrPicker.element.querySelectorAll("[aria-label]")) {
      assertNoHebrew(node.getAttribute("aria-label"), "avatarPicker aria-label");
    }

    const ltrEmojiBtns = Array.from(
      ltrPicker.element.querySelectorAll<HTMLButtonElement>("[data-avatar-emoji-option]"),
    );
    // In LTR, ArrowRight moves visually right = NEXT item (index 0 -> 1)
    ltrEmojiBtns[0]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(onChangeLtr).toHaveBeenLastCalledWith({
      emoji: AVATAR_EMOJIS[1],
      color: AVATAR_COLORS[0],
    });
    // In LTR, ArrowLeft moves visually left = PREVIOUS item (index 1 -> 0)
    ltrEmojiBtns[1]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(onChangeLtr).toHaveBeenLastCalledWith({
      emoji: AVATAR_EMOJIS[0],
      color: AVATAR_COLORS[0],
    });

    // Color swatches LTR navigation
    const ltrColorBtns = Array.from(
      ltrPicker.element.querySelectorAll<HTMLButtonElement>("[data-avatar-color-option]"),
    );
    ltrColorBtns[0]?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(onChangeLtr).toHaveBeenLastCalledWith({
      emoji: AVATAR_EMOJIS[0],
      color: AVATAR_COLORS[1],
    });

    // Avatar control group in English
    const group = createAvatarControlGroup({
      previewId: "test-av-preview",
      toggleId: "test-av-toggle",
      randomId: "test-av-rand",
      pickerId: "test-av-drawer",
      initialValue: { emoji: "🦁", color: "amber" },
      onChange: vi.fn(),
    });
    root.replaceChildren(group.toggleBtn, group.randomBtn, group.picker);
    assertNoHebrew(group.toggleBtn.getAttribute("aria-label"), "avatarControlGroup toggle aria");
    assertNoHebrew(group.toggleBtn.getAttribute("title"), "avatarControlGroup toggle title");
    assertNoHebrew(group.randomBtn.getAttribute("aria-label"), "avatarControlGroup random aria");
    assertNoHebrew(group.randomBtn.textContent, "avatarControlGroup random text");
    group.dispose();
  });

  it("localizes soloCareerStrip, hostStatusBanner (with live locale switch), roundBadges, reactions, and kickPlayerButton", async () => {
    const stats: SoloCareerStats = {
      version: 1,
      gamesPlayed: 12,
      wins: 9,
      currentStreak: 4,
      bestStreak: 6,
      bestScore: 540,
      rarestName: { name: "Noam", count: 14 },
      updatedAt: Date.now(),
    };

    // Host status banner mounted in Hebrew, then switched live to English
    const banner = createHostStatusBanner({ onReconnect: vi.fn() });
    root.replaceChildren(banner.element);
    banner.update("offline");
    expect(banner.element.textContent).toContain("החיבור לרשת נותק");

    await setLocale("en");
    // Banner refreshes automatically via subscribeLocale without unmounting
    assertNoHebrew(banner.element.textContent, "hostStatusBanner after live locale switch");
    expect(banner.element.textContent).toContain("Network connection lost");
    expect(banner.element.textContent).toContain("Reconnect");
    assertNoHebrew(banner.element.getAttribute("aria-label"), "hostStatusBanner aria-label");
    banner.dispose?.();

    // Solo career strip in English
    const strip = createSoloCareerStrip(stats, {
      id: "test-solo-strip",
      isNewRarestName: true,
    });
    assertNoHebrew(strip.textContent, "soloCareerStrip");
    expect(strip.textContent).toContain("Your Solo Stats");
    expect(strip.textContent).toContain("4 Streak 🔥");
    expect(strip.textContent).toContain("Personal Best");
    expect(strip.textContent).toContain("Win Rate");
    expect(strip.textContent).toContain("Rarest Name ✨");

    // Round badges in English
    for (const tier of Object.keys(RARITY_TIER_META) as (keyof typeof RARITY_TIER_META)[]) {
      assertNoHebrew(RARITY_TIER_META[tier].label, `RARITY_TIER_META[${tier}]`);
      assertNoHebrew(getRarityTierLabel(tier), `getRarityTierLabel(${tier})`);
    }
    for (const status of [
      "duplicate",
      "invalid_constraint",
      "not_found",
      "no_submission",
    ] as const) {
      const badge = getNonValidStatusBadge(status);
      assertNoHebrew(badge?.text, `getNonValidStatusBadge(${status})`);
    }

    // Reactions in English
    for (const emoji of REACTION_EMOJIS) {
      assertNoHebrew(REACTION_LABELS[emoji], `REACTION_LABELS[${emoji}]`);
      assertNoHebrew(getReactionLabel(emoji), `getReactionLabel(${emoji})`);
    }
    const tray = createReactionTray(vi.fn());
    assertNoHebrew(tray.element.getAttribute("aria-label"), "reaction tray aria-label");
    for (const btn of tray.element.querySelectorAll("button")) {
      assertNoHebrew(btn.getAttribute("aria-label"), "reaction button aria-label");
    }
    tray.dispose();
    const overlay = createReactionOverlay();
    overlay.dispose();

    // Kick player button & controls in English
    const removeBtn = createKickPlayerButton({
      nickname: "Noa",
      onClick: vi.fn(),
      dataset: { kickPlayer: "p2" },
    });
    assertNoHebrew(removeBtn.getAttribute("aria-label"), "kick remove button aria-label");

    const player: Player = {
      id: "p2",
      nickname: "Noa",
      isHost: false,
      isBot: false,
      connected: true,
      score: 0,
      streak: 0,
      joinedMidRound: false,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    const controller = createKickConfirmationController({
      enabled: true,
      container: root,
      getArmedRow: () => root,
      onStateChange: vi.fn(),
    });
    controller.arm("p2");
    const controls = createKickPlayerControls({
      player,
      controller,
      onKick: vi.fn(),
    });
    assertNoHebrew(controls.textContent, "kickPlayerControls armed text");
    expect(controls.textContent).toContain("Confirm");
    expect(controls.textContent).toContain("Cancel");
    for (const btn of controls.querySelectorAll("button")) {
      assertNoHebrew(btn.getAttribute("aria-label"), "kickPlayerControls button aria-label");
    }
    controller.dispose();
  });
});
