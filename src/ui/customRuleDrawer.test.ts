// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { extractRulePresetFromUrl, saveRulePreset } from "@/network/rulePresets";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,"),
  },
  toDataURL: vi.fn(async () => "data:image/png;base64,"),
}));

describe("Host Lobby Custom Rule Drawer — collapsible rules & subtle preset sharing", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("en");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  function mountHostLobby(country: "IL" | "US" = "IL") {
    const room = createRoomState("CUST1", {
      country,
      constraintMode: "custom",
      customConstraintPool: [...getAllActiveConstraintIds(country)],
    });
    const onUpdateSettings = vi.fn((patch) => {
      room.settings = { ...room.settings, ...patch };
      lobby.patch(room, "ready");
    });
    const onNotify = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
    );
    root.appendChild(lobby.element);
    return { room, lobby, onUpdateSettings, onNotify };
  }

  it("collapses the 17 rule checkboxes by default in Custom mode and toggles expand/collapse with aria-expanded", () => {
    const { room, lobby } = mountHostLobby("IL");
    try {
      const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-custom-rules");
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");

      expect(toggleBtn).not.toBeNull();
      expect(ruleList).not.toBeNull();
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn?.getAttribute("aria-controls")).toBe("custom-rule-list-container");
      expect(toggleBtn?.className).toContain("min-h-[44px]");
      expect(toggleBtn?.textContent).toContain("Edit rules (17)");
      expect(ruleList?.hidden).toBe(true);
      expect(ruleList?.classList.contains("hidden")).toBe(true);

      // Expand
      toggleBtn!.click();
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(ruleList?.hidden).toBe(false);
      expect(ruleList?.classList.contains("hidden")).toBe(false);
      expect(ruleList?.querySelectorAll('input[type="checkbox"]')).toHaveLength(17);

      // Collapse again
      toggleBtn!.click();
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
      expect(ruleList?.hidden).toBe(true);
      expect(ruleList?.classList.contains("hidden")).toBe(true);

      // Expand, switch to Classic, then back to Custom -> resets to collapsed
      toggleBtn!.click();
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
      room.settings = { ...room.settings, constraintMode: "classic" };
      lobby.patch(room, "ready");
      room.settings = { ...room.settings, constraintMode: "custom" };
      lobby.patch(room, "ready");
      expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
      expect(ruleList?.hidden).toBe(true);
    } finally {
      lobby.dispose();
    }
  });

  it("demotes preset sharing to a subtle Copy preset link button + overflow menu while keeping Room Invite brand-colored", async () => {
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { lobby } = mountHostLobby("IL");
    try {
      // Room Invite panel remains the sole brand-colored share bar
      const inviteShareRow = root.querySelector<HTMLElement>('[data-share-variant="brand"]');
      expect(inviteShareRow).not.toBeNull();
      const inviteWa = inviteShareRow?.querySelector<HTMLButtonElement>(
        '[data-share-channel="whatsapp"]',
      );
      const inviteTg = inviteShareRow?.querySelector<HTMLButtonElement>(
        '[data-share-channel="telegram"]',
      );
      expect(inviteWa?.className).toContain("bg-emerald-700");
      expect(inviteTg?.className).toContain("bg-indigo-600");

      // Custom drawer uses subtle Copy preset link + collapsed overflow menu
      const copyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")!;
      const moreBtn = root.querySelector<HTMLButtonElement>("#btn-custom-preset-share-more")!;
      const overflow = root.querySelector<HTMLElement>("#custom-preset-share-overflow")!;
      const presetShareRow = root.querySelector<HTMLElement>("#custom-preset-share-row")!;

      expect(copyBtn.className).toContain("min-h-[44px]");
      expect(copyBtn.className).not.toContain("bg-emerald-700");
      expect(copyBtn.className).not.toContain("bg-indigo-600");
      expect(copyBtn.textContent?.trim()).toBe(t("lobby.custom.copyPresetLink"));

      expect(moreBtn.className).toContain("min-h-[44px]");
      expect(moreBtn.className).toContain("min-w-[44px]");
      expect(moreBtn.getAttribute("aria-label")).toBe(t("lobby.custom.shareMoreAria"));
      expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
      expect(moreBtn.getAttribute("aria-controls")).toBe("custom-preset-share-overflow");
      expect(overflow.hidden).toBe(true);

      // Copy preset link works directly without opening overflow
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(extractRulePresetFromUrl(String(writeText.mock.calls[0]?.[0] ?? ""))).not.toBeNull();
      expect(copyBtn.dataset.copied).toBe("true");

      // Open overflow menu -> subtle neutral buttons with >= 44px height
      moreBtn.click();
      expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
      expect(overflow.hidden).toBe(false);
      expect(presetShareRow.dataset.shareVariant).toBe("subtle");

      for (const id of [
        "#btn-share-preset-whatsapp",
        "#btn-share-preset-telegram",
        "#btn-share-preset-x",
      ]) {
        const btn = root.querySelector<HTMLButtonElement>(id)!;
        expect(btn.className).toContain("min-h-[44px]");
        expect(btn.className).not.toContain("bg-emerald-700");
        expect(btn.className).not.toContain("bg-indigo-600");
      }

      // Escape closes overflow menu and restores focus to trigger
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
      expect(overflow.hidden).toBe(true);
      expect(document.activeElement).toBe(moreBtn);

      // Re-open and dismiss by clicking outside
      moreBtn.click();
      expect(overflow.hidden).toBe(false);
      document.body.click();
      expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
      expect(overflow.hidden).toBe(true);
    } finally {
      lobby.dispose();
    }
  });

  it("updates rule counts, toggle label, and saved preset chips on country switch in both collapsed and expanded states", () => {
    saveRulePreset({ name: "IL Pack", country: "IL", ruleIds: ["starts_alef", "unisex"] });
    saveRulePreset({
      name: "US Pack",
      country: "US",
      ruleIds: ["starts_a", "ends_vowel", "unisex"],
    });

    const { room, lobby } = mountHostLobby("IL");
    try {
      const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-custom-rules")!;
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container")!;

      // Collapsed state: IL preset chip visible, 17 selected
      expect(ruleList.hidden).toBe(true);
      expect(root.querySelector("#custom-preset-chips-list")?.textContent).toContain("IL Pack");
      expect(toggleBtn.textContent).toContain("Edit rules (17)");

      // Switch to US while collapsed
      room.settings = {
        ...room.settings,
        country: "US",
        customConstraintPool: ["starts_a", "ends_vowel", "unisex"],
      };
      lobby.patch(room, "ready");

      expect(ruleList.hidden).toBe(true);
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toContain("3");
      expect(toggleBtn.textContent).toContain("Edit rules (3)");
      expect(root.querySelector("#custom-preset-chips-list")?.textContent).toContain("US Pack");
      expect(root.querySelector("#custom-preset-chips-list")?.textContent).not.toContain("IL Pack");

      // Expand and switch back to IL
      toggleBtn.click();
      expect(ruleList.hidden).toBe(false);

      room.settings = {
        ...room.settings,
        country: "IL",
        customConstraintPool: ["starts_alef", "unisex"],
      };
      lobby.patch(room, "ready");

      expect(ruleList.hidden).toBe(false);
      expect(toggleBtn.textContent).toContain("Edit rules (2)");
      expect(root.querySelector("#custom-preset-chips-list")?.textContent).toContain("IL Pack");
      expect(root.querySelector<HTMLInputElement>("#custom-rule-starts_alef")?.checked).toBe(true);
      expect(root.querySelector<HTMLInputElement>("#custom-rule-unisex")?.checked).toBe(true);
    } finally {
      lobby.dispose();
    }
  });

  it("renders Hebrew RTL localization cleanly across collapsed and expanded controls", async () => {
    await setLocale("he");
    const { lobby } = mountHostLobby("IL");
    try {
      const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer")!;
      const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-custom-rules")!;
      const copyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")!;
      const moreBtn = root.querySelector<HTMLButtonElement>("#btn-custom-preset-share-more")!;

      expect(drawer.getAttribute("dir")).toBe("rtl");
      expect(copyBtn.textContent?.trim()).toBe("העתק קישור לפריסט");
      expect(moreBtn.getAttribute("aria-label")).toBe("אפשרויות שיתוף נוספות");
      expect(toggleBtn.textContent).toContain("עריכת חוקים (17)");
    } finally {
      lobby.dispose();
    }
  });
});
