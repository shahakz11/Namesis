import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { ensureDeferredEnglishCatalog, setLocale, t } from "@/i18n";
import { getCustomRulePresetsStorageKey } from "@/network/protocol";
import { extractRulePresetFromUrl, saveRulePreset } from "@/network/rulePresets";
import type { Player } from "@/types";
import { formatShareSummary } from "@/ui/share/shareSummary";
import { createInvitePanel } from "./components/invitePanel";
import { openDailySummaryModal, openRoomInviteModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import {
  buildChannelShareUrl,
  buildTelegramShareUrl,
  buildWhatsAppShareUrl,
  buildXShareUrl,
  createShareActionRow,
  measureXWeightedLength,
  openShareIntent,
} from "./shareIntents";

vi.mock("canvas-confetti", () => {
  const fn = vi.fn();
  const create = vi.fn(() => Object.assign(vi.fn(), { reset: vi.fn() }));
  return {
    default: Object.assign(fn, { create, reset: vi.fn() }),
  };
});

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,stub"),
  },
  toDataURL: vi.fn(async () => "data:image/png;base64,stub"),
}));

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 100,
    streak: 1,
    validRounds: 3,
    firstPlaceCount: 1,
    bestRarityCount: 12,
    connected: true,
    isBot: false,
    isHost: false,
    joinedMidRound: false,
    avatarEmoji: "🦊",
    avatarColor: "indigo",
    ...overrides,
  };
}

