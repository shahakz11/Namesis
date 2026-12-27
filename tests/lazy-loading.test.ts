import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine";
import { saveHostSession } from "@/network";
import { mountNamesisApp } from "@/ui/app";
import { createAvatarPicker } from "@/ui/components/avatarPicker";
import {
  registerLoadedAvatarPicker,
  resetAvatarPickerLoaderForTest,
} from "@/ui/components/avatarPickerLoader";
import { createHomeScreen } from "@/ui/screens/home";
import * as roomScreensModule from "@/ui/screens/roomScreens";
import {
  type RoomScreensModule,
  registerLoadedRoomScreens,
  resetRoomScreensLoaderForTest,
} from "@/ui/screens/roomScreensLoader";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("lazy loading: Home avatar picker & room-screens bundle", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    // Restore pre-registered modules for any subsequent tests
    registerLoadedAvatarPicker(createAvatarPicker);
    registerLoadedRoomScreens(roomScreensModule);
  });

  it("does not load avatarPicker on Home mount or random click, lazy-loads on first toggle, syncs selectedAvatar, and restores focus on close", async () => {
    let loadCount = 0;
    let resolveLoad!: (mod: { createAvatarPicker: typeof createAvatarPicker }) => void;

    resetAvatarPickerLoaderForTest(() => {
      loadCount += 1;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    });

    const onAvatarChange = vi.fn();
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: { emoji: "🦁", color: "amber" },
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onAvatarChange,
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!;
    const randomBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-random")!;
    const slot = root.querySelector<HTMLElement>("#home-avatar-picker")!;

    expect(toggleBtn.getAttribute("aria-controls")).toBe("home-avatar-picker");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(slot.hidden).toBe(true);
    expect(slot.children.length).toBe(0);
    expect(loadCount).toBe(0);

    // Clicking random avatar works immediately without loading the picker chunk
    randomBtn.click();
    expect(loadCount).toBe(0);
    expect(onAvatarChange).toHaveBeenCalledTimes(1);
    const randomizedAvatar = onAvatarChange.mock.calls[0]?.[0] as { emoji: string; color: string };
    expect(randomizedAvatar).toBeDefined();

    // First click on toggle triggers dynamic load
    toggleBtn.click();
    expect(loadCount).toBe(1);

    // Resolve the lazy chunk and verify drawer mounts with current selectedAvatar synced
    resolveLoad({ createAvatarPicker });
    await flushMicrotasks();

    expect(slot.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    const activeEmojiBtn = slot.querySelector<HTMLButtonElement>(
      `[data-avatar-emoji-option="${randomizedAvatar.emoji}"]`,
    );
    expect(activeEmojiBtn?.getAttribute("aria-checked")).toBe("true");

    // Selecting a new emoji updates preview badge
    const rocketBtn = slot.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🚀"]')!;
    rocketBtn.click();
    expect(toggleBtn.querySelector("[data-avatar-badge]")?.getAttribute("data-avatar-emoji")).toBe(
      "🚀",
    );

    // Pressing Escape inside picker closes drawer and returns focus to #btn-home-avatar-toggle
    rocketBtn.focus();
    rocketBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(slot.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggleBtn);

    // Subsequent toggle opens synchronously without reloading
    toggleBtn.click();
    expect(loadCount).toBe(1);
    expect(slot.hidden).toBe(false);

    home.dispose?.();
  });

  it("resets cached avatarPicker promise after transient load failure so retry succeeds", async () => {
    let attempts = 0;
    resetAvatarPickerLoaderForTest(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Transient chunk failure");
      }
      return { createAvatarPicker };
    });

    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!;
    const slot = root.querySelector<HTMLElement>("#home-avatar-picker")!;

    // First attempt fails -> drawer stays closed and aria-expanded resets to false
    toggleBtn.click();
    await flushMicrotasks();
    expect(attempts).toBe(1);
    expect(slot.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Second attempt retries and succeeds
    toggleBtn.click();
    await flushMicrotasks();
    expect(attempts).toBe(2);
    expect(slot.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    home.dispose?.();
  });

  it("lazy-loads room-screens once on Solo Quick Play and mounts Lobby when resolved", async () => {
    let loadCount = 0;
    let resolveRoomScreens!: (mod: RoomScreensModule) => void;

    resetRoomScreensLoaderForTest(() => {
      loadCount += 1;
      return new Promise((resolve) => {
        resolveRoomScreens = resolve;
      });
    });

    const dispose = mountNamesisApp(root);
    // Home renders without fetching room-screens
    expect(loadCount).toBe(0);
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // Clicking Solo Quick Play starts a single load
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(loadCount).toBe(1);

    // Resolve chunk -> Lobby mounts
    resolveRoomScreens(roomScreensModule);
    await flushMicrotasks();

    expect(root.querySelector("#btn-start-game")).not.toBeNull();
    expect(loadCount).toBe(1);

    dispose();
  });

  it("lazy-loads room-screens on Resume Host Session", async () => {
    let loadCount = 0;
    resetRoomScreensLoaderForTest(async () => {
      loadCount += 1;
      return roomScreensModule;
    });

    const savedRoom = createRoomState("RSM99", { hostPlays: true });
    savedRoom.players["host_RSM99"] = {
      id: "host_RSM99",
      nickname: "מארח",
      score: 0,
      isHost: true,
      isBot: false,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
    };
    saveHostSession({
      roomCode: "RSM99",
      relayHostToken: "tok_test_1234567890",
      hostNickname: "מארח",
      localPlayerId: "host_RSM99",
      savedAt: Date.now(),
      room: savedRoom,
    });

    const dispose = mountNamesisApp(root);
    expect(loadCount).toBe(0);

    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!;
    expect(resumeBtn).not.toBeNull();
    resumeBtn.click();

    await flushMicrotasks();
    expect(loadCount).toBe(1);
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    dispose();
  });

  it("ignores room-screens resolution if app is disposed while loading", async () => {
    let resolveRoomScreens!: (mod: RoomScreensModule) => void;
    resetRoomScreensLoaderForTest(
      () =>
        new Promise((resolve) => {
          resolveRoomScreens = resolve;
        }),
    );

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    // Dispose before chunk finishes loading
    dispose();
    resolveRoomScreens(roomScreensModule);
    await flushMicrotasks();

    expect(root.children.length).toBe(0);
  });

  it("recovers cleanly to Home on transient room-screens load failure so retry succeeds", async () => {
    let attempts = 0;
    resetRoomScreensLoaderForTest(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Network failure loading room-screens");
      }
      return roomScreensModule;
    });

    const dispose = mountNamesisApp(root);

    // First click fails -> returns cleanly to Home and resets cached promise
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    await flushMicrotasks();
    expect(attempts).toBe(1);
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // Retry succeeds -> mounts Solo Lobby
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    await flushMicrotasks();
    expect(attempts).toBe(2);
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    dispose();
  });

  it("starts preloading room-screens in parallel when joining an existing room", async () => {
    let loadCount = 0;
    resetRoomScreensLoaderForTest(async () => {
      loadCount += 1;
      return roomScreensModule;
    });

    const dispose = mountNamesisApp(root);
    expect(loadCount).toBe(0);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput.value = "JOIN9";
    nickInput.value = "נועה";

    const form = roomInput.closest("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(loadCount).toBe(1);
    await flushMicrotasks();

    dispose();
  });
});
