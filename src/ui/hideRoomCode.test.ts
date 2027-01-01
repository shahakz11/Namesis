// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import type { ClientTransport, createClientTransport } from "@/network/clientTransport";
import { loadPlayerSession } from "@/network/storage/sessions";
import { STREAMER_MODE_STORAGE_KEY } from "@/network/storageKeys";
import { mountNamesisApp } from "./app";
import { createInvitePanel } from "./components/invitePanel";
import { createAppClientTransportWithBridge } from "./hostTransportBridge";
import { openRoomInviteModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

describe("Hide Room Code (Streamer Mode) toggle and masking", () => {
  let root: HTMLDivElement;

  function expectMaskedRoomCode(codeEl: HTMLElement | null): void {
    expect(codeEl).not.toBeNull();
    expect(codeEl?.dataset.masked).toBe("true");
    expect(codeEl?.hasAttribute("aria-label")).toBe(false);
    expect(codeEl?.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
    expect(codeEl?.querySelector(".sr-only")?.textContent).toBe(t("vHcMaskA"));
  }

  beforeEach(async () => {
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    await setLocale("en", { persist: false });
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    document.body.replaceChildren();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("masks room code, veils QR with click-to-reveal + reset, and keeps copy/share copying real code and URL", async () => {
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    let hidden = false;
    const panel = createInvitePanel({
      roomCode: "K7X9M",
      baseUrl: "https://namesis.app/",
      country: "US",
      hideRoomCode: hidden,
      onToggleHideRoomCode: () => {
        hidden = !hidden;
        panel.update("K7X9M", "https://namesis.app/", undefined, undefined, "US", hidden);
      },
      onNotify: vi.fn(),
      ids: {
        roomCode: "test-room-code",
        copyCodeBtn: "test-copy-code",
        qrImg: "test-qr-img",
        qrRevealBtn: "test-qr-reveal",
        copyLinkBtn: "test-copy-link",
        whatsappBtn: "test-whatsapp",
        hideCodeToggleBtn: "test-hide-toggle",
      },
    });
    root.appendChild(panel.element);

    const codeEl = root.querySelector<HTMLElement>("#test-room-code")!;
    const qrImg = root.querySelector<HTMLImageElement>("#test-qr-img")!;
    const qrRevealBtn = root.querySelector<HTMLButtonElement>("#test-qr-reveal")!;
    const hideToggle = root.querySelector<HTMLButtonElement>("#test-hide-toggle")!;
    const copyCodeBtn = root.querySelector<HTMLButtonElement>("#test-copy-code")!;
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#test-copy-link")!;
    const whatsappBtn = root.querySelector<HTMLButtonElement>("#test-whatsapp")!;

    await vi.waitFor(() => {
      expect(qrImg.hidden).toBe(false);
    });

    // Default unmasked state
    expect(codeEl.textContent).toBe("K7X9M");
    expect(codeEl.dataset.masked).toBeUndefined();
    expect(qrRevealBtn.hidden).toBe(true);
    expect(qrImg.getAttribute("aria-hidden")).toBeNull();
    expect(hideToggle.getAttribute("role")).toBe("switch");
    expect(hideToggle.getAttribute("aria-checked")).toBe("false");
    expect(hideToggle.querySelector(".namesis-switch-track")?.getAttribute("data-checked")).toBe(
      "false",
    );

    // Enable Hide Room Code
    hideToggle.click();
    expect(hideToggle.getAttribute("aria-checked")).toBe("true");
    expect(hideToggle.querySelector(".namesis-switch-track")?.getAttribute("data-checked")).toBe(
      "true",
    );
    expectMaskedRoomCode(codeEl);
    expect(qrRevealBtn.hidden).toBe(false);
    expect(qrImg.getAttribute("aria-hidden")).toBe("true");
    expect(qrImg.alt).not.toContain("K7X9M");

    // Copy Code, Copy Invite Link, and direct share still use real room code & URL
    copyCodeBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("K7X9M");

    copyLinkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenLastCalledWith("https://namesis.app/?room=K7X9M&country=US");

    whatsappBtn.click();
    expect(decodeURIComponent(String(openSpy.mock.calls.at(-1)?.[0] ?? ""))).toContain(
      "https://namesis.app/?room=K7X9M&country=US",
    );

    // Click QR veil -> temporarily reveals QR without disabling Hide Room Code
    qrRevealBtn.click();
    expect(qrRevealBtn.hidden).toBe(true);
    expect(qrImg.getAttribute("aria-hidden")).toBeNull();
    expectMaskedRoomCode(codeEl);

    // Regular update while still hidden preserves temporary reveal
    panel.update("K7X9M", "https://namesis.app/", false, true, "US", true);
    expect(qrRevealBtn.hidden).toBe(true);

    // Toggle OFF then back ON -> resets temporary QR reveal so veil returns
    hideToggle.click();
    expect(codeEl.textContent).toBe("K7X9M");
    expect(codeEl.hasAttribute("aria-label")).toBe(false);
    expect(qrRevealBtn.hidden).toBe(true);

    hideToggle.click();
    expectMaskedRoomCode(codeEl);
    expect(qrRevealBtn.hidden).toBe(false);
    expect(qrImg.getAttribute("aria-hidden")).toBe("true");

    panel.dispose();
  });

  it("keeps Hide Room Code switch accessible name stable across states in EN and HE", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const expectedLabel = t("vHc");
      let hidden = false;

      const panel = createInvitePanel({
        roomCode: "A11Y9",
        baseUrl: "https://namesis.app/",
        hideRoomCode: hidden,
        onToggleHideRoomCode: () => {
          hidden = !hidden;
          panel.update("A11Y9", "https://namesis.app/", undefined, undefined, undefined, hidden);
        },
        onNotify: vi.fn(),
        ids: { hideCodeToggleBtn: "btn-a11y-hide" },
      });

      const toggle = panel.element.querySelector<HTMLButtonElement>("#btn-a11y-hide")!;
      expect(toggle.getAttribute("role")).toBe("switch");
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(toggle.getAttribute("aria-label")).toBe(expectedLabel);
      expect(toggle.textContent?.trim()).toBe(expectedLabel);

      toggle.click();
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle.getAttribute("aria-label")).toBe(expectedLabel);
      expect(toggle.textContent?.trim()).toBe(expectedLabel);

      panel.dispose();
    }
  });

  it("resets temporary QR reveal when Room Invite modal closes and reopens", async () => {
    const openModal = () =>
      openRoomInviteModal(root, {
        roomCode: "MOD99",
        baseUrl: "https://namesis.app/",
        country: "IL",
        hideRoomCode: true,
        onToggleHideRoomCode: vi.fn(),
        onNotify: vi.fn(),
      });

    const first = openModal();
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expectMaskedRoomCode(root.querySelector<HTMLElement>("#modal-invite-room-code"));
    const firstVeil = root.querySelector<HTMLButtonElement>("#btn-modal-reveal-qr")!;
    expect(firstVeil.hidden).toBe(false);

    // Reveal QR then close modal
    firstVeil.click();
    expect(firstVeil.hidden).toBe(true);
    first.close();

    // Reopen modal -> QR veil is reset to hidden/veiled
    const second = openModal();
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expect(root.querySelector<HTMLButtonElement>("#btn-modal-reveal-qr")?.hidden).toBe(false);
    second.close();
  });

  it("updates Lobby invite card via setHideRoomCode and preserves masked state across patch()", () => {
    const room = createRoomState("LOB77", { country: "IL", hostPlays: true });
    const lobby = createLobbyScreen(
      room,
      "host",
      "p1",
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
        onNotify: vi.fn(),
        onToggleHideRoomCode: vi.fn(),
      },
      { hideRoomCode: false },
    );
    root.appendChild(lobby.element);

    expect(root.querySelector("#lobby-room-code")?.textContent).toBe("LOB77");

    lobby.setHideRoomCode?.(true);
    expectMaskedRoomCode(root.querySelector<HTMLElement>("#lobby-room-code"));
    expect(
      root
        .querySelector<HTMLButtonElement>("#btn-lobby-hide-room-code")
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    // Subsequent lobby.patch() keeps room code masked
    lobby.patch(room, "ready");
    expectMaskedRoomCode(root.querySelector<HTMLElement>("#lobby-room-code"));

    lobby.dispose();
  });

  it("skips writing ?room=<CODE> in hostTransportBridge when hideRoomCode is active while keeping savePlayerSession", () => {
    type CapturedClientCallbacks = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: CapturedClientCallbacks | null = null;
    const createTransport = ((callbacks: CapturedClientCallbacks) => {
      capturedCallbacks = callbacks;
      return {
        dispose: vi.fn(),
        send: vi.fn(),
        reconnectNow: vi.fn(),
        reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
      } as unknown as ClientTransport;
    }) as typeof createClientTransport;

    const updateUrlRoomParam = vi.fn();
    createAppClientTransportWithBridge(createTransport, {
      code: "HIDE1",
      nickname: "Nova",
      activeAvatar: { emoji: "🦊", color: "indigo" },
      hasExplicitAvatar: false,
      savedReconnectToken: undefined,
      isRejoin: false,
      allowFreshFallback: false,
      asSpectator: false,
      isDisposed: () => false,
      getScreen: () => "home",
      setScreen: vi.fn(),
      getRoom: () => null,
      getRole: () => "player",
      setRole: vi.fn(),
      getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }),
      getClientTransport: () => null,
      setPeerStatus: vi.fn(),
      setIsJoining: vi.fn(),
      setLocalPlayerId: vi.fn(),
      setReconnectOverlayVisible: vi.fn(),
      syncReconnectOverlay: vi.fn(),
      clearJoinTimeout: vi.fn(),
      clearSeatClaimTimeout: vi.fn(),
      patchLobbyView: vi.fn(),
      resetLobbyClaimPending: vi.fn(),
      clearHomeResumeSession: vi.fn(),
      clearHomeDeepLink: vi.fn(),
      isInvalidReconnectTokenReason: () => false,
      teardownTransports: vi.fn(),
      retryFreshJoin: vi.fn(),
      updateUrlRoomParam,
      shouldHideRoomCode: () => true,
      clearDeepLinkState: vi.fn(),
      setJoinRejectError: vi.fn(),
      setWireErrorOnHome: vi.fn(),
      syncHeaderChrome: vi.fn(),
      showToast: vi.fn(),
      applyIncomingRoomSync: vi.fn(),
      syncScreenView: vi.fn(),
      leaveToHome: vi.fn(),
      localizeKickReason: () => "Kicked",
      isReactionPhase: () => false,
      pushReactionBurst: vi.fn(),
      localizeWireError: (_c, m) => m,
    });

    const validToken = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
    expect(capturedCallbacks).not.toBeNull();
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_guest",
      assignedNickname: "Nova",
      reconnectToken: validToken,
      role: "player",
    });

    // URL param is stripped instead of exposing ?room=HIDE1
    expect(updateUrlRoomParam).toHaveBeenCalledWith(null);
    expect(updateUrlRoomParam).not.toHaveBeenCalledWith("HIDE1");

    // Player session is still saved for page-reload reconnection
    const saved = loadPlayerSession();
    expect(saved).not.toBeNull();
    expect(saved?.roomCode).toBe("HIDE1");
    expect(saved?.playerId).toBe("p_guest");
    expect(saved?.reconnectToken).toBe(validToken);
  });

  it("persists STREAMER_MODE_STORAGE_KEY, strips ?room= via replaceState, masks header pill, and handles blocked localStorage", async () => {
    window.history.replaceState({}, "", "/?room=OLD99");
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    const cleanup = mountNamesisApp(root);
    try {
      // Create a multiplayer host room
      const hostBtn = root.querySelector<HTMLButtonElement>("#btn-create-room");
      expect(hostBtn).not.toBeNull();
      hostBtn!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-lobby-hide-room-code")).not.toBeNull();
      });

      const lobbyToggle = root.querySelector<HTMLButtonElement>("#btn-lobby-hide-room-code")!;
      const lobbyCode = root.querySelector<HTMLElement>("#lobby-room-code")!;
      const realCode = lobbyCode.textContent ?? "";
      expect(realCode).not.toBe("••••");
      expect(realCode.length).toBeGreaterThanOrEqual(4);

      // Toggle Hide Room Code ON
      lobbyToggle.click();
      expect(window.localStorage.getItem(STREAMER_MODE_STORAGE_KEY)).toBe("true");
      expectMaskedRoomCode(lobbyCode);
      expect(replaceStateSpy).toHaveBeenCalled();
      expect(window.location.search).not.toContain("room=");

      // Header pill code label is masked and aria-label uses nav.inviteAria (no room code)
      const headerPill = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      expect(headerPill.textContent).toContain("••••");
      expect(headerPill.getAttribute("aria-label")).toBe(t("nav.inviteAria"));
      expect(headerPill.getAttribute("aria-label")).not.toContain(realCode);
    } finally {
      cleanup();
    }

    // Re-mount with blocked localStorage (SecurityError) -> falls back to false without throwing
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    const cleanup2 = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-lobby-hide-room-code")).not.toBeNull();
      });
      const toggle = root.querySelector<HTMLButtonElement>("#btn-lobby-hide-room-code")!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(() => toggle.click()).not.toThrow();
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    } finally {
      cleanup2();
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});
