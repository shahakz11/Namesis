// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("canvas-confetti", () => ({
  default: Object.assign(vi.fn(), { reset: vi.fn() }),
}));

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => undefined),
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("@/network/clientTransport", () => ({
  createClientTransport: vi.fn(),
}));

vi.mock("@/network/hostTransport", () => ({
  createHostTransport: vi.fn(),
}));

import { createRoomState, sanitizeRoomForPeer } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { type ClientTransport, createClientTransport } from "@/network/clientTransport";
import {
  createHostTransport,
  type HostTransport,
  type HostTransportCallbacks,
} from "@/network/hostTransport";
import { buildRulePresetUrl } from "@/network/rulePresets";
import { mountNamesisApp } from "./app";
import { saveShadowGuess } from "./shadowGuessStore";

type ClientCallbacks = Parameters<typeof createClientTransport>[0];

function setupDefaultHostTransportMock(): void {
  vi.mocked(createHostTransport).mockImplementation((callbacks: HostTransportCallbacks) => {
    const transport: HostTransport = {
      start: vi.fn(() => {
        callbacks.onPeerStatusChange("ready", "DRAFT1");
      }),
      broadcast: vi.fn(),
      kickPeer: vi.fn(),
      reconnect: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HostTransport;
    return transport;
  });
}

function createMockClientTransport(onCapture: (cb: ClientCallbacks) => void): void {
  vi.mocked(createClientTransport).mockImplementation((callbacks: ClientCallbacks) => {
    onCapture(callbacks);
    return {
      connect: vi.fn(),
      submitGuess: vi.fn(() => true),
      sendReaction: vi.fn(() => true),
      sendRematchReady: vi.fn(() => true),
      claimSeat: vi.fn(() => true),
      updateNickname: vi.fn(() => true),
      reconnect: vi.fn(),
      dispose: vi.fn(),
    } as unknown as ClientTransport;
  });
}

describe("Live locale switch draft preservation (#inp-shadow-guess & #inp-custom-preset-name)", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("he", { persist: false, includeDeferred: true });
    root = document.createElement("div");
    document.body.replaceChildren(root);
    setupDefaultHostTransportMock();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    await setLocale("he", { persist: false, includeDeferred: true });
    document.body.replaceChildren();
  });

  it("preserves #inp-custom-preset-name typed draft and cleared pre-filled value across live HE/EN switches", async () => {
    const presetUrl = buildRulePresetUrl(
      "https://namesis.netlify.app/",
      {
        country: "IL",
        ruleIds: ["starts_alef", "unisex"],
        name: "סט מקורי",
      },
      "he",
    );
    expect(presetUrl).not.toBeNull();
    const parsed = new URL(presetUrl!);
    window.history.replaceState({}, "", `${parsed.pathname}${parsed.search}`);

    const dispose = mountNamesisApp(root);
    try {
      // Wait for async imported preset banner mount and host room with pre-filled preset name
      await vi.waitFor(() => {
        expect(root.querySelector<HTMLButtonElement>("#btn-host-imported-preset")).not.toBeNull();
      });
      root.querySelector<HTMLButtonElement>("#btn-host-imported-preset")!.click();

      await vi.waitFor(() => {
        expect(root.querySelector<HTMLInputElement>("#inp-custom-preset-name")).not.toBeNull();
      });
      const presetInputBefore = root.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      expect(presetInputBefore.value).toBe("סט מקורי");

      // 1. Edit draft and switch HE -> EN
      presetInputBefore.value = "חבילת ערב";
      presetInputBefore.dispatchEvent(new Event("input", { bubbles: true }));

      await setLocale("en", { persist: false, includeDeferred: true });
      const presetInputEn = root.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      expect(presetInputEn).not.toBeNull();
      expect(presetInputEn.value).toBe("חבילת ערב");

      // 2. Clear the pre-filled/edited preset name to empty string and switch EN -> HE
      presetInputEn.value = "";
      presetInputEn.dispatchEvent(new Event("input", { bubbles: true }));

      await setLocale("he", { persist: false, includeDeferred: true });
      const presetInputHeCleared = root.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      expect(presetInputHeCleared).not.toBeNull();
      expect(presetInputHeCleared.value).toBe("");
    } finally {
      dispose();
    }
  });

  it("preserves #inp-shadow-guess draft and live validation state across live HE/EN switches", async () => {
    let capturedClientCallbacks: ClientCallbacks | null = null;
    createMockClientTransport((cb) => {
      capturedClientCallbacks = cb;
    });

    const dispose = mountNamesisApp(root);
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      roomInput.value = "SPEC1";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "צופה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("#btn-join-spectator")!.click();

      await vi.waitFor(() => {
        expect(capturedClientCallbacks).not.toBeNull();
      });

      const inputRoom = createRoomState("SPEC1", { country: "IL", roundsCount: 5 });
      inputRoom.phase = "input";
      inputRoom.round = 1;
      inputRoom.constraint = "starts_alef";
      inputRoom.roundRemainingMs = 30_000;
      inputRoom.roundEndsAt = Date.now() + 30_000;
      inputRoom.players = {
        p_1: {
          id: "p_1",
          nickname: "מארח",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      };
      inputRoom.spectators = {
        spec_1: { id: "spec_1", nickname: "צופה", connected: true, joinedAt: 100 },
      };

      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        accepted: true,
        playerId: "spec_1",
        role: "spectator",
        room: sanitizeRoomForPeer(inputRoom, "spec_1"),
      });

      // Enter a valid shadow guess draft (starts with Alef) and verify live button state
      const shadowInputHe = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      expect(shadowInputHe).not.toBeNull();
      shadowInputHe.value = "אבישג";
      shadowInputHe.dispatchEvent(new Event("input", { bubbles: true }));
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")
          ?.getAttribute("aria-disabled"),
      ).toBeNull();

      // Switch HE -> EN: draft and enabled lock button state must be preserved
      await setLocale("en", { persist: false, includeDeferred: true });
      const shadowInputEn = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      expect(shadowInputEn).not.toBeNull();
      expect(shadowInputEn.value).toBe("אבישג");
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")
          ?.getAttribute("aria-disabled"),
      ).toBeNull();

      // Enter an invalid draft (does not start with Alef) and switch EN -> HE: blocked state must be preserved
      shadowInputEn.value = "דניאל";
      shadowInputEn.dispatchEvent(new Event("input", { bubbles: true }));
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")
          ?.getAttribute("aria-disabled"),
      ).toBe("true");

      await setLocale("he", { persist: false, includeDeferred: true });
      const shadowInputHeInvalid = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      expect(shadowInputHeInvalid.value).toBe("דניאל");
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")
          ?.getAttribute("aria-disabled"),
      ).toBe("true");
    } finally {
      dispose();
    }
  });

  it("preserves clearing an edit-mode #inp-shadow-guess value across a live locale switch", async () => {
    let capturedClientCallbacks: ClientCallbacks | null = null;
    createMockClientTransport((cb) => {
      capturedClientCallbacks = cb;
    });

    // Pre-seed a locked shadow guess for SPEC2 round 1
    saveShadowGuess("SPEC2", 1, "אבישג");

    const dispose = mountNamesisApp(root);
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      roomInput.value = "SPEC2";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "צופה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("#btn-join-spectator")!.click();

      await vi.waitFor(() => {
        expect(capturedClientCallbacks).not.toBeNull();
      });

      const inputRoom = createRoomState("SPEC2", { country: "IL", roundsCount: 5 });
      inputRoom.phase = "input";
      inputRoom.round = 1;
      inputRoom.constraint = "starts_alef";
      inputRoom.roundRemainingMs = 30_000;
      inputRoom.roundEndsAt = Date.now() + 30_000;
      inputRoom.players = {
        p_1: {
          id: "p_1",
          nickname: "מארח",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      };
      inputRoom.spectators = {
        spec_2: { id: "spec_2", nickname: "צופה", connected: true, joinedAt: 100 },
      };

      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        accepted: true,
        playerId: "spec_2",
        role: "spectator",
        room: sanitizeRoomForPeer(inputRoom, "spec_2"),
      });

      // Enter edit mode on the locked shadow guess, then clear the input to ""
      const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")!;
      expect(editBtn).not.toBeNull();
      editBtn.click();

      const editInput = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      expect(editInput.value).toBe("אבישג");
      editInput.value = "";
      editInput.dispatchEvent(new Event("input", { bubbles: true }));

      // Switch HE -> EN: edit form must remain open with cleared "" value and disabled submit button
      await setLocale("en", { persist: false, includeDeferred: true });
      const editInputAfter = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
      expect(editInputAfter).not.toBeNull();
      expect(editInputAfter.value).toBe("");
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")
          ?.getAttribute("aria-disabled"),
      ).toBe("true");
    } finally {
      dispose();
    }
  });
});
