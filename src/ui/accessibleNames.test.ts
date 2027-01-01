// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import type { RoomState } from "@/types";
import { openDailyHubModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("qrcode", () => ({
  default: { toCanvas: vi.fn(async () => {}) },
  toCanvas: vi.fn(async () => {}),
}));

/**
 * Hardened WCAG 2.2 SC 2.5.3 (Label in Name) visible-text extractor.
 * Intentionally does NOT skip `aria-hidden="true"` elements because speech-input
 * users still see text rendered inside `aria-hidden="true"` (such as U+1D54F `𝕏`
 * or an inactive locale token). Ignores only `<svg>`, `[hidden]`, `.sr-only`,
 * `display: none`, and non-alphanumeric punctuation/symbols.
 */
function getHardenedVisibleButtonText(button: HTMLButtonElement): string {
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
        elem.tagName.toLowerCase() === "svg" ||
        elem.tagName.toLowerCase() === "kbd"
      ) {
        return "";
      }
      let out = "";
      for (const child of elem.childNodes) {
        out += collect(child);
      }
      return out;
    }
    return "";
  };
  return collect(button).replace(/\s+/g, " ").trim();
}

function getComputedAccessibleName(button: HTMLButtonElement): string {
  const ariaLabel = button.getAttribute("aria-label");
  if (ariaLabel?.trim()) {
    return ariaLabel.replace(/\s+/g, " ").trim();
  }
  const collect = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent ?? "";
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as Element;
      if (
        elem.getAttribute("aria-hidden") === "true" ||
        elem.hasAttribute("hidden") ||
        (elem as HTMLElement).style?.display === "none" ||
        elem.tagName.toLowerCase() === "svg"
      ) {
        return "";
      }
      let out = "";
      for (const child of elem.childNodes) {
        out += collect(child);
      }
      return out;
    }
    return "";
  };
  return collect(button).replace(/\s+/g, " ").trim();
}

function assertAllButtonsMatchSC253(container: ParentNode, contextLabel: string): void {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
  for (const btn of buttons) {
    if (btn.hidden || btn.closest("[hidden]") !== null) continue;
    const visibleText = getHardenedVisibleButtonText(btn);
    if (!/[\p{L}\p{N}]/u.test(visibleText)) continue;
    const accessibleName = getComputedAccessibleName(btn);
    expect(
      accessibleName,
      `[${contextLabel}] button#${btn.id || "(no-id)"} accessible name "${accessibleName}" must contain visible text "${visibleText}" (WCAG 2.2 SC 2.5.3)`,
    ).toContain(visibleText);
  }
}