describe("shareIntents helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds properly URL-encoded WhatsApp, Telegram, and X intent URLs with Hebrew RTL text and emojis", () => {
    const hebrewText = "🏆 Namesis — סיכום משחק!\n🥇 נועם (420 נק׳) 💎\nhttps://namesis.app/";
    const url = "https://namesis.app/";

    const waUrl = buildWhatsAppShareUrl(hebrewText);
    expect(waUrl.startsWith("https://wa.me/?text=")).toBe(true);
    expect(decodeURIComponent(waUrl.slice("https://wa.me/?text=".length))).toBe(hebrewText);

    const tgUrl = buildTelegramShareUrl(url, hebrewText);
    expect(tgUrl.startsWith("https://t.me/share/url?")).toBe(true);
    const tgParsed = new URL(tgUrl);
    expect(tgParsed.searchParams.get("url")).toBe(url);
    // Trailing duplicate URL is stripped from Telegram text
    expect(tgParsed.searchParams.get("text")).toBe(
      "🏆 Namesis — סיכום משחק!\n🥇 נועם (420 נק׳) 💎",
    );

    const xUrl = buildXShareUrl(hebrewText, url);
    expect(xUrl.startsWith("https://x.com/intent/tweet?")).toBe(true);
    const xParsed = new URL(xUrl);
    expect(xParsed.searchParams.get("url")).toBe(url);
    expect(xParsed.searchParams.get("text")).toBe("🏆 Namesis — סיכום משחק!\n🥇 נועם (420 נק׳) 💎");
  });

  it("appends URL to WhatsApp intent when not already present in text and supports X without URL", () => {
    const waUrl = buildChannelShareUrl("whatsapp", {
      text: "Come play Namesis! Room code: K7P2M",
      url: "https://namesis.app/?room=K7P2M",
    });
    expect(decodeURIComponent(waUrl.slice("https://wa.me/?text=".length))).toBe(
      "Come play Namesis! Room code: K7P2M\nhttps://namesis.app/?room=K7P2M",
    );

    const xNoUrl = buildXShareUrl("Namesis #42 🟪🟨🟩");
    expect(xNoUrl).toBe(
      `https://x.com/intent/tweet?text=${encodeURIComponent("Namesis #42 🟪🟨🟩")}`,
    );
  });

  it("strips trailing URLs matching after trailing-slash normalization while keeping query-parameter differences distinct", () => {
    const tgRootNormalized = new URL(
      buildTelegramShareUrl("https://namesis.app/", "Play now:\nhttps://namesis.app"),
    );
    expect(tgRootNormalized.searchParams.get("url")).toBe("https://namesis.app/");
    expect(tgRootNormalized.searchParams.get("text")).toBe("Play now:");

    const xSubpathNormalized = new URL(
      buildXShareUrl("Play now:\nhttps://namesis.app/play/", "https://namesis.app/play"),
    );
    expect(xSubpathNormalized.searchParams.get("url")).toBe("https://namesis.app/play");
    expect(xSubpathNormalized.searchParams.get("text")).toBe("Play now:");

    const tgQueryMismatch = new URL(
      buildTelegramShareUrl("https://namesis.app/", "Play now:\nhttps://namesis.app/?country=US"),
    );
    expect(tgQueryMismatch.searchParams.get("url")).toBe("https://namesis.app/");
    expect(tgQueryMismatch.searchParams.get("text")).toBe(
      "Play now:\nhttps://namesis.app/?country=US",
    );

    const xQueryMismatch = new URL(
      buildXShareUrl("Play now:\nhttps://namesis.app/?country=US", "https://namesis.app/"),
    );
    expect(xQueryMismatch.searchParams.get("url")).toBe("https://namesis.app/");
    expect(xQueryMismatch.searchParams.get("text")).toBe(
      "Play now:\nhttps://namesis.app/?country=US",
    );
  });

  it("openShareIntent enforces noopener,noreferrer and rejects non-HTTPS URLs", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    openShareIntent("https://wa.me/?text=Hello");
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      "https://wa.me/?text=Hello",
      "_blank",
      "noopener,noreferrer",
    );

    // Reject javascript:, http:, and invalid URLs
    expect(openShareIntent("javascript:alert(1)")).toBeNull();
    expect(openShareIntent("http://wa.me/?text=Hello")).toBeNull();
    expect(openShareIntent("not a url")).toBeNull();
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces X's 280 weighted-character budget for 18-char and 24-char Hebrew and English party podium shares while keeping WhatsApp and Telegram uncompacted", () => {
    const cases = [
      {
        label: "hebrew-18",
        locale: "he" as const,
        country: "IL" as const,
        shareUrl: "https://namesis.app/",
        nicknames: ["אביגיל-שחקנית-ראשונה", "יהונתן-שחקן-שני-אלוף", "שירה-שחקנית-שלישית-ז"].map(
          (n) => n.slice(0, 18),
        ),
        rarestName: "אחיתופל",
        ctaFragment: "שחקו עכשיו:",
      },
      {
        label: "hebrew-24",
        locale: "he" as const,
        country: "IL" as const,
        shareUrl: "https://namesis.app/",
        nicknames: [
          "אביגיל-אלופת-השמות-הנדיר",
          "יהונתן-שחקן-המסיבה-המצט",
          "שירה-מלכת-השמות-הנדירים",
        ],
        rarestName: "אחיתופל",
        ctaFragment: "שחקו עכשיו:",
      },
      {
        label: "english-24",
        locale: "en" as const,
        country: "US" as const,
        shareUrl: "https://namesis.app/?country=US",
        nicknames: [
          "Alexandria-Champion-0001",
          "Bartholomew-RunnerUp-002",
          "Clementine-ThirdPlace-03",
        ],
        rarestName: "Zephyrine",
        ctaFragment: "Play now:",
      },
    ];

    for (const tc of cases) {
      const room = createRoomState("LONG1", { hostPlays: true, country: tc.country });
      room.phase = "podium";
      room.players = {
        p1: makePlayer({ id: "p1", nickname: tc.nicknames[0]!, score: 1240, isHost: true }),
        p2: makePlayer({ id: "p2", nickname: tc.nicknames[1]!, score: 1150 }),
        p3: makePlayer({ id: "p3", nickname: tc.nicknames[2]!, score: 980 }),
      };
      room.rarestOverall = {
        name: tc.rarestName,
        count: 9,
        playerId: "p1",
        nickname: tc.nicknames[0]!,
        round: 2,
      };

      const summary = formatShareSummary(room, tc.shareUrl, undefined, undefined, tc.locale);

      const xParsed = new URL(buildXShareUrl(summary, tc.shareUrl));
      const xText = xParsed.searchParams.get("text") ?? "";
      expect(xParsed.searchParams.get("url")).toBe(tc.shareUrl);
      expect(measureXWeightedLength(xText) + 24).toBeLessThanOrEqual(280);
      expect(xText).toContain("🏆 Namesis");
      for (const nickname of tc.nicknames) {
        expect(xText).toContain(nickname);
      }
      expect(xText).not.toContain(tc.shareUrl);

      // WhatsApp and Telegram stay uncompacted
      const waParsed = new URL(buildWhatsAppShareUrl(summary, tc.shareUrl));
      const waText = waParsed.searchParams.get("text") ?? "";
      expect(waText).toContain(tc.ctaFragment);
      expect(waText).toContain(tc.rarestName);
      expect(waText).toContain(tc.shareUrl);

      const tgParsed = new URL(buildTelegramShareUrl(tc.shareUrl, summary));
      const tgText = tgParsed.searchParams.get("text") ?? "";
      expect(tgText).toContain(tc.ctaFragment);
      expect(tgText).toContain(tc.rarestName);
      expect(tgParsed.searchParams.get("url")).toBe(tc.shareUrl);
    }
  });

  it("keeps fitting X text byte-for-byte unchanged and applies the full 280-character budget when url is omitted", () => {
    const exact256 = "a".repeat(256);
    const xWithUrl = new URL(buildXShareUrl(exact256, "https://namesis.app/"));
    expect(xWithUrl.searchParams.get("text")).toBe(exact256);
    expect(measureXWeightedLength(xWithUrl.searchParams.get("text") ?? "") + 24).toBe(280);

    const exact280 = "b".repeat(280);
    const xWithoutUrl = new URL(buildXShareUrl(exact280));
    expect(xWithoutUrl.searchParams.get("text")).toBe(exact280);
    expect(xWithoutUrl.searchParams.get("url")).toBeNull();

    const over280 = "c".repeat(281);
    const xOverWithoutUrl = new URL(buildXShareUrl(over280));
    const compacted = xOverWithoutUrl.searchParams.get("text") ?? "";
    expect(measureXWeightedLength(compacted)).toBeLessThanOrEqual(280);
    expect(compacted.endsWith("…")).toBe(true);
  });

  it("compacts or drops the rarest-name line before truncating podium winners and never splits surrogate pairs or emoji sequences", () => {
    const emojiNick1 = "🦊".repeat(12); // 12 astral emojis = 24 weighted chars
    const emojiNick2 = "🐼".repeat(12);
    const emojiNick3 = "🦁".repeat(12);
    const heavySummary = [
      "🏆 Namesis — Game Summary!",
      `🥇 #1: ${emojiNick1} (1,500 pts)`,
      `🥈 #2: ${emojiNick2} (1,400 pts)`,
      `🥉 #3: ${emojiNick3} (1,300 pts)`,
      `💎 Rarest name: "SuperLongRareNameExample" (only 12 in the United States — ${emojiNick1})`,
      "",
      "Think you know rarer names? Play now:",
    ].join("\n");

    const xHeavy = new URL(buildXShareUrl(heavySummary, "https://namesis.app/"));
    const xHeavyText = xHeavy.searchParams.get("text") ?? "";
    expect(measureXWeightedLength(xHeavyText) + 24).toBeLessThanOrEqual(280);
    expect(xHeavyText).toContain("🏆 Namesis — Game Summary!");
    expect(xHeavyText).toContain(emojiNick1);
    expect(xHeavyText).toContain(emojiNick2);
    expect(xHeavyText).toContain(emojiNick3);

    // Fallback truncation never splits UTF-16 surrogate pairs, ZWJ emoji sequences, or flag pairs
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    for (const sample of ["🏆".repeat(200), "👨‍👩‍👧‍👦".repeat(100), "🇮🇱".repeat(100)]) {
      const parsed = new URL(buildXShareUrl(sample, "https://namesis.app/"));
      const truncated = parsed.searchParams.get("text") ?? "";
      expect(measureXWeightedLength(truncated) + 24).toBeLessThanOrEqual(280);
      expect(truncated.endsWith("…")).toBe(true);
      expect(hasLoneSurrogate(truncated)).toBe(false);
    }

    const zwjParsed = new URL(buildXShareUrl("👨‍👩‍👧‍👦".repeat(100)));
    const zwjPrefix = (zwjParsed.searchParams.get("text") ?? "").slice(0, -1);
    expect(zwjPrefix.length % "👨‍👩‍👧‍👦".length).toBe(0);

    const flagParsed = new URL(buildXShareUrl("🇮🇱".repeat(100)));
    const flagPrefix = (flagParsed.searchParams.get("text") ?? "").slice(0, -1);
    expect(flagPrefix.length % "🇮🇱".length).toBe(0);
  });

  it("deduplicates URLs after trailing-slash normalization in WhatsApp while keeping query and hash differences distinct", () => {
    const waRootNormalized = new URL(
      buildWhatsAppShareUrl("Play now:\nhttps://namesis.app", "https://namesis.app/"),
    );
    expect(waRootNormalized.searchParams.get("text")).toBe("Play now:\nhttps://namesis.app");

    const waSubpathNormalized = new URL(
      buildWhatsAppShareUrl("Play now:\nhttps://namesis.app/play/", "https://namesis.app/play"),
    );
    expect(waSubpathNormalized.searchParams.get("text")).toBe(
      "Play now:\nhttps://namesis.app/play/",
    );

    const waQueryDistinct = new URL(
      buildWhatsAppShareUrl("Play now:\nhttps://namesis.app/?country=US", "https://namesis.app/"),
    );
    expect(waQueryDistinct.searchParams.get("text")).toBe(
      "Play now:\nhttps://namesis.app/?country=US\nhttps://namesis.app/",
    );

    const waHashDistinct = new URL(
      buildWhatsAppShareUrl("Play now:\nhttps://namesis.app/#podium", "https://namesis.app/"),
    );
    expect(waHashDistinct.searchParams.get("text")).toBe(
      "Play now:\nhttps://namesis.app/#podium\nhttps://namesis.app/",
    );
  });
});

