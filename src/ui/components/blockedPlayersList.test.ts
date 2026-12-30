// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@/i18n";
import {
  type BlockedPlayerInfo,
  createBlockedPlayersListController,
  formatBlockedRemainingLabel,
} from "./blockedPlayersList";

describe("blockedPlayersList", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("formatBlockedRemainingLabel", () => {
    it("uses the 45_000 ms threshold for less-than-minute, one-minute, and many-minute labels", () => {
      const now = 1_000_000;

      expect(formatBlockedRemainingLabel(now - 5_000, now)).toBe(t("lobby.blocked.lessThanMin"));
      expect(formatBlockedRemainingLabel(now, now)).toBe(t("lobby.blocked.lessThanMin"));
      expect(formatBlockedRemainingLabel(now + 45_000, now)).toBe(t("lobby.blocked.lessThanMin"));

      expect(formatBlockedRemainingLabel(now + 45_001, now)).toBe(t("lobby.blocked.oneMin"));
      expect(formatBlockedRemainingLabel(now + 60_000, now)).toBe(t("lobby.blocked.oneMin"));

      expect(formatBlockedRemainingLabel(now + 60_001, now)).toBe(
        t("lobby.blocked.manyMins", { mins: 2 }),
      );
      expect(formatBlockedRemainingLabel(now + 5 * 60_000, now)).toBe(
        t("lobby.blocked.manyMins", { mins: 5 }),
      );
    });
  });

  describe("createBlockedPlayersListController", () => {
    it("filters expired entries and invokes onEmpty when none remain active", () => {
      const now = Date.now();
      const onEmpty = vi.fn();
      const onRender = vi.fn();
      const setTimeoutSpy = vi.spyOn(window, "setTimeout");

      const controller = createBlockedPlayersListController({
        initialBlockedPlayers: [
          { playerId: "p_expired", nickname: "Expired", expiresAt: now },
          { playerId: "p_past", nickname: "Past", expiresAt: now - 10_000 },
        ],
        variant: "modal",
        unblockAllButtonId: "btn-modal-unblock-all-players",
        maxRefreshMs: 30_000,
        minRefreshMs: 250,
        onEmpty,
        onRender,
      });

      controller.render();

      expect(onEmpty).toHaveBeenCalledTimes(1);
      expect(onRender).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      controller.dispose();
    });

    it("renders modal variant with bdi nickname wrapping, card rows, and conditional bulk unblock", () => {
      const now = Date.now();
      const container = document.createElement("div");
      const onEmpty = vi.fn();
      const onUnblockPlayer = vi.fn();
      const onUnblockAllPlayers = vi.fn();

      const singlePlayer: BlockedPlayerInfo[] = [
        { playerId: "p_expired", nickname: "Gone", expiresAt: now - 1 },
        { playerId: "p_1", nickname: "Tomer", expiresAt: now + 90_000 },
      ];

      const controller = createBlockedPlayersListController({
        initialBlockedPlayers: singlePlayer,
        variant: "modal",
        unblockAllButtonId: "btn-modal-unblock-all-players",
        maxRefreshMs: 30_000,
        minRefreshMs: 250,
        onEmpty,
        onRender: (headerRow, rowsList) => {
          container.replaceChildren(headerRow, rowsList);
        },
        onUnblockPlayer,
        onUnblockAllPlayers,
      });

      controller.render();

      expect(onEmpty).not.toHaveBeenCalled();
      expect(container.querySelector("#btn-modal-unblock-all-players")).toBeNull();
      expect(container.querySelector("svg")).toBeNull();

      const list = container.querySelector("ul");
      expect(list?.className).toBe("space-y-2");

      const rows = container.querySelectorAll<HTMLLIElement>("li[data-blocked-player-id]");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.dataset["blockedPlayerId"]).toBe("p_1");
      expect(rows[0]?.className).toContain("rounded-xl");
      expect(rows[0]?.querySelector("bdi")?.textContent).toBe("Tomer");

      const unblockBtn = container.querySelector<HTMLButtonElement>(
        'button[data-unblock-player-id="p_1"]',
      );
      expect(unblockBtn).not.toBeNull();
      unblockBtn?.click();
      expect(onUnblockPlayer).toHaveBeenCalledWith("p_1");

      // Update to 2 active players -> bulk unblock button appears
      controller.update([
        { playerId: "p_1", nickname: "Tomer", expiresAt: now + 90_000 },
        { playerId: "p_2", nickname: "Maya", expiresAt: now + 180_000 },
      ]);

      const unblockAllBtn = container.querySelector<HTMLButtonElement>(
        "#btn-modal-unblock-all-players",
      );
      expect(unblockAllBtn).not.toBeNull();
      expect(unblockAllBtn?.className).toContain("px-3.5");
      unblockAllBtn?.click();
      expect(onUnblockAllPlayers).toHaveBeenCalledTimes(1);

      controller.dispose();
    });

    it("renders banner variant with alert icon, single-span row text, and hides bulk unblock when callback is omitted", () => {
      const now = Date.now();
      const container = document.createElement("div");
      const onUnblockPlayer = vi.fn();

      const controller = createBlockedPlayersListController({
        initialBlockedPlayers: [
          { playerId: "p_1", nickname: "Tomer", expiresAt: now + 30_000 },
          { playerId: "p_2", nickname: "Maya", expiresAt: now + 120_000 },
        ],
        variant: "banner",
        unblockAllButtonId: "btn-unblock-all-players",
        maxRefreshMs: 15_000,
        minRefreshMs: 0,
        onEmpty: vi.fn(),
        onRender: (headerRow, rowsList) => {
          container.replaceChildren(headerRow, rowsList);
        },
        onUnblockPlayer,
      });

      controller.render();

      // Header includes TriangleAlert SVG icon, but bulk unblock is hidden without onUnblockAllPlayers
      expect(container.querySelector("svg")).not.toBeNull();
      expect(container.querySelector("#btn-unblock-all-players")).toBeNull();

      const list = container.querySelector("ul");
      expect(list?.className).toBe("space-y-1.5");

      const firstRow = container.querySelector<HTMLLIElement>('li[data-blocked-player-id="p_1"]');
      expect(firstRow).not.toBeNull();
      expect(firstRow?.querySelector("bdi")).toBeNull();
      expect(firstRow?.querySelector("span")?.textContent).toBe(
        `Tomer · ${t("lobby.blocked.lessThanMin")}`,
      );

      controller.dispose();
    });

    it("enforces 15_000 ms (banner) and 30_000 ms (modal) refresh timer caps and minRefreshMs floor", () => {
      const now = Date.now();
      const setTimeoutSpy = vi.spyOn(window, "setTimeout");

      // Banner: 15_000 ms max, 0 ms min
      const bannerController = createBlockedPlayersListController({
        initialBlockedPlayers: [{ playerId: "p_1", nickname: "A", expiresAt: now + 120_000 }],
        variant: "banner",
        unblockAllButtonId: "btn-unblock-all-players",
        maxRefreshMs: 15_000,
        minRefreshMs: 0,
        onEmpty: vi.fn(),
        onRender: vi.fn(),
      });

      bannerController.render();
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 15_000);

      // Soonest expiry 10ms away -> 10 + 50 = 60ms (no 250ms floor)
      bannerController.update([{ playerId: "p_1", nickname: "A", expiresAt: now + 10 }]);
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 60);
      bannerController.dispose();

      // Modal: 30_000 ms max, 250 ms min
      const modalController = createBlockedPlayersListController({
        initialBlockedPlayers: [{ playerId: "p_1", nickname: "A", expiresAt: now + 120_000 }],
        variant: "modal",
        unblockAllButtonId: "btn-modal-unblock-all-players",
        maxRefreshMs: 30_000,
        minRefreshMs: 250,
        onEmpty: vi.fn(),
        onRender: vi.fn(),
      });

      modalController.render();
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 30_000);

      // Soonest expiry 10ms away -> floored at 250ms
      modalController.update([{ playerId: "p_1", nickname: "A", expiresAt: now + 10 }]);
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 250);
      modalController.dispose();
    });

    it("auto-refreshes until entries expire and clears timers cleanly on dispose()", () => {
      const now = Date.now();
      const onEmpty = vi.fn();
      const onRender = vi.fn();
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

      const controller = createBlockedPlayersListController({
        initialBlockedPlayers: [{ playerId: "p_1", nickname: "Tomer", expiresAt: now + 1_000 }],
        variant: "banner",
        unblockAllButtonId: "btn-unblock-all-players",
        maxRefreshMs: 15_000,
        minRefreshMs: 0,
        onEmpty,
        onRender,
      });

      controller.render();
      expect(onRender).toHaveBeenCalledTimes(1);
      expect(onEmpty).not.toHaveBeenCalled();

      // Advance past expiry + 50ms buffer -> re-renders and invokes onEmpty
      vi.advanceTimersByTime(1_050);
      expect(onEmpty).toHaveBeenCalledTimes(1);

      // Re-populate and dispose before timer fires -> timer is cleared and never fires
      const nextNow = Date.now();
      controller.update([{ playerId: "p_2", nickname: "Maya", expiresAt: nextNow + 5_000 }]);
      expect(onRender).toHaveBeenCalledTimes(2);

      clearTimeoutSpy.mockClear();
      controller.dispose();
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(60_000);
      expect(onRender).toHaveBeenCalledTimes(2);
      expect(onEmpty).toHaveBeenCalledTimes(1);

      // Post-dispose render/update calls are no-ops
      controller.render();
      controller.update([{ playerId: "p_3", nickname: "Noam", expiresAt: Date.now() + 5_000 }]);
      expect(onRender).toHaveBeenCalledTimes(2);
      expect(onEmpty).toHaveBeenCalledTimes(1);
    });
  });
});