describe("WCAG 2.2 SC 2.5.3 hardened accessible name guards", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("catches visually rendered letters or digits inside aria-hidden='true' (e.g. U+1D54F 𝕏 or hidden locale spans)", () => {
    const xGlyphBtn = document.createElement("button");
    xGlyphBtn.type = "button";
    xGlyphBtn.setAttribute("aria-label", "X — open share in a new tab");
    const fakeGlyph = document.createElement("span");
    fakeGlyph.setAttribute("aria-hidden", "true");
    fakeGlyph.textContent = "𝕏";
    xGlyphBtn.appendChild(fakeGlyph);

    expect(getHardenedVisibleButtonText(xGlyphBtn)).toBe("𝕏");
    expect(getComputedAccessibleName(xGlyphBtn)).not.toContain(
      getHardenedVisibleButtonText(xGlyphBtn),
    );

    const hiddenTokenBtn = document.createElement("button");
    hiddenTokenBtn.type = "button";
    hiddenTokenBtn.setAttribute("aria-label", "עב — החלפת שפה לאנגלית");
    const he = document.createElement("span");
    he.textContent = "עב";
    const en = document.createElement("span");
    en.setAttribute("aria-hidden", "true");
    en.textContent = "EN";
    hiddenTokenBtn.append(he, " ", en);

    expect(getHardenedVisibleButtonText(hiddenTokenBtn)).toBe("עב EN");
    expect(getComputedAccessibleName(hiddenTokenBtn)).not.toContain(
      getHardenedVisibleButtonText(hiddenTokenBtn),
    );
  });

  it("ensures Daily Hub Archive calendar buttons (including unplayed today, completed, and missed cells) satisfy SC 2.5.3 in both Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      localStorage.clear();

      // Seed one completed past day (2026-12-15) while leaving today (2026-12-31) unplayed
      recordDailyChallengeResult(
        {
          dateKey: "2026-12-15",
          puzzleNumber: 349,
          score: 320,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
        },
        Date.parse("2026-12-15T18:00:00Z"),
        "IL",
      );
      const storage = loadDailyChallengeState(Date.parse("2026-12-31T12:00:00Z"), "IL");

      const modal = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-12-31",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
        onClose: vi.fn(),
      });

      const grid = root.querySelector<HTMLElement>("#daily-hub-archive-grid");
      expect(grid).not.toBeNull();

      // Unplayed today cell: visible text is "31 היום" (he) / "31 Today" (en)
      const todayBtn = grid!.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-12-31"]',
      )!;
      expect(todayBtn).not.toBeNull();
      const expectedTodayPrefix = `31 ${t("modals.daily.today")}`;
      expect(getHardenedVisibleButtonText(todayBtn)).toBe(expectedTodayPrefix);
      expect(todayBtn.getAttribute("aria-label")?.startsWith(expectedTodayPrefix)).toBe(true);

      // Completed cell: visible text is "15"
      const completedBtn = grid!.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-12-15"]',
      )!;
      expect(completedBtn).not.toBeNull();
      expect(getHardenedVisibleButtonText(completedBtn)).toBe("15");
      expect(completedBtn.getAttribute("aria-label")?.startsWith("15")).toBe(true);

      // Missed past cell: visible text is "30"
      const missedBtn = grid!.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-12-30"]',
      )!;
      expect(missedBtn).not.toBeNull();
      expect(getHardenedVisibleButtonText(missedBtn)).toBe("30");
      expect(missedBtn.getAttribute("aria-label")?.startsWith("30")).toBe(true);

      // Full modal SC 2.5.3 sweep across every visible button in Daily Hub Archive
      assertAllButtonsMatchSC253(root, `daily-hub-archive (${locale})`);

      modal.close();
    }
  });

  it("ensures Lobby host-transfer buttons (Make Host, Confirm, Cancel) satisfy SC 2.5.3 in both Hebrew and English", async () => {
    const buildLobbyRoom = (): RoomState => {
      const room = createRoomState("ABCD2", {
        hostPlays: true,
        country: "IL",
        roundsCount: 5,
        roundDurationSec: 45,
      });
      room.players["host_ABCD2"] = {
        id: "host_ABCD2",
        nickname: "Noam",
        avatarEmoji: "🦁",
        avatarColor: "indigo",
        score: 120,
        streak: 1,
        isHost: true,
        isBot: false,
        connected: true,
        ready: true,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 10,
      };
      room.players["p-maya"] = {
        id: "p-maya",
        nickname: "Maya",
        avatarEmoji: "🦊",
        avatarColor: "amber",
        score: 95,
        streak: 2,
        isHost: false,
        isBot: false,
        connected: true,
        ready: true,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 25,
      };
      return room;
    };

    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const room = buildLobbyRoom();
      const lobby = createLobbyScreen(
        room,
        "host",
        "host_ABCD2",
        "ready",
        "https://namesis.app",
        "Noam",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onUpdateNickname: vi.fn(),
          onUpdateAvatar: vi.fn(),
          onToggleReady: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onTransferHost: vi.fn(),
          onToggleRoomLock: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
          onReconnect: vi.fn(),
        },
        {
          soloMode: false,
          locale,
          relayFailoverActive: true,
        },
      );
      root.appendChild(lobby.element);

      try {
        // Initial state: Make Host button
        const makeHostBtn = lobby.element.querySelector<HTMLButtonElement>(
          '[data-transfer-host-btn][data-transfer-host-player-id="p-maya"]',
        );
        expect(makeHostBtn).not.toBeNull();
        const makeHostVisible = getHardenedVisibleButtonText(makeHostBtn!);
        expect(makeHostVisible).toBe(t("lobby.makeHost"));
        expect(makeHostBtn!.getAttribute("aria-label")?.startsWith(makeHostVisible)).toBe(true);
        assertAllButtonsMatchSC253(lobby.element, `lobby-host-transfer-initial (${locale})`);

        // Armed confirmation state: Confirm & Cancel buttons
        makeHostBtn!.click();
        const confirmBtn = lobby.element.querySelector<HTMLButtonElement>(
          '[data-confirm-transfer-host-id="p-maya"]',
        );
        const cancelBtn = lobby.element.querySelector<HTMLButtonElement>(
          '[data-cancel-transfer-host-id="p-maya"]',
        );
        expect(confirmBtn).not.toBeNull();
        expect(cancelBtn).not.toBeNull();

        const confirmVisible = getHardenedVisibleButtonText(confirmBtn!);
        expect(confirmVisible).toBe(t("lobby.transferConfirmBtn"));
        expect(confirmBtn!.getAttribute("aria-label")?.startsWith(confirmVisible)).toBe(true);

        const cancelVisible = getHardenedVisibleButtonText(cancelBtn!);
        expect(cancelVisible).toBe(t("lobby.transferCancelBtn"));
        expect(cancelBtn!.getAttribute("aria-label")?.startsWith(cancelVisible)).toBe(true);

        assertAllButtonsMatchSC253(lobby.element, `lobby-host-transfer-confirm (${locale})`);
      } finally {
        lobby.dispose();
        lobby.element.remove();
      }
    }
  });
});
