// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import type { Player } from "@/types";
import { avatarPickerLoader } from "../loaders/componentLoaders";
import { createHomeScreen } from "../screens/home";
import { createLobbyScreen } from "../screens/lobby";
import * as avatarPickerMod from "./avatarPicker";

function getPoliteAnnouncements(): string {
  return Array.from(document.querySelectorAll('[data-namesis-live-region="polite"]'))
    .map((el) => el.textContent ?? "")
    .join(" ");
}

function makeHostPlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "host_1",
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
    avatarEmoji: "🦁",
    avatarColor: "amber",
    ...overrides,
  };
}

describe("shared two-control player identity bar", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    await setLocale("he");
    avatarPickerLoader.register(avatarPickerMod);
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(async () => {
    root.remove();
    await setLocale("he");
  });

  it("renders a two-control identity bar with edit cue and trailing vector dice button on Home Join", () => {
    const onNicknameChange = vi.fn();
    const onAvatarChange = vi.fn();
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: { emoji: "🦁", color: "amber" },
        isJoining: false,
        errorMessage: "",
        isDeepLinked: false,
      },
      {
        onCreateHostRoom: vi.fn(),
        onSoloQuickPlay: vi.fn(),
        onJoinRoom: vi.fn(),
        onNicknameChange,
        onAvatarChange,
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    const row = root.querySelector<HTMLElement>('[data-player-identity-row="true"]');
    expect(row).not.toBeNull();
    expect(row?.children.length).toBe(2);
    expect(row?.children[0]?.id).toBe("btn-home-avatar-toggle");
    expect(row?.children[1]?.getAttribute("data-nick-input-group")).toBe("true");
    expect(root.querySelector("#btn-home-avatar-random")).toBeNull();

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!;
    expect(toggleBtn.className).toContain("min-h-[48px]");
    expect(toggleBtn.className).toContain("min-w-[48px]");
    expect(toggleBtn.querySelector('[data-avatar-edit-cue="true"] svg')).not.toBeNull();

    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    expect(nickInput.className).toContain("min-h-[48px]");
    expect(nickInput.className).toContain("ps-4");
    expect(nickInput.className).toContain("pe-12");

    const randomNickBtn = root.querySelector<HTMLButtonElement>("#btn-home-nick-random")!;
    expect(randomNickBtn.className).toContain("min-h-[44px]");
    expect(randomNickBtn.className).toContain("min-w-[44px]");
    expect(randomNickBtn.querySelector("svg")).not.toBeNull();
    expect(row?.textContent).not.toContain("🎲");

    randomNickBtn.click();
    expect(nickInput.value.length).toBeGreaterThanOrEqual(2);
    expect(onNicknameChange).toHaveBeenCalledWith(nickInput.value);
    expect(getPoliteAnnouncements()).toContain(nickInput.value);

    // Avatar randomization remains available inside the opened picker drawer
    toggleBtn.click();
    const drawerRandom = root.querySelector<HTMLButtonElement>(
      '#home-avatar-picker [data-avatar-randomize="true"]',
    );
    expect(drawerRandom).not.toBeNull();
    drawerRandom?.click();
    expect(onAvatarChange).toHaveBeenCalledTimes(1);

    home.dispose?.();
  });

  it("renders the shared identity bar in Solo Lobby with working nickname randomization and avatar picker", async () => {
    await setLocale("en");
    const room = createRoomState("SOL99", { hostPlays: true });
    room.players["host_SOL99"] = makeHostPlayer({
      id: "host_SOL99",
      nickname: "Player",
      avatarEmoji: "🦊",
      avatarColor: "teal",
    });

    const onHostNicknameChange = vi.fn();
    const onUpdateAvatar = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_SOL99",
      "ready",
      "https://namesis.app",
      "Player",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange,
        onUpdateAvatar,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true, locale: "en" },
    );
    root.appendChild(lobby.element);

    const row = root.querySelector<HTMLElement>('[data-player-identity-row="true"]');
    expect(row?.children.length).toBe(2);
    expect(row?.children[0]?.id).toBe("btn-solo-avatar-toggle");
    expect(root.querySelector("#btn-solo-avatar-random")).toBeNull();
    expect(row?.textContent).not.toContain("🎲");

    const nickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    const randomNickBtn = root.querySelector<HTMLButtonElement>("#btn-solo-nick-random")!;
    expect(randomNickBtn.querySelector("svg")).not.toBeNull();
    randomNickBtn.click();

    expect(nickInput.value).not.toBe("Player");
    expect(onHostNicknameChange).toHaveBeenCalledTimes(1);
    expect(onHostNicknameChange).toHaveBeenCalledWith(nickInput.value);
    expect(getPoliteAnnouncements()).toContain(nickInput.value);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle")!;
    toggleBtn.click();
    root
      .querySelector<HTMLButtonElement>('#solo-avatar-picker [data-avatar-randomize="true"]')!
      .click();
    expect(onUpdateAvatar).toHaveBeenCalledTimes(1);

    lobby.dispose();
  });

  it("renders the shared identity bar in Multiplayer Host-Also-Plays with working nickname roll and avatar sync", () => {
    const room = createRoomState("MP777", { hostPlays: true });
    room.players["host_MP777"] = makeHostPlayer({
      id: "host_MP777",
      nickname: "מארח",
      avatarEmoji: "🐼",
      avatarColor: "sky",
    });

    const onHostNicknameChange = vi.fn();
    const onUpdateAvatar = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_MP777",
      "ready",
      "https://namesis.app",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange,
        onUpdateAvatar,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: false },
    );
    root.appendChild(lobby.element);

    const row = root.querySelector<HTMLElement>('[data-player-identity-row="true"]');
    expect(row).not.toBeNull();
    expect(row?.children.length).toBe(2);
    expect(row?.children[0]?.id).toBe("btn-host-avatar-toggle");
    expect(row?.textContent).not.toContain("🎲");

    const nickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    const randomNickBtn = root.querySelector<HTMLButtonElement>("#btn-host-nick-random")!;
    expect(randomNickBtn.className).toContain("min-h-[44px]");
    expect(randomNickBtn.className).toContain("min-w-[44px]");
    expect(randomNickBtn.querySelector("svg")).not.toBeNull();

    randomNickBtn.click();
    expect(nickInput.value).not.toBe("מארח");
    expect(onHostNicknameChange).toHaveBeenCalledWith(nickInput.value);
    expect(getPoliteAnnouncements()).toContain(nickInput.value);

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-host-avatar-toggle")!;
    expect(toggleBtn.querySelector('[data-avatar-edit-cue="true"] svg')).not.toBeNull();
    toggleBtn.click();
    root
      .querySelector<HTMLButtonElement>('#host-avatar-picker [data-avatar-emoji-option="🚀"]')!
      .click();
    expect(onUpdateAvatar).toHaveBeenCalledWith({ emoji: "🚀", color: "sky" });

    // Patching room state syncs host avatar preview without re-firing onUpdateAvatar
    onUpdateAvatar.mockClear();
    room.players["host_MP777"]!.avatarEmoji = "🦄";
    room.players["host_MP777"]!.avatarColor = "emerald";
    lobby.patch(room, "ready");
    const preview = root.querySelector<HTMLElement>("#host-avatar-preview")!;
    expect(preview.getAttribute("data-avatar-emoji")).toBe("🦄");
    expect(preview.getAttribute("data-avatar-color")).toBe("emerald");
    expect(onUpdateAvatar).not.toHaveBeenCalled();

    lobby.dispose();
  });
});
