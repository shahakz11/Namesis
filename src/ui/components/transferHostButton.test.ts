// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/i18n";
import type { Player } from "@/types";
import { createKickConfirmationController } from "./kickPlayerButton";
import {
  createStandingsTransferControls,
  createTransferConfirmPrompt,
  createTransferHostConfirmationController,
  createTransferHostControls,
  isTransferEligiblePlayer,
} from "./transferHostButton";

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "p-maya",
    nickname: "Maya",
    isHost: false,
    isBot: false,
    score: 100,
    streak: 0,
    bestRarityCount: null,
    firstPlaceCount: 0,
    connected: true,
    joinedMidRound: false,
    validRounds: 0,
    ...overrides,
  };
}

describe("transferHostButton", () => {
  beforeEach(async () => {
    await setLocale("en");
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("evaluates player and room-context transfer eligibility strictly", () => {
    const humanGuest = makePlayer();
    const hostPlayer = makePlayer({ id: "host-1", isHost: true });
    const botPlayer = makePlayer({ id: "bot-1", isBot: true });
    const disconnectedGuest = makePlayer({ id: "p-off", connected: false });

    expect(isTransferEligiblePlayer(humanGuest)).toBe(true);
    expect(isTransferEligiblePlayer(hostPlayer)).toBe(false);
    expect(isTransferEligiblePlayer(botPlayer)).toBe(false);
    expect(isTransferEligiblePlayer(disconnectedGuest)).toBe(false);

    const validContext = {
      isHost: true,
      soloMode: false,
      dailyChallenge: false,
      relayFailoverActive: true,
      hasOnTransferHost: true,
    };
    expect(isTransferEligiblePlayer(humanGuest, validContext)).toBe(true);
    expect(isTransferEligiblePlayer(humanGuest, { ...validContext, isHost: false })).toBe(false);
    expect(isTransferEligiblePlayer(humanGuest, { ...validContext, soloMode: true })).toBe(false);
    expect(isTransferEligiblePlayer(humanGuest, { ...validContext, dailyChallenge: true })).toBe(
      false,
    );
    expect(
      isTransferEligiblePlayer(humanGuest, { ...validContext, relayFailoverActive: false }),
    ).toBe(false);
    expect(
      isTransferEligiblePlayer(humanGuest, { ...validContext, hasOnTransferHost: false }),
    ).toBe(false);
  });

  it("handles two-tap confirmation, Cancel focus restoration, Escape dismissal, and outside pointerdown", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const player = makePlayer();
    const onTransferHost = vi.fn();

    const render = (focusConfirmForId?: string, focusTriggerForId?: string): void => {
      container.innerHTML = "";
      const row = document.createElement("div");
      row.dataset.rowId = player.id;
      row.appendChild(
        createTransferHostControls({
          player,
          controller,
          onTransferHost,
          variant: "labeled",
        }),
      );
      if (controller.isArmed(player.id)) {
        row.appendChild(createTransferConfirmPrompt(player.nickname));
      }
      container.appendChild(row);
      controller.applyFocus(container, focusConfirmForId, focusTriggerForId);
    };

    const controller = createTransferHostConfirmationController({
      enabled: true,
      container,
      getArmedRow: (playerId) => container.querySelector(`[data-row-id="${playerId}"]`),
      onStateChange: (change) => {
        render(change.focusConfirmForId, change.focusTriggerForId);
      },
    });

    render();

    // Tap 1: arm transfer -> focuses Confirm button and renders <bdi> prompt
    const triggerBtn = container.querySelector<HTMLButtonElement>(
      '[data-transfer-host-player-id="p-maya"]',
    );
    expect(triggerBtn).not.toBeNull();
    triggerBtn?.click();

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-confirm-transfer-host-id="p-maya"]',
    );
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[data-cancel-transfer-host-id="p-maya"]',
    );
    expect(confirmBtn).not.toBeNull();
    expect(cancelBtn).not.toBeNull();
    expect(document.activeElement).toBe(confirmBtn);
    expect(container.querySelector('[data-transfer-confirm-prompt="true"] bdi')?.textContent).toBe(
      "Maya",
    );

    // Cancel restores focus to trigger button
    cancelBtn?.click();
    expect(controller.getArmedPlayerId()).toBeNull();
    expect(onTransferHost).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      container.querySelector('[data-transfer-host-player-id="p-maya"]'),
    );

    // Re-arm and dismiss with Escape while focus is inside armed row -> restores focus
    container.querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')?.click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(controller.getArmedPlayerId()).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-transfer-host-player-id="p-maya"]'),
    );

    // Re-arm and ignore Escape while typing in an unfocused <input>
    container.querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')?.click();
    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(controller.getArmedPlayerId()).toBe("p-maya");

    // Outside pointerdown dismisses without stealing focus
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(controller.getArmedPlayerId()).toBeNull();
    expect(document.activeElement).toBe(externalInput);

    // Re-arm and confirm -> calls onTransferHost once and resets
    container.querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p-maya"]')?.click();
    container.querySelector<HTMLButtonElement>('[data-confirm-transfer-host-id="p-maya"]')?.click();
    expect(onTransferHost).toHaveBeenCalledTimes(1);
    expect(onTransferHost).toHaveBeenCalledWith("p-maya");
    expect(controller.getArmedPlayerId()).toBeNull();

    controller.dispose();
  });

  it("renders compact 44px icon-only button, auto-cancels on disconnect, and stays mutually exclusive with kick", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const player = makePlayer();
    const onTransferHost = vi.fn();

    const transferController = createTransferHostConfirmationController({
      enabled: true,
      container,
      getArmedRow: (id) => container.querySelector(`[data-row-id="${id}"]`),
      onStateChange: (change) => {
        if (change.reason === "arm") {
          kickController.reset();
        }
      },
    });

    const kickController = createKickConfirmationController({
      enabled: true,
      container,
      getArmedRow: (id) => container.querySelector(`[data-row-id="${id}"]`),
      onStateChange: (change) => {
        if (change.reason === "arm") {
          transferController.reset();
        }
      },
    });

    const compactBtn = createTransferHostControls({
      player,
      controller: transferController,
      onTransferHost,
      variant: "compact",
    });
    expect(compactBtn.className).toContain("min-h-[44px]");
    expect(compactBtn.className).toContain("min-w-[44px]");
    expect(compactBtn.getAttribute("aria-label")).toContain("Maya");
    expect(compactBtn.textContent).toBe("");

    // Arming kick then arming transfer disarms kick (and vice versa)
    kickController.arm(player.id);
    expect(kickController.isArmed(player.id)).toBe(true);
    transferController.arm(player.id);
    expect(transferController.isArmed(player.id)).toBe(true);
    expect(kickController.isArmed(player.id)).toBe(false);

    kickController.arm(player.id);
    expect(kickController.isArmed(player.id)).toBe(true);
    expect(transferController.isArmed(player.id)).toBe(false);

    // Reconcile auto-cancels when target disconnects
    transferController.arm(player.id);
    expect(transferController.reconcile([makePlayer({ connected: false })])).toBe(true);
    expect(transferController.getArmedPlayerId()).toBeNull();

    // Standings helper guards by canHostTransfer and eligibility
    expect(
      createStandingsTransferControls({
        player,
        canHostTransfer: false,
        controller: transferController,
        onTransferHost,
      }).controls,
    ).toBeNull();
    expect(
      createStandingsTransferControls({
        player,
        canHostTransfer: true,
        controller: transferController,
        onTransferHost,
      }).controls,
    ).not.toBeNull();

    kickController.dispose();
    transferController.dispose();
  });
});