describe("createShareActionRow and multi-channel surface integration", () => {
  let root: HTMLDivElement;
  let origShare: typeof navigator.share;
  let origClipboard: typeof navigator.clipboard;

  beforeEach(async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();
    await setLocale("he");
    root = document.createElement("div");
    document.body.appendChild(root);
    origShare = navigator.share;
    origClipboard = navigator.clipboard;
  });

  afterEach(async () => {
    root?.remove();
    Object.defineProperty(navigator, "share", {
      value: origShare,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: origClipboard,
      configurable: true,
      writable: true,
    });
    await setLocale("he");
    vi.restoreAllMocks();
  });

  it("shows honest Copy label on desktop (non-Web-Share) and Share label on mobile (Web Share) in Hebrew and English", async () => {
    // Desktop Hebrew
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const desktopHe = createShareActionRow({
      getPayload: () => ({ text: "Hello", url: "https://namesis.app/" }),
    });
    expect(desktopHe.primaryButton?.textContent?.trim()).toBe("העתק");
    expect(desktopHe.primaryButton?.dataset.shareAction).toBe("copy");
    const getVisibleText = (btn: HTMLElement): string => {
      const collect = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? "";
          return /[\p{L}\p{N}]/u.test(text) ? text : " ";
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
          const elem = node as Element;
          if (
            elem.hasAttribute("hidden") ||
            elem.classList.contains("sr-only") ||
            (elem as HTMLElement).style?.display === "none" ||
            elem.tagName.toLowerCase() === "svg"
          ) {
            return "";
          }
          return Array.from(elem.childNodes).map(collect).join("");
        }
        return "";
      };
      return collect(btn).replace(/\s+/g, " ").trim();
    };

    expect(getVisibleText(desktopHe.whatsappButton)).toBe("וואטסאפ");
    expect(getVisibleText(desktopHe.telegramButton)).toBe("טלגרם");
    // X button renders a decorative inline SVG (no Unicode 𝕏 text node) with accessible aria-label
    const heXSvg = desktopHe.xButton.querySelector("svg");
    expect(heXSvg).not.toBeNull();
    expect(heXSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(heXSvg?.getAttribute("focusable")).toBe("false");
    expect(desktopHe.xButton.textContent?.trim()).toBe("");
    expect(desktopHe.xButton.children).toHaveLength(1);
    expect(desktopHe.xButton.getAttribute("aria-label")).toBe(t("share.xAria"));
    // Every button satisfies >= 44px touch targets and WCAG 2.5.3 label-in-name (for text-labeled buttons)
    for (const btn of [
      desktopHe.whatsappButton,
      desktopHe.telegramButton,
      desktopHe.xButton,
      desktopHe.primaryButton!,
    ]) {
      expect(btn.className).toMatch(/min-h-\[(44|48)px\]/);
      expect(btn.className).toContain("min-w-[44px]");
      const aria = btn.getAttribute("aria-label") ?? "";
      expect(aria.length).toBeGreaterThan(0);
      const visible = getVisibleText(btn);
      if (visible) {
        expect(aria.startsWith(visible)).toBe(true);
      }
    }
    desktopHe.dispose();

    // Mobile English with Web Share
    await setLocale("en");
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async () => undefined),
      configurable: true,
    });
    const mobileEn = createShareActionRow({
      getPayload: () => ({ text: "Hello", url: "https://namesis.app/" }),
    });
    expect(getVisibleText(mobileEn.primaryButton!)).toBe("Share");
    expect(mobileEn.primaryButton?.dataset.shareAction).toBe("native");
    expect(getVisibleText(mobileEn.whatsappButton)).toBe("WhatsApp");
    expect(getVisibleText(mobileEn.telegramButton)).toBe("Telegram");
    const enXSvg = mobileEn.xButton.querySelector("svg");
    expect(enXSvg).not.toBeNull();
    expect(enXSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(enXSvg?.getAttribute("focusable")).toBe("false");
    expect(mobileEn.xButton.textContent?.trim()).toBe("");
    expect(mobileEn.xButton.children).toHaveLength(1);
    expect(mobileEn.xButton.getAttribute("aria-label")).toBe(t("share.xAria"));
    mobileEn.dispose();
  });

  it("falls back to copying share text and notifying when window.open returns null (popup blocked), and calls onFailed if clipboard fails", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.spyOn(window, "open").mockReturnValue(null);

    const onPopupBlockedCopied = vi.fn();
    const onCopied = vi.fn();
    const onFailed = vi.fn();
    const row = createShareActionRow({
      getPayload: () => ({
        text: "Come play Namesis!",
        url: "https://namesis.app/?room=BLK11",
        fallbackText: "Come play Namesis!\nhttps://namesis.app/?room=BLK11",
      }),
      onPopupBlockedCopied,
      onCopied,
      onFailed,
    });
    root.replaceChildren(row.element);

    // 1. Blocked popup -> copies fallback text to clipboard and invokes onPopupBlockedCopied
    row.whatsappButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("Come play Namesis!\nhttps://namesis.app/?room=BLK11");
    expect(onPopupBlockedCopied).toHaveBeenCalledWith(t("share.popupBlockedCopied"));
    expect(onCopied).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();

    // 2. Blocked popup + clipboard failure -> invokes onFailed
    writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
    row.xButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onFailed).toHaveBeenCalledTimes(1);

    row.dispose();

    // 3. Fallback to onCopied when onPopupBlockedCopied is not provided
    const onCopiedOnly = vi.fn();
    const fallbackRow = createShareActionRow({
      getPayload: () => ({
        text: "Share me",
        url: "https://namesis.app/",
      }),
      onCopied: onCopiedOnly,
    });
    root.replaceChildren(fallbackRow.element);
    fallbackRow.telegramButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onCopiedOnly).toHaveBeenCalledTimes(1);
    fallbackRow.dispose();
  });

  it("launches WhatsApp, Telegram, and X intents from Podium and shows honest Copy toast on desktop", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const onNotify = vi.fn();

    const room = createRoomState("POD77", { hostPlays: true });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "Noam", score: 420, isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "Maya", score: 350 });

    const podium = createPodiumScreen(room, "host", "p1", "https://namesis.app/?room=POD77", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const copyBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary")!;
    expect(copyBtn.textContent?.trim()).toBe("Copy");
    expect(copyBtn.textContent).not.toContain("WhatsApp");

    root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/wa\.me\/\?text=/),
      "_blank",
      "noopener,noreferrer",
    );

    root.querySelector<HTMLButtonElement>("#btn-share-summary-telegram")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/t\.me\/share\/url\?url=/),
      "_blank",
      "noopener,noreferrer",
    );

    root.querySelector<HTMLButtonElement>("#btn-share-summary-x")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/x\.com\/intent\/tweet\?text=/),
      "_blank",
      "noopener,noreferrer",
    );

    copyBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith(t("podium.copiedGame"));
    expect(t("podium.copiedGame")).not.toContain("WhatsApp");

    podium.dispose?.();
  });

  it("passes ?country=US without link duplication for U.S. Solo and U.S. Party podium shares to Telegram, X, and WhatsApp", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const modes = [
      { label: "solo", soloMode: true, roomCode: "USSO1" },
      { label: "party", soloMode: false, roomCode: "USPA1" },
    ] as const;

    for (const mode of modes) {
      openSpy.mockClear();
      const room = createRoomState(mode.roomCode, { hostPlays: true, country: "US" });
      room.phase = "podium";
      room.players["p1"] = makePlayer({ id: "p1", nickname: "Alex", score: 480, isHost: true });
      room.players["p2"] = makePlayer({
        id: "p2",
        nickname: "Jordan",
        score: 390,
        isBot: mode.soloMode,
      });

      const podium = createPodiumScreen(
        room,
        "host",
        "p1",
        `https://namesis.app/?room=${mode.roomCode}&country=US`,
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { soloMode: mode.soloMode, locale: "en" },
      );
      root.replaceChildren(podium.element);

      root.querySelector<HTMLButtonElement>("#btn-share-summary-telegram")!.click();
      const tgParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
      expect(tgParsed.origin + tgParsed.pathname).toBe("https://t.me/share/url");
      expect(tgParsed.searchParams.get("url")).toBe("https://namesis.app/?country=US");
      expect(tgParsed.searchParams.get("text")).not.toContain("https://namesis.app");

      root.querySelector<HTMLButtonElement>("#btn-share-summary-x")!.click();
      const xParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
      expect(xParsed.origin + xParsed.pathname).toBe("https://x.com/intent/tweet");
      expect(xParsed.searchParams.get("url")).toBe("https://namesis.app/?country=US");
      expect(xParsed.searchParams.get("text")).not.toContain("https://namesis.app");

      root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp")!.click();
      const waParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
      const waText = waParsed.searchParams.get("text") ?? "";
      expect(waParsed.origin + waParsed.pathname).toBe("https://wa.me/");
      expect(waText.match(/https:\/\/namesis\.app\/\?country=US/g)).toHaveLength(1);
      expect(waText.endsWith("https://namesis.app/?country=US")).toBe(true);

      podium.dispose?.();
    }
  });

  it("keeps bare root URL without ?country= or link duplication for Israel non-daily podium shares", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const room = createRoomState("ILPA1", { hostPlays: true, country: "IL" });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "Noam", score: 420, isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "Maya", score: 350 });

    const podium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/?room=ILPA1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "en" },
    );
    root.replaceChildren(podium.element);

    root.querySelector<HTMLButtonElement>("#btn-share-summary-telegram")!.click();
    const tgParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgParsed.searchParams.get("url")).toBe("https://namesis.app/?lang=en");
    expect(tgParsed.searchParams.get("url")).not.toContain("?country=");
    expect(tgParsed.searchParams.get("text")).not.toContain("https://namesis.app");

    root.querySelector<HTMLButtonElement>("#btn-share-summary-x")!.click();
    const xParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(xParsed.searchParams.get("url")).toBe("https://namesis.app/?lang=en");
    expect(xParsed.searchParams.get("url")).not.toContain("?country=");
    expect(xParsed.searchParams.get("text")).not.toContain("https://namesis.app");

    root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp")!.click();
    const waParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    const waText = waParsed.searchParams.get("text") ?? "";
    expect(waText).not.toContain("?country=");
    expect(waText.match(/https:\/\/namesis\.app\/\?lang=en/g)).toHaveLength(1);
    expect(waText.endsWith("https://namesis.app/?lang=en")).toBe(true);

    podium.dispose?.();
  });

  it("launches WhatsApp, Telegram, and X intents from Daily Summary modal", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const modal = openDailySummaryModal(root, {
      country: "IL",
      locale: "en",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "very_rare", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 4,
      bestStreak: 7,
      shareUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });

    root.querySelector<HTMLButtonElement>("#btn-daily-modal-share-whatsapp")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/wa\.me\/\?text=.*42/),
      "_blank",
      "noopener,noreferrer",
    );

    root.querySelector<HTMLButtonElement>("#btn-daily-modal-share-telegram")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/t\.me\/share\/url\?url=/),
      "_blank",
      "noopener,noreferrer",
    );

    root.querySelector<HTMLButtonElement>("#btn-daily-modal-share-x")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/x\.com\/intent\/tweet\?text=/),
      "_blank",
      "noopener,noreferrer",
    );

    modal.close();
  });

  it("copies full localized invite message with room code and URL on invite clipboard fallback and launches direct channel intents", async () => {
    await setLocale("en");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const onNotify = vi.fn();

    const panel = createInvitePanel({
      roomCode: "K7P2M",
      baseUrl: "https://namesis.app/",
      onNotify,
      ids: {
        copyLinkBtn: "btn-test-copy-link",
        shareLinkBtn: "btn-test-share-invite",
        whatsappBtn: "btn-test-invite-wa",
        telegramBtn: "btn-test-invite-tg",
        xBtn: "btn-test-invite-x",
      },
    });
    root.replaceChildren(panel.element);

    // Desktop non-Web-Share hides duplicate shareLinkBtn and keeps primary copyLinkBtn visible
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#btn-test-copy-link")!;
    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-test-share-invite")!;
    expect(copyLinkBtn.hidden).toBe(false);
    expect(shareBtn.hidden).toBe(true);
    expect(shareBtn.textContent?.trim()).toBe("Copy Invite");

    // Clicking copies localized invite text + room code + invite URL with lang=en on IL+en mismatch
    shareBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith(
      "Come play Namesis! Room code: K7P2M\nhttps://namesis.app/?room=K7P2M&lang=en",
    );
    expect(onNotify).toHaveBeenCalledWith(t("vMOk"));

    // Direct channel buttons open intents with room invite URL and code
    root.querySelector<HTMLButtonElement>("#btn-test-invite-wa")!.click();
    const waCall = String(openSpy.mock.calls[0]?.[0] ?? "");
    expect(waCall.startsWith("https://wa.me/?text=")).toBe(true);
    expect(decodeURIComponent(waCall)).toContain("K7P2M");
    expect(decodeURIComponent(waCall)).toContain("https://namesis.app/?room=K7P2M&lang=en");

    root.querySelector<HTMLButtonElement>("#btn-test-invite-tg")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^https:\/\/t\.me\/share\/url\?url=https%3A%2F%2Fnamesis\.app%2F%3Froom%3DK7P2M%26lang%3Den/,
      ),
      "_blank",
      "noopener,noreferrer",
    );

    root.querySelector<HTMLButtonElement>("#btn-test-invite-x")!.click();
    expect(openSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^https:\/\/x\.com\/intent\/tweet\?text=.*K7P2M.*&url=https%3A%2F%2Fnamesis\.app%2F%3Froom%3DK7P2M%26lang%3Den/,
      ),
      "_blank",
      "noopener,noreferrer",
    );

    // Blocked popup in invitePanel falls back to clipboard and notifies via onNotify
    openSpy.mockReturnValueOnce(null);
    root.querySelector<HTMLButtonElement>("#btn-test-invite-wa")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith(
      "Come play Namesis! Room code: K7P2M\nhttps://namesis.app/?room=K7P2M&lang=en",
    );
    expect(onNotify).toHaveBeenLastCalledWith(t("share.popupBlockedCopied"));

    panel.dispose();

    // Also verify mid-game room invite modal renders direct-share buttons and hides duplicate share button on desktop
    const modal = openRoomInviteModal(root, {
      roomCode: "MID42",
      baseUrl: "https://namesis.app/",
      onNotify,
    });
    expect(root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-modal-share-invite")?.hidden).toBe(true);
    expect(root.querySelector("#btn-modal-invite-whatsapp")).not.toBeNull();
    expect(root.querySelector("#btn-modal-invite-telegram")).not.toBeNull();
    expect(root.querySelector("#btn-modal-invite-x")).not.toBeNull();
    modal.close();
  });

  it("propagates room country across QR, copy, Web Share, and social intents in createInvitePanel and regenerates on update", async () => {
    await setLocale("en");
    const qrMod = await import("qrcode");
    const toDataURLSpy = vi.mocked(qrMod.default.toDataURL);
    toDataURLSpy.mockClear();

    const shareSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const onNotify = vi.fn();

    const panel = createInvitePanel({
      roomCode: "USA99",
      baseUrl: "https://namesis.app/",
      country: "US",
      onNotify,
      ids: {
        copyLinkBtn: "btn-us-copy-link",
        shareLinkBtn: "btn-us-share-link",
        whatsappBtn: "btn-us-wa",
        telegramBtn: "btn-us-tg",
        xBtn: "btn-us-x",
      },
    });
    root.replaceChildren(panel.element);

    // With native Web Share available, both copyLinkBtn and shareLinkBtn are visible with distinct labels
    expect(root.querySelector<HTMLButtonElement>("#btn-us-copy-link")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-us-share-link")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-us-share-link")?.dataset.shareMode).toBe(
      "native",
    );

    await vi.waitFor(() => {
      expect(toDataURLSpy).toHaveBeenCalledWith(
        "https://namesis.app/?room=USA99&country=US",
        expect.any(Object),
      );
    });

    // Copy link includes country=US
    root.querySelector<HTMLButtonElement>("#btn-us-copy-link")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("https://namesis.app/?room=USA99&country=US");

    // Web Share payload includes country=US and no lang=
    root.querySelector<HTMLButtonElement>("#btn-us-share-link")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shareSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: "https://namesis.app/?room=USA99&country=US",
      }),
    );

    // Direct social intents include country=US
    root.querySelector<HTMLButtonElement>("#btn-us-wa")!.click();
    expect(decodeURIComponent(String(openSpy.mock.calls.at(-1)?.[0] ?? ""))).toContain(
      "https://namesis.app/?room=USA99&country=US",
    );
    root.querySelector<HTMLButtonElement>("#btn-us-tg")!.click();
    expect(String(openSpy.mock.calls.at(-1)?.[0] ?? "")).toContain(
      encodeURIComponent("https://namesis.app/?room=USA99&country=US"),
    );
    root.querySelector<HTMLButtonElement>("#btn-us-x")!.click();
    expect(String(openSpy.mock.calls.at(-1)?.[0] ?? "")).toContain(
      encodeURIComponent("https://namesis.app/?room=USA99&country=US"),
    );

    // Updating without country (undefined) preserves currentCountry ("US") without regenerating QR
    const callsBeforeUndefinedUpdate = toDataURLSpy.mock.calls.length;
    panel.update("USA99", "https://namesis.app/", true, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toDataURLSpy.mock.calls.length).toBe(callsBeforeUndefinedUpdate);
    root.querySelector<HTMLButtonElement>("#btn-us-copy-link")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("https://namesis.app/?room=USA99&country=US");

    // Switching country to IL while UI is English regenerates QR without country param and appends lang=en
    panel.update("USA99", "https://namesis.app/", true, false, "IL");
    await vi.waitFor(() => {
      expect(toDataURLSpy).toHaveBeenLastCalledWith(
        "https://namesis.app/?room=USA99&lang=en",
        expect.any(Object),
      );
    });
    root.querySelector<HTMLButtonElement>("#btn-us-copy-link")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("https://namesis.app/?room=USA99&lang=en");

    panel.dispose();
  });

  it("propagates room country in openRoomInviteModal and preserves it across lock and spectator updates", async () => {
    await setLocale("en");
    const qrMod = await import("qrcode");
    const toDataURLSpy = vi.mocked(qrMod.default.toDataURL);
    toDataURLSpy.mockClear();

    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const modal = openRoomInviteModal(root, {
      roomCode: "MIDUS",
      baseUrl: "https://namesis.app/",
      country: "US",
      canToggleLock: true,
      isLocked: false,
      onToggleLock: vi.fn(),
      canToggleSpectators: true,
      allowSpectators: true,
      onToggleSpectators: vi.fn(),
      onNotify: vi.fn(),
    });

    await vi.waitFor(() => {
      expect(toDataURLSpy).toHaveBeenCalledWith(
        "https://namesis.app/?room=MIDUS&country=US",
        expect.any(Object),
      );
    });

    // Toggle lock & spectators and verify country=US is preserved across all share actions
    modal.updateLockState(true);
    modal.updateSpectatorsAllowed(false);

    root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("https://namesis.app/?room=MIDUS&country=US");

    root.querySelector<HTMLButtonElement>("#btn-modal-share-invite")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith(
      "Come play Namesis! Room code: MIDUS\nhttps://namesis.app/?room=MIDUS&country=US",
    );

    root.querySelector<HTMLButtonElement>("#btn-modal-invite-whatsapp")!.click();
    expect(decodeURIComponent(String(openSpy.mock.calls.at(-1)?.[0] ?? ""))).toContain(
      "https://namesis.app/?room=MIDUS&country=US",
    );

    modal.close();
  });

  it("mounts createShareActionRow in lobby #custom-presets-panel with WhatsApp/Telegram/X/Copy and localized invite text", async () => {
    await setLocale("en");
    localStorage.removeItem(getCustomRulePresetsStorageKey("US"));

    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const onNotify = vi.fn();

    const room = createRoomState("PRES1", {
      country: "US",
      constraintMode: "custom",
      customConstraintPool: ["starts_a", "starts_j", "starts_m", "starts_s", "starts_c"],
    });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
      { initialPresetName: "Classic Mix" },
    );
    root.appendChild(lobby.element);

    const shareRow = root.querySelector<HTMLElement>("#custom-preset-share-row");
    expect(shareRow).not.toBeNull();
    expect(shareRow?.getAttribute("role")).toBe("group");
    expect(shareRow?.getAttribute("aria-label")).toBe(t("lobby.custom.shareRowAria"));

    const waBtn = root.querySelector<HTMLButtonElement>("#btn-share-preset-whatsapp")!;
    const tgBtn = root.querySelector<HTMLButtonElement>("#btn-share-preset-telegram")!;
    const xBtn = root.querySelector<HTMLButtonElement>("#btn-share-preset-x")!;
    const primaryBtn = root.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")!;
    for (const btn of [waBtn, tgBtn, xBtn, primaryBtn]) {
      expect(btn).not.toBeNull();
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).toContain("min-w-[44px]");
      expect(btn.getAttribute("aria-label")?.length).toBeGreaterThan(0);
    }

    waBtn.click();
    const waUrl = String(openSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(waUrl.startsWith("https://wa.me/?text=")).toBe(true);
    const waDecoded = decodeURIComponent(waUrl.slice("https://wa.me/?text=".length));
    expect(waDecoded).toContain('Play my "Classic Mix" custom rule pack (5 rules) on Namesis!');
    expect(waDecoded).toContain("https://namesis.app/?preset=1f&c=US&n=Classic+Mix");

    tgBtn.click();
    const tgParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgParsed.origin + tgParsed.pathname).toBe("https://t.me/share/url");
    expect(tgParsed.searchParams.get("url")).toBe(
      "https://namesis.app/?preset=1f&c=US&n=Classic+Mix",
    );
    expect(tgParsed.searchParams.get("text")).toContain("Classic Mix");

    xBtn.click();
    const xParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(xParsed.origin + xParsed.pathname).toBe("https://x.com/intent/tweet");
    expect(xParsed.searchParams.get("url")).toBe(
      "https://namesis.app/?preset=1f&c=US&n=Classic+Mix",
    );
    expect(xParsed.searchParams.get("text")).toContain("5 rules");

    // Primary copy button writes invite text + preset URL, flashes Copied! in place without inline pill or duplicate toast
    primaryBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedText).toContain('Play my "Classic Mix" custom rule pack (5 rules) on Namesis!');
    expect(extractRulePresetFromUrl(copiedText)).toEqual({
      country: "US",
      ruleIds: ["starts_a", "starts_j", "starts_m", "starts_s", "starts_c"],
      name: "Classic Mix",
    });
    expect(primaryBtn.dataset.copied).toBe("true");
    expect(primaryBtn.textContent?.trim()).toBe(t("share.copied"));
    expect(root.querySelector<HTMLElement>("#custom-preset-copied-pill")).toBeNull();
    expect(onNotify).not.toHaveBeenCalled();

    lobby.dispose();
    localStorage.removeItem(getCustomRulePresetsStorageKey("US"));
  });

  it("invokes shareOrCopy on saved preset chip share icon and handles shared, aborted, copied, and failed outcomes", async () => {
    await setLocale("he");
    localStorage.removeItem(getCustomRulePresetsStorageKey("IL"));
    const saved = saveRulePreset({
      name: "חריף אש",
      country: "IL",
      ruleIds: ["starts_alef"],
    }).saved!;

    const onNotify = vi.fn();
    const room = createRoomState("PRES2", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["starts_alef"],
    });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
    );
    root.appendChild(lobby.element);

    const chipShareBtn = root.querySelector<HTMLButtonElement>(
      `[data-preset-share-id="${saved.id}"]`,
    )!;
    expect(chipShareBtn).not.toBeNull();
    expect(chipShareBtn.getAttribute("aria-label")).toBe(
      t("lobby.custom.chipShareAria", { name: "חריף אש" }),
    );

    // 1. Native share succeeds ("shared") -> no error or duplicate copied toast
    const shareMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", { value: shareMock, configurable: true });
    chipShareBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shareMock).toHaveBeenCalledWith({
      title: t("lobby.custom.shareTitleNamed", { name: "חריף אש" }),
      text: t("lobby.custom.shareTextNamedOne", { name: "חריף אש" }),
      url: expect.stringContaining("https://namesis.app/?preset=1&c=IL&n="),
    });
    expect(onNotify).not.toHaveBeenCalled();

    // 2. Native share aborted ("aborted") -> silent exit, no clipboard fallback or error
    const abortErr = Object.assign(new Error("cancelled"), { name: "AbortError" });
    shareMock.mockRejectedValueOnce(abortErr);
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    chipShareBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();

    // 3. Fallback to clipboard ("copied") -> copies invite text + URL and notifies
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    chipShareBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0]?.[0] ?? "")).toContain("חוק אחד");
    expect(onNotify).toHaveBeenLastCalledWith(t("lobby.custom.linkCopiedToast"));

    // 4. Clipboard failure ("failed") -> shows error feedback and notifies
    writeText.mockRejectedValueOnce(new Error("denied"));
    chipShareBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onNotify).toHaveBeenLastCalledWith(t("lobby.custom.linkCopyError"));
    expect(root.querySelector<HTMLElement>("#custom-preset-feedback")?.hidden).toBe(false);

    lobby.dispose();
    localStorage.removeItem(getCustomRulePresetsStorageKey("IL"));
  });

  it("emits lang=he on U.S. shares in Hebrew UI and aligns ShareIntentPayload.url across Podium, Daily Modal, Invite Panel, and Lobby Presets", async () => {
    await setLocale("he");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    // 1. Podium: U.S. Party in Hebrew -> ?country=US&lang=he without duplicate links
    const usRoom = createRoomState("USHE2", { hostPlays: true, country: "US" });
    usRoom.phase = "podium";
    usRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אלכס", score: 410, isHost: true });
    const usPodium = createPodiumScreen(
      usRoom,
      "host",
      "p1",
      "https://namesis.app/?room=USHE2",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "he" },
    );
    root.replaceChildren(usPodium.element);

    root.querySelector<HTMLButtonElement>("#btn-share-summary-telegram")!.click();
    const tgUs = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgUs.searchParams.get("url")).toBe("https://namesis.app/?country=US&lang=he");
    expect(tgUs.searchParams.get("text")).not.toContain("https://namesis.app");

    root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp")!.click();
    const waUsText =
      new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? "")).searchParams.get("text") ?? "";
    expect(waUsText.match(/https:\/\/namesis\.app\/\?country=US&lang=he/g)).toHaveLength(1);
    usPodium.dispose?.();

    // 2. Daily Summary Modal: U.S. Daily in Hebrew -> aligns url & text with &lang=he
    const dailyModal = openDailySummaryModal(root, {
      country: "US",
      locale: "he",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "very_rare", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/?daily=2026-04-01&c=US&target=410",
      onNotify: vi.fn(),
    });
    root.querySelector<HTMLButtonElement>("#btn-daily-modal-share-telegram")!.click();
    const tgDaily = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgDaily.searchParams.get("url")).toBe(
      "https://namesis.app/?daily=2026-04-01&c=US&target=410&lang=he",
    );
    expect(tgDaily.searchParams.get("text")).not.toContain("https://namesis.app");
    dailyModal.close();

    // 3. Invite Panel: U.S. room in Hebrew emits &country=US&lang=he, while IL in Hebrew omits lang
    const usInvite = createInvitePanel({
      roomCode: "USHE3",
      baseUrl: "https://namesis.app/",
      country: "US",
      onNotify: vi.fn(),
      ids: { telegramBtn: "btn-ushe-tg" },
    });
    root.replaceChildren(usInvite.element);
    root.querySelector<HTMLButtonElement>("#btn-ushe-tg")!.click();
    const tgInviteUs = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgInviteUs.searchParams.get("url")).toBe(
      "https://namesis.app/?room=USHE3&country=US&lang=he",
    );
    usInvite.dispose();

    const ilInvite = createInvitePanel({
      roomCode: "ILHE3",
      baseUrl: "https://namesis.app/",
      country: "IL",
      onNotify: vi.fn(),
      ids: { telegramBtn: "btn-ilhe-tg" },
    });
    root.replaceChildren(ilInvite.element);
    root.querySelector<HTMLButtonElement>("#btn-ilhe-tg")!.click();
    const tgInviteIl = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    expect(tgInviteIl.searchParams.get("url")).toBe("https://namesis.app/?room=ILHE3");
    ilInvite.dispose();

    // 4. Lobby preset share row: U.S. preset in Hebrew emits &lang=he
    localStorage.removeItem(getCustomRulePresetsStorageKey("US"));
    const presetRoom = createRoomState("PRUS1", {
      country: "US",
      constraintMode: "custom",
      customConstraintPool: ["starts_a", "unisex"],
    });
    presetRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אלכס", isHost: true });
    const lobby = createLobbyScreen(
      presetRoom,
      "host",
      "p1",
      "ready",
      "https://namesis.app/",
      "אלכס",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(lobby.element);
    root.querySelector<HTMLButtonElement>("#btn-share-preset-telegram")!.click();
    const tgPreset = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    const presetShareUrl = tgPreset.searchParams.get("url") ?? "";
    expect(presetShareUrl).toContain("c=US");
    expect(presetShareUrl).toContain("lang=he");
    expect(extractRulePresetFromUrl(presetShareUrl)?.country).toBe("US");
    lobby.dispose();
    localStorage.removeItem(getCustomRulePresetsStorageKey("US"));
  });

  it("uses asymmetric narrow grid and compact mobile spacing for 3-button invite share rows in English and Hebrew without losing 44px touch targets", async () => {
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale);

      const row = createShareActionRow({
        getPayload: () => ({ text: "Invite", url: "https://namesis.app/?room=FIT32" }),
        includePrimaryAction: false,
        compact: true,
      });
      root.replaceChildren(row.element);

      // Asymmetric narrow track sizing gives WhatsApp/Telegram minmax(0,1fr) and X its auto 44px touch target
      expect(row.element.className).toContain("grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]");
      expect(row.element.className).toContain("sm:grid-cols-3");
      expect(row.element.className).toContain("gap-1.5");
      expect(row.element.className).toContain("sm:gap-2");
      expect(row.primaryButton).toBeNull();

      for (const btn of [row.whatsappButton, row.telegramButton, row.xButton]) {
        expect(btn.className).toContain("min-h-[44px]");
        expect(btn.className).toContain("min-w-[44px]");
        expect(btn.className).toContain("px-2");
        expect(btn.className).toContain("sm:px-2.5");
        expect(btn.className).toContain("gap-1");
        expect(btn.className).toContain("sm:gap-1.5");
        expect(btn.className).toContain("whitespace-nowrap");
      }

      row.dispose();

      // Verify createInvitePanel inherits the narrow-safe grid in both LTR and RTL
      const panel = createInvitePanel({
        roomCode: "FIT32",
        baseUrl: "https://namesis.app/",
        onNotify: vi.fn(),
        ids: {
          whatsappBtn: `btn-fit-wa-${locale}`,
          telegramBtn: `btn-fit-tg-${locale}`,
          xBtn: `btn-fit-x-${locale}`,
        },
      });
      root.replaceChildren(panel.element);
      const shareGroup = root.querySelector<HTMLElement>('[data-share-action-row="true"]');
      expect(shareGroup?.className).toContain("grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]");
      expect(shareGroup?.className).toContain("sm:grid-cols-3");
      panel.dispose();
    }

    // Primary-action rows preserve their existing 2-column and 4-column grids
    const fourColRow = createShareActionRow({
      getPayload: () => ({ text: "Summary", url: "https://namesis.app/" }),
      includePrimaryAction: true,
      compact: false,
    });
    expect(fourColRow.element.className).toBe("w-full grid grid-cols-2 sm:grid-cols-4 gap-2.5");
    expect(fourColRow.whatsappButton.className).toContain("gap-1.5");
    expect(fourColRow.whatsappButton.className).toContain("px-3.5");
    fourColRow.dispose();

    const twoColRow = createShareActionRow({
      getPayload: () => ({ text: "Daily", url: "https://namesis.app/" }),
      includePrimaryAction: true,
      compact: true,
      columns: 2,
    });
    expect(twoColRow.element.className).toBe("w-full grid grid-cols-2 gap-2");
    twoColRow.dispose();
  });

  it("deduplicates trailing-slash URLs in clipboard fallback and navigator.share ShareData while keeping query differences distinct", async () => {
    await setLocale("en");
    const shareSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", { value: shareSpy, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.spyOn(window, "open").mockReturnValue(null);

    // 1. Trailing-slash difference -> no duplicate URL in clipboard fallback or ShareData
    const sameUrlRow = createShareActionRow({
      getPayload: () => ({
        title: "Namesis",
        text: "Play now:\nhttps://namesis.app",
        url: "https://namesis.app/",
      }),
    });
    root.replaceChildren(sameUrlRow.element);

    sameUrlRow.whatsappButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("Play now:\nhttps://namesis.app");

    sameUrlRow.primaryButton!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shareSpy).toHaveBeenLastCalledWith({
      title: "Namesis",
      text: "Play now:\nhttps://namesis.app",
    });
    sameUrlRow.dispose();

    // 2. Different query parameter -> URL stays distinct in ShareData and clipboard fallback
    const distinctUrlRow = createShareActionRow({
      getPayload: () => ({
        title: "Namesis",
        text: "Play now:\nhttps://namesis.app/?country=US",
        url: "https://namesis.app/",
      }),
    });
    root.replaceChildren(distinctUrlRow.element);

    distinctUrlRow.whatsappButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith(
      "Play now:\nhttps://namesis.app/?country=US\nhttps://namesis.app/",
    );

    distinctUrlRow.primaryButton!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shareSpy).toHaveBeenLastCalledWith({
      title: "Namesis",
      text: "Play now:\nhttps://namesis.app/?country=US",
      url: "https://namesis.app/",
    });
    distinctUrlRow.dispose();
  });

  it("enforces X 280-character weighted budget on 24-char Hebrew party podium shares while keeping clipboard copy uncompacted", async () => {
    await setLocale("he");
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);

    const room = createRoomState("HE24X", { hostPlays: true, country: "IL" });
    room.phase = "podium";
    const nick1 = "אביגיל-אלופת-השמות-הנדיר";
    const nick2 = "יהונתן-שחקן-המסיבה-המצט";
    const nick3 = "שירה-מלכת-השמות-הנדירים";
    room.players = {
      p1: makePlayer({ id: "p1", nickname: nick1, score: 1240, isHost: true }),
      p2: makePlayer({ id: "p2", nickname: nick2, score: 1150 }),
      p3: makePlayer({ id: "p3", nickname: nick3, score: 980 }),
    };
    room.rarestOverall = {
      name: "אחיתופל",
      count: 9,
      playerId: "p1",
      nickname: nick1,
      round: 2,
    };

    const podium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/?room=HE24X",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "he", suppressCelebration: true },
    );
    root.replaceChildren(podium.element);

    root.querySelector<HTMLButtonElement>("#btn-share-summary-x")!.click();
    const xParsed = new URL(String(openSpy.mock.calls.at(-1)?.[0] ?? ""));
    const xText = xParsed.searchParams.get("text") ?? "";
    expect(xParsed.searchParams.get("url")).toBe("https://namesis.app/");
    expect(measureXWeightedLength(xText) + 24).toBeLessThanOrEqual(280);
    expect(xText).toContain(nick1);
    expect(xText).toContain(nick2);
    expect(xText).toContain(nick3);
    expect(xText).toContain((1240).toLocaleString("he-IL"));

    root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const copied = String(writeText.mock.calls.at(-1)?.[0] ?? "");
    expect(copied).toContain("חושבים שאתם מכירים שמות יותר נדירים? שחקו עכשיו:");
    expect(copied).toContain((1240).toLocaleString("he-IL"));
    expect(copied).toContain("https://namesis.app/");

    podium.dispose?.();
  });
});
