/**
 * Tests for genuine async dynamic `import()` loading of deferred screens,
 * transports, modals, avatarPicker, and nameInsightsCard (with the lazy
 * module cache cleared before each test).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nameInsights from "@/data/nameInsights";
import { createRoomState } from "@/engine";
import * as clientTransport from "@/network/clientTransport";
import * as hostTransport from "@/network/hostTransport";
import { mountNamesisApp } from "@/ui/app";
import * as avatarPicker from "@/ui/components/avatarPicker";
import * as nameInsightsCard from "@/ui/components/nameInsightsCard";
import {
  avatarPickerLoader,
  clientTransportLoader,
  hostTransportLoader,
  lobbyScreenLoader,
  modalsLoader,
  nameInsightsCardLoader,
  registerLoadedDeferredModules,
  resetLoadedDeferredModules,
} from "@/ui/lazyModules";
import * as modals from "@/ui/modals";
import * as countdown from "@/ui/screens/countdown";
import * as input from "@/ui/screens/input";
import * as lobby from "@/ui/screens/lobby";
import * as podium from "@/ui/screens/podium";
import * as results from "@/ui/screens/results";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("async chunk loaders and race-free guards", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetLoadedDeferredModules();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    // Restore cache for any subsequent tests in the same worker
    registerLoadedDeferredModules({
      lobby,
      countdown,
      input,
      results,
      podium,
      modals,
      hostTransport,
      clientTransport,
      avatarPicker,
      nameInsightsCard,
      nameInsights,
    });
  });

  it("loads Home screen synchronously without loading deferred screens, modals, transports, or avatarPicker", () => {
    const dispose = mountNamesisApp(root);

    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#btn-create-room")).not.toBeNull();
    expect(root.querySelector("#btn-home-avatar-toggle")).not.toBeNull();

    // Deferred modules must remain unloaded on landing
    expect(lobbyScreenLoader.get()).toBeNull();
    expect(hostTransportLoader.get()).toBeNull();
    expect(clientTransportLoader.get()).toBeNull();
    expect(modalsLoader.get()).toBeNull();
    expect(avatarPickerLoader.get()).toBeNull();
    expect(nameInsightsCardLoader.get()).toBeNull();

    dispose();
  });

  it("lazily loads avatarPicker on Home toggle click and preserves aria-expanded", async () => {
    const dispose = mountNamesisApp(root);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle");
    const slot = root.querySelector<HTMLElement>("#home-avatar-picker");
    expect(toggleBtn).not.toBeNull();
    expect(slot).not.toBeNull();
    if (!toggleBtn || !slot) return;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(slot.hidden).toBe(true);
    expect(slot.children.length).toBe(0);

    toggleBtn.click();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    await vi.waitFor(() => {
      expect(slot.hidden).toBe(false);
    });
    expect(slot.querySelector('[data-avatar-emoji-option="🚀"]')).not.toBeNull();
    expect(avatarPickerLoader.get()).not.toBeNull();

    // Closing hides picker cleanly
    toggleBtn.click();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(slot.hidden).toBe(true);

    dispose();
  });

  it("lazily loads How to Play modal on click and cancels if app is disposed while loading", async () => {
    let resolveModal!: (mod: typeof modals) => void;
    const deferredModalPromise = new Promise<typeof modals>((resolve) => {
      resolveModal = resolve;
    });
    vi.spyOn(modalsLoader, "load").mockReturnValueOnce(deferredModalPromise);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();

    // Dispose before the modal chunk resolves
    dispose();
    resolveModal(modals);
    await flushMicrotasks();

    expect(root.querySelector("#modal-how-to-play")).toBeNull();
  });

  it("cancels stale async screen mounts when the user returns home before the lobby chunk resolves", async () => {
    let resolveLobby!: (mod: typeof lobby) => void;
    const deferredLobbyPromise = new Promise<typeof lobby>((resolve) => {
      resolveLobby = resolve;
    });
    vi.spyOn(lobbyScreenLoader, "load").mockReturnValueOnce(deferredLobbyPromise);

    const dispose = mountNamesisApp(root);

    // Click solo quick play -> begins loading lobby asynchronously
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(root.querySelector("#btn-start-game")).toBeNull();

    // Click back to home BEFORE lobby resolves
    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // Now resolve the stale lobby chunk — home must remain mounted, NOT overwritten by lobby!
    resolveLobby(lobby);
    await flushMicrotasks();

    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(root.querySelector("#btn-start-game")).toBeNull();

    dispose();
  });

  it("surfaces a clear toast if loading a deferred screen chunk fails offline", async () => {
    vi.spyOn(lobbyScreenLoader, "load").mockRejectedValueOnce(new Error("Offline chunk failure"));

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    await flushMicrotasks();

    const toast = root.querySelector<HTMLElement>("#toast-banner");
    expect(toast?.textContent).toContain("שגיאה בטעינת המסך");

    dispose();
  });

  it("cancels stale hostTransport creation if user leaves home before transport chunk resolves", async () => {
    let resolveHostTransport!: (mod: typeof hostTransport) => void;
    const deferredHostPromise = new Promise<typeof hostTransport>((resolve) => {
      resolveHostTransport = resolve;
    });
    const createHostSpy = vi.fn(hostTransport.createHostTransport);
    vi.spyOn(hostTransportLoader, "load").mockReturnValueOnce(deferredHostPromise);

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();

    // Leave via dispose before hostTransport chunk resolves
    dispose();
    resolveHostTransport({
      ...hostTransport,
      createHostTransport: createHostSpy,
    });
    await flushMicrotasks();

    expect(createHostSpy).not.toHaveBeenCalled();
  });

  it("lazily loads nameInsightsCard on Podium when user clicks to inspect a highlight name", async () => {
    const room = createRoomState("ABCDE", { roundsCount: 3 });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: {
        id: "p1",
        nickname: "דנה",
        score: 100,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 120,
      },
    };
    room.rarestOverall = {
      name: "דניאל",
      count: 120,
      nickname: "דנה",
      playerId: "p1",
      round: 1,
    };

    const view = podium.createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(view.element);

    // Insights card module must not be loaded until user clicks inspect
    expect(nameInsightsCardLoader.get()).toBeNull();

    const inspectBtn = root.querySelector<HTMLButtonElement>(
      'button[data-podium-highlight-inspect="rarest"]',
    );
    expect(inspectBtn).not.toBeNull();
    inspectBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#podium-insights-card")).not.toBeNull();
    });
    expect(nameInsightsCardLoader.get()).not.toBeNull();

    view.dispose?.();
  });
});
