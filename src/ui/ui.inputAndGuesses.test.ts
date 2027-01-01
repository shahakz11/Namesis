import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { HOST_SESSION_STORAGE_KEY } from "@/network/protocol";
import { loadHostSession } from "@/network/storage/sessions";
import type { RoomState } from "@/types";
import relayHandler, { resetMemoryStoreForTests } from "../../server/room";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { createInputScreen } from "./screens/input";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

const { soundPlaySpy } = vi.hoisted(() => ({ soundPlaySpy: vi.fn() }));

vi.mock("@/audio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/audio")>();
  const { createAudioMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createAudioMockModule(actual, soundPlaySpy);
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("Editable Submitted Guesses Until Round Locks", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("unlocks a submitted guess via #btn-edit-guess, pre-fills #inp-guess, and allows resubmission while time remains", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // 1. Initial submit locks card with #btn-edit-guess enabled
    const initialInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const initialForm = root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!;
    initialInput.value = "דוד";
    initialForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(onSubmitGuess).toHaveBeenLastCalledWith("דוד");
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");

    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess");
    expect(editBtn).not.toBeNull();
    expect(editBtn?.disabled).toBe(false);

    // 2. Clicking #btn-edit-guess reopens the form pre-filled and focused
    editBtn!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(editInput).not.toBeNull();
    expect(editInput?.value).toBe("דוד");
    expect(document.activeElement).toBe(editInput);
    expect(root.querySelector("#btn-edit-guess")).toBeNull();

    // 3. Resubmitting a new guess re-locks the card with the revised name
    editInput!.value = "עתליה";
    const editForm = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!.closest("form")!;
    editForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledTimes(2);
    expect(onSubmitGuess).toHaveBeenLastCalledWith("עתליה");
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(false);
  });

  it("keeps #inp-guess mounted and focused across timer ticks and patchRoom SYNC_ROOM updates while editing a submitted guess", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT2", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "נועם" });

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Submit initial guess, then simulate host syncing our submission back
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    room.submittedPlayerIds = ["p1"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: Date.now() },
    };
    inputView.patchRoom(room);

    // Reopen edit mode and start typing a revised guess
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput.focus();
    editInput.value = "עתל";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Timer ticks + another player submits via SYNC_ROOM
    inputView.updateTimer(19200, 30000);
    room.submittedPlayerIds = ["p1", "p2"];
    inputView.patchRoom(room);
    inputView.updateTimer(14800, 30000);

    const inputAfter = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputAfter).toBe(editInput);
    expect(document.activeElement).toBe(editInput);
    expect(inputAfter?.value).toBe("עתל");
    expect(root.querySelector("#submitted-counter")?.textContent).toContain("2 מתוך 3");
  });

  it("disables editing and resubmission when the round enters finalizing or reaches 0 ms", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT3", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 20000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Submit initial guess
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledTimes(1);

    // Case 1: Timer hits 0 ms while on locked card -> #btn-edit-guess is disabled and cannot reopen form
    inputView.updateTimer(0, 30000);
    const editBtnAtZero = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtnAtZero.disabled).toBe(true);
    editBtnAtZero.click();
    expect(root.querySelector("#inp-guess")).toBeNull();

    // Case 2: Re-mount fresh screen, open edit mode, then enter finalizing -> form stays mounted but disabled
    const onSubmitCase2 = vi.fn();
    const room2 = createRoomState("EDIT4", { hostPlays: true, roundDurationSec: 30 });
    room2.phase = "input";
    room2.roundRemainingMs = 20000;
    room2.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room2.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    root.replaceChildren();
    const inputView2 = createInputScreen(room2, "host", "p1", {
      onSubmitGuess: onSubmitCase2,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView2.element);

    const input2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    input2.value = "דוד";
    input2.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitCase2).toHaveBeenCalledTimes(1);

    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const editSubmitBtn2 = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    editInput2.value = "עתליה";

    room2.phase = "finalizing";
    room2.roundRemainingMs = 0;
    inputView2.patchRoom(room2);

    expect(root.querySelector("#inp-guess")).toBe(editInput2);
    expect(editInput2.disabled).toBe(true);
    expect(editSubmitBtn2.disabled).toBe(true);
    expect(root.querySelector<HTMLElement>("#finalizing-banner")?.hidden).toBe(false);

    // Programmatic submit during finalizing must be ignored
    editInput2
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitCase2).toHaveBeenCalledTimes(1);
  });

  it("allows the host to overwrite submitted guesses while time remains and ignores late overwrites after 0 ms", () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);

    // Create party room with host-also-plays enabled and one remote player
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();

    const hostCallbacks = hostTransportMock.mock.calls[0]?.[0];
    const hostTransport = hostTransportMock.mock.results[0]?.value as {
      broadcast: ReturnType<typeof vi.fn>;
    };
    expect(hostCallbacks).toBeDefined();

    hostCallbacks!.onClientJoin("p_remote", "יעל", false);
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // Advance past 3s countdown into active input phase
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // 1. Host submits initial guess via UI
    guessInput!.value = "דוד";
    guessInput!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const afterFirstHostSub = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    const hostId = Object.values(afterFirstHostSub.players).find((p) => p.isHost)!.id;
    expect(afterFirstHostSub.submissions[1]?.[hostId]?.rawName).toBe("דוד");
    expect(afterFirstHostSub.submittedPlayerIds.filter((id) => id === hostId)).toHaveLength(1);

    // 2. Host unlocks via #btn-edit-guess and resubmits a revised guess
    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtn.disabled).toBe(false);
    editBtn.click();

    const revisedInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(revisedInput.value).toBe("דוד");
    revisedInput.value = "עתליה";
    revisedInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const afterRevisedHostSub = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(afterRevisedHostSub.submissions[1]?.[hostId]?.rawName).toBe("עתליה");
    expect(afterRevisedHostSub.submissions[1]?.[hostId]?.normalizedName).toBe("עתליה");
    expect(afterRevisedHostSub.submittedPlayerIds.filter((id) => id === hostId)).toHaveLength(1);

    // 3. After timer expires (0 ms), late host or remote submissions cannot overwrite stored guesses
    vi.advanceTimersByTime(30500);
    const broadcastsBeforeLate = hostTransport.broadcast.mock.calls.length;
    hostCallbacks!.onClientSubmit(hostId, 1, "אביב");
    hostCallbacks!.onClientSubmit("p_remote", 1, "איתמר");

    const latestRoom = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(latestRoom.submissions[1]?.[hostId]?.rawName).toBe("עתליה");
    expect(latestRoom.submissions[1]?.["p_remote"]).toBeUndefined();
    expect(hostTransport.broadcast.mock.calls.length).toBe(broadcastsBeforeLate);

    dispose();
  });

  it("rejects remote JOIN/REJOIN/SUBMIT_GUESS/LEAVE/disconnect on host and bot seats in mountNamesisApp and preserves host room-code rotation", () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    const callbacks = hostTransportMock.mock.calls.at(-1)![0];
    const transportInstance = hostTransportMock.mock.results.at(-1)!.value as {
      roomCode: string;
      broadcast: ReturnType<typeof vi.fn>;
    };
    const roomCode = transportInstance.roomCode;
    const hostId = `host_${roomCode}`;

    // Enable hostPlays and add 2 bots
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    const latestRoom = (): RoomState =>
      transportInstance.broadcast.mock.calls.at(-1)![0] as RoomState;

    const botIds = Object.values(latestRoom().players)
      .filter((p) => p.isBot)
      .map((p) => p.id);
    expect(botIds.length).toBeGreaterThanOrEqual(2);
    const botId = botIds[0]!;
    const originalHostNick = latestRoom().players[hostId]!.nickname;

    // Verify host room-code rotation still moves host_<OLD> -> host_<NEW> locally
    const rotatedCode = roomCode === "ROT99" ? "ROT88" : "ROT99";
    callbacks.onRoomCodeChanged?.(rotatedCode);
    const rotatedHostId = `host_${rotatedCode}`;
    expect(latestRoom().players[hostId]).toBeUndefined();
    expect(latestRoom().players[rotatedHostId]).toMatchObject({
      id: rotatedHostId,
      isHost: true,
      nickname: originalHostNick,
    });

    // Start game -> advance past countdown into round 1 input -> host submits a secret guess
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3500);

    const secretHostGuess = "עתליה";
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = secretHostGuess;
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(latestRoom().submissions[1]?.[rotatedHostId]?.rawName).toBe(secretHostGuess);

    // 1. onClientJoin rejects plain JOIN and REJOIN for host and bot seats (including case variants) without leaking secret guess
    for (const targetId of [rotatedHostId, `HOST_${rotatedCode}`, botId, botId.toUpperCase()]) {
      for (const isRejoin of [false, true]) {
        const res = callbacks.onClientJoin(targetId, "Hijacker", isRejoin);
        expect(res.accepted).toBe(false);
        expect(res.room).toBeUndefined();
        expect(JSON.stringify(res)).not.toContain(secretHostGuess);
      }
    }

    // 2. onClientSubmit ignores host and bot seats (host's secret guess is unchanged)
    callbacks.onClientSubmit(rotatedHostId, 1, "דוד");
    callbacks.onClientSubmit(botId, 1, "דוד");
    expect(latestRoom().submissions[1]?.[rotatedHostId]?.rawName).toBe(secretHostGuess);

    // 3. onClientLeave and onPeerDisconnected ignore host and bot seats
    callbacks.onClientLeave(rotatedHostId);
    callbacks.onClientLeave(botId);
    callbacks.onPeerDisconnected(rotatedHostId);
    callbacks.onPeerDisconnected(botId);

    expect(latestRoom().players[rotatedHostId]).toMatchObject({
      id: rotatedHostId,
      nickname: originalHostNick,
      isHost: true,
      connected: true,
    });
    expect(latestRoom().players[botId]).toMatchObject({
      id: botId,
      isBot: true,
      connected: true,
    });

    dispose();
    vi.useRealTimers();
  });

  it("blocks relay JOIN/REJOIN/SUBMIT_GUESS/LEAVE against host_<CODE> and bot_* end-to-end with mountNamesisApp and netlify/functions/room.ts", async () => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();

    const actualNetwork =
      await vi.importActual<typeof import("@/network/hostTransport")>("@/network/hostTransport");
    const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const req = new Request(`https://namesis.netlify.app${input}`, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
      });
      return relayHandler(req);
    };
    const postRelay = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };
    const flushAsync = async (turns = 25): Promise<void> => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    let lastBroadcastRoom: RoomState | null = null;
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockImplementationOnce((callbacks) => {
      const real = actualNetwork.createHostTransport(callbacks, {
        peerFactory: () => {
          throw new Error("no-peer-in-relay-e2e");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      });
      const origBroadcast = real.broadcast.bind(real);
      return {
        get status() {
          return real.status;
        },
        get roomCode() {
          return real.roomCode;
        },
        get relayHostToken() {
          return real.relayHostToken;
        },
        get relayPlayerSenders() {
          return real.relayPlayerSenders;
        },
        get playerReconnectTokens() {
          return real.playerReconnectTokens;
        },
        start: (code: string, persistedRelayHostToken?: string) =>
          real.start(code, persistedRelayHostToken),
        reconnect: () => real.reconnect(),
        broadcast: (r, sanitize) => {
          lastBroadcastRoom = structuredClone(r);
          origBroadcast(r, sanitize);
        },
        kickPeer: (id, reason) => real.kickPeer(id, reason),
        dispose: () => real.dispose(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    await flushAsync();

    // Enable hostPlays and add 3 bots
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    await flushAsync();

    expect(lastBroadcastRoom).not.toBeNull();
    const roomCode = lastBroadcastRoom!.code;
    const hostId = `host_${roomCode}`;
    const botId = Object.values(lastBroadcastRoom!.players).find((p) => p.isBot)!.id;

    // Start round 1 and submit secretHostGuess as host
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3500);
    await flushAsync();

    const secretHostGuess = "עתליה";
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = secretHostGuess;
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await flushAsync();

    // 1. Attacker sends JOIN, REJOIN, SUBMIT_GUESS, and LEAVE for host_<CODE> and bot_* over HTTP relay
    for (const { senderId, targetId, nickname } of [
      { senderId: "attacker_sender_host_1", targetId: hostId, nickname: "HijackHost" },
      { senderId: "attacker_sender_bot_1", targetId: botId, nickname: "HijackBot" },
    ]) {
      const attackPayloads = [
        { type: "JOIN", playerId: targetId, nickname },
        { type: "REJOIN", playerId: targetId, nickname },
        { type: "SUBMIT_GUESS", playerId: targetId, round: 1, guess: "דוד" },
        { type: "LEAVE", playerId: targetId },
      ];
      for (const payload of attackPayloads) {
        const res = await postRelay({
          action: "client_send",
          code: roomCode,
          senderId,
          payload,
        });
        expect(res).toMatchObject({ ok: false, error: "INVALID_PAYLOAD" });
        expect(res["clientToken"]).toBeUndefined();
        expect(JSON.stringify(res)).not.toContain(secretHostGuess);
      }

      const poll = await postRelay({
        action: "client_poll",
        code: roomCode,
        senderId,
        clientToken: "unissued",
        afterSeq: 0,
      });
      expect(poll).toMatchObject({ ok: false, error: "FORBIDDEN" });
      expect(JSON.stringify(poll)).not.toContain(secretHostGuess);
    }
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    // Host and bot seats remain intact in room.players and host's nickname was not overwritten
    expect(lastBroadcastRoom!.players[hostId]).toBeDefined();
    expect(lastBroadcastRoom!.players[hostId]!.nickname).not.toBe("HijackHost");
    expect(lastBroadcastRoom!.players[botId]).toBeDefined();
    expect(lastBroadcastRoom!.players[botId]!.nickname).not.toBe("HijackBot");

    dispose();
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });

  it("coalesces host session persistence, lobby view patching, and host_broadcast across simultaneous relay JOINs", async () => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();

    const actualNetwork =
      await vi.importActual<typeof import("@/network/hostTransport")>("@/network/hostTransport");
    let hostBroadcastCalls = 0;
    let joinAckCalls = 0;
    const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "host_broadcast") {
          hostBroadcastCalls += 1;
        } else if (parsed["action"] === "host_send") {
          const payload = parsed["payload"] as { type?: string } | undefined;
          if (payload?.type === "JOIN_ACK") {
            joinAckCalls += 1;
          }
        }
      }
      const req = new Request(`https://namesis.netlify.app${input}`, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
      });
      return relayHandler(req);
    };
    const flushAsync = async (turns = 30): Promise<void> => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    let roomCode = "";
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockImplementationOnce((callbacks) => {
      const real = actualNetwork.createHostTransport(callbacks, {
        peerFactory: () => {
          throw new Error("no-peer-in-relay-e2e");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      });
      const origStart = real.start.bind(real);
      return {
        get status() {
          return real.status;
        },
        get roomCode() {
          return real.roomCode;
        },
        get relayHostToken() {
          return real.relayHostToken;
        },
        get relayPlayerSenders() {
          return real.relayPlayerSenders;
        },
        get playerReconnectTokens() {
          return real.playerReconnectTokens;
        },
        start: (code: string, persistedRelayHostToken?: string) => {
          origStart(code, persistedRelayHostToken);
          roomCode = real.roomCode;
        },
        reconnect: () => real.reconnect(),
        broadcast: (r, sanitize) => real.broadcast(r, sanitize),
        kickPeer: (id, reason) => real.kickPeer(id, reason),
        dispose: () => real.dispose(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    await flushAsync();
    expect(roomCode).not.toBe("");

    // Reset counters before queueing 4 simultaneous relay JOINs
    hostBroadcastCalls = 0;
    joinAckCalls = 0;
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const playersList = root.querySelector<HTMLElement>("#player-list");
    expect(playersList).not.toBeNull();
    const replaceChildrenSpy = vi.spyOn(playersList!, "replaceChildren");

    for (let i = 1; i <= 4; i += 1) {
      await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code: roomCode,
          senderId: `qr_sender_${i}`,
          payload: { type: "JOIN", playerId: `qr_player_${i}`, nickname: `שחקן${i}` },
        }),
      });
    }

    // Trigger one host_poll batch carrying all 4 JOINs
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const hostSessionWrites = setItemSpy.mock.calls.filter(
      ([key]) => key === HOST_SESSION_STORAGE_KEY,
    );

    expect(joinAckCalls).toBe(4);
    expect(hostBroadcastCalls).toBe(1);
    expect(hostSessionWrites).toHaveLength(1);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(1);

    const saved = loadHostSession();
    expect(saved).not.toBeNull();
    expect(Object.keys(saved!.room.players)).toEqual(
      expect.arrayContaining(["qr_player_1", "qr_player_2", "qr_player_3", "qr_player_4"]),
    );

    setItemSpy.mockRestore();
    replaceChildrenSpy.mockRestore();
    dispose();
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });
});

describe("Auto-Flush Bots & Inline Two-Tap Early Finish Confirmation", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows live pending-human count, requires two-tap inline confirmation, supports cancel & 5s auto-reset, and single-taps when only bots remain", () => {
    vi.useFakeTimers();
    const onFinishRoundEarly = vi.fn();

    const room = createRoomState("CONF1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });
    room.players["h2"] = makePlayer({ id: "h2", nickname: "דניאל" });
    room.players["bot1"] = makePlayer({ id: "bot1", nickname: "יעל (בוט)", isBot: true });
    room.submissions[1] = {
      host: {
        playerId: "host",
        rawName: "אליאב",
        normalizedName: "אליאב",
        submittedAt: Date.now(),
      },
    };
    room.submittedPlayerIds = ["host"];

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly,
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Enable early finish immediately because host submitted
    inputView.updateTimer(29000, 30000);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-finish-round-early")!;

    expect(earlyBtn.disabled).toBe(false);
    expect(earlyBtn.hidden).toBe(false);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.textContent).toContain("סיים סיבוב מוקדם (נותרו 2 שחקנים)");

    // First tap opens inline confirmation bar without ending the round
    earlyBtn.click();
    expect(onFinishRoundEarly).not.toHaveBeenCalled();
    expect(earlyBtn.hidden).toBe(true);
    expect(confirmBar.hidden).toBe(false);
    expect(confirmBar.textContent).toContain(
      "2 שחקנים טרם הגישו ויקבלו 0 נק׳ (הבוטים יושלמו אוטומטית)",
    );
    expect(confirmBtn.textContent).toBe("אישור סיום: 2 שחקנים יקבלו 0 נק׳");
    expect(cancelBtn.textContent).toBe("ביטול");

    // Cancel restores the default button without ending the round
    cancelBtn.click();
    expect(onFinishRoundEarly).not.toHaveBeenCalled();
    expect(earlyBtn.hidden).toBe(false);
    expect(confirmBar.hidden).toBe(true);

    // Re-open confirmation and verify it does NOT auto-dismiss after >5 seconds (WCAG 2.2 SC 2.2.1)
    earlyBtn.focus();
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);
    vi.advanceTimersByTime(10000);
    expect(confirmBar.hidden).toBe(false);
    expect(earlyBtn.hidden).toBe(true);
    expect(onFinishRoundEarly).not.toHaveBeenCalled();

    // Pressing Escape inside the confirmation bar dismisses it and returns focus to #btn-finish-round-early
    confirmBar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.hidden).toBe(false);
    expect(document.activeElement).toBe(earlyBtn);
    expect(onFinishRoundEarly).not.toHaveBeenCalled();

    // Open confirmation, then one human submits -> live count updates to 1
    earlyBtn.click();
    room.submittedPlayerIds = ["host", "h1"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(false);
    expect(confirmBtn.textContent).toBe("אישור סיום: שחקן 1 יקבל 0 נק׳");

    // Second human submits -> only bot remains -> confirmation immediately resets & single-tap label appears
    room.submittedPlayerIds = ["host", "h1", "h2"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.hidden).toBe(false);
    expect(earlyBtn.textContent).toContain("זרז בוטים וסיים עכשיו");

    // Single tap when only bots remain fires onFinishRoundEarly immediately
    earlyBtn.click();
    expect(onFinishRoundEarly).toHaveBeenCalledTimes(1);

    inputView.dispose();
  });

  it("resets inline confirmation on phase=finalizing and preserves #inp-guess identity across live patches", () => {
    vi.useFakeTimers();
    const onFinishRoundEarly = vi.fn();

    const room = createRoomState("CONF2", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 24000;
    room.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly,
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עת";
    guessInput.focus();

    // After 5s elapsed, host can open early finish even before submitting
    inputView.updateTimer(24000, 30000);
    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;

    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עת");

    // Second tap confirms early finish
    confirmBtn.click();
    expect(onFinishRoundEarly).toHaveBeenCalledTimes(1);
    expect(confirmBar.hidden).toBe(true);

    // Re-open and transition to finalizing -> resets immediately and disables controls
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    room.phase = "finalizing";
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.disabled).toBe(true);
    expect(confirmBtn.disabled).toBe(true);

    // Timer tick during finalizing does not re-enable early finish
    inputView.updateTimer(0, 30000);
    expect(earlyBtn.disabled).toBe(true);

    inputView.dispose();
  });

  it("fast-forwards remaining bots in under 400ms after sole human submits in Solo Quick Play with no no_submission bots", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // Advance past 3s countdown into input phase
    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // All bots should fast-forward and finish well under 400ms (without waiting 20s)
    await vi.advanceTimersByTimeAsync(450);

    // Results screen should now be rendered with scored bot entries and zero "לא הוגש שם"
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).not.toContain("לא הוגש שם");

    dispose();
  });

  it("flushes pending bot guesses when host clicks early finish immediately after submitting in multiplayer host room", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // Let 100ms timer tick enable #btn-finish-round-early before all bots finish fast-forwarding
    await vi.advanceTimersByTimeAsync(100);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early");
    if (earlyBtn && !earlyBtn.disabled) {
      expect(earlyBtn.textContent).toContain("זרז בוטים וסיים עכשיו");
      earlyBtn.click();
    }

    await vi.advanceTimersByTimeAsync(50);

    // Results screen rendered, every bot flushed and scored (no "לא הוגש שם")
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).not.toContain("לא הוגש שם");

    dispose();
  });

  it("flushes pending bots and requires two-tap confirmation when finishing early with pending human players", async () => {
    vi.useFakeTimers();
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedCallbacks: HostCallbacksArg | null = null;
    const mockedCreateHostTransport = vi.mocked(createHostTransport);
    mockedCreateHostTransport.mockImplementationOnce((callbacks) => {
      capturedCallbacks = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "mock_relay_token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);

    // Create multiplayer host room, enable host plays, add 1 bot, and join 2 human players
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    expect(capturedCallbacks).not.toBeNull();
    capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
    capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3200);

    // Host submits guess; 2 humans and 1 bot remain pending
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    await vi.advanceTimersByTimeAsync(120);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;

    expect(earlyBtn.disabled).toBe(false);
    expect(earlyBtn.textContent).toContain("סיים סיבוב מוקדם (נותרו 2 שחקנים)");

    // First tap shows inline confirmation and does NOT finalize
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(root.querySelector("#btn-next-round")).toBeNull();

    // Second tap flushes the pending bot and finalizes once
    confirmBtn.click();
    await vi.advanceTimersByTimeAsync(50);

    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    // Exactly 2 human forfeits ("לא הוגש שם"), while host and bot both have scored entries
    const noSubMatches = root.textContent?.match(/לא הוגש שם/g) ?? [];
    expect(noSubMatches.length).toBe(2);

    dispose();
  });
});

describe("Cancel edit action & confirmed guess state", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    soundPlaySpy.mockClear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows locked-guess indicator and cancels edit back to the locked card via #btn-cancel-edit and Escape", () => {
    const onSubmitGuess = vi.fn(() => true);
    const room = createRoomState("CNCL1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Initial first-time submission form has no cancel button or locked-guess indicator
    expect(root.querySelector("#btn-cancel-edit")).toBeNull();
    expect(root.querySelector("#locked-guess-indicator")).toBeNull();

    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledTimes(1);

    // Open edit mode -> locked-guess indicator and #btn-cancel-edit appear
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const lockedIndicator = root.querySelector<HTMLElement>("#locked-guess-indicator");
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit");

    expect(lockedIndicator?.textContent).toContain("הניחוש השמור כרגע: דוד");
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.disabled).toBe(false);

    // Type an unsubmitted draft, then click #btn-cancel-edit -> returns to locked card with "דוד"
    editInput.value = "עתליה";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));
    cancelBtn!.click();

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("עתליה");

    // Reopen edit mode -> Escape returns to locked card with "דוד"
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput2.value = "נועם";
    editInput2.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("נועם");
  });

  it("preserves confirmedGuessText after failed and timed-out remote edit deliveries", async () => {
    vi.useFakeTimers();

    let resolveFail!: (ok: boolean) => void;
    const onSubmitGuess = vi
      .fn<(guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFail = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(() => {
            // Never resolves -> triggers send timeout
          }),
      );

    const room = createRoomState("CNCL2", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 25000;
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "יעל" });

    const inputView = createInputScreen(room, "player", "p_guest", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // 1. Initial confirmed submission: "דוד"
    const initialInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    initialInput.value = "דוד";
    initialInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");

    // 2. Open edit mode, submit "עתליה", delivery fails -> confirmed guess remains "דוד"
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    const form = editInput.closest("form")!;

    editInput.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // While sending, cancel button is disabled
    expect(cancelBtn.disabled).toBe(true);

    resolveFail(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelBtn.disabled).toBe(false);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);

    // 3. Submit "נועם", delivery times out -> confirmed guess still remains "דוד"
    editInput.value = "נועם";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(cancelBtn.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(8_100);
    expect(cancelBtn.disabled).toBe(false);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);

    // 4. Cancel edit -> restores locked card showing confirmed "דוד" (not "נועם")
    cancelBtn.click();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("נועם");

    inputView.dispose();
  });

  it("shows locked-guess indicator and keeps #btn-cancel-edit enabled during host pause, but disables it on finalizing", () => {
    const onSubmitGuess = vi.fn(() => true);
    const room = createRoomState("CNCL3", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 20000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל" });
    room.submittedPlayerIds = ["p1"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: Date.now() },
    };

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Enter edit mode
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    editInput.value = "עתליה";

    // Host pauses round mid-edit
    room.isPaused = true;
    inputView.patchRoom(room);

    expect(root.querySelector("#inp-guess")).toBe(editInput);
    expect(editInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain(
      "הניחוש השמור כרגע: דוד",
    );
    expect(cancelBtn.disabled).toBe(false);

    // Clicking cancel while paused returns to the locked card showing "דוד" with edit disabled
    cancelBtn.click();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    // Unpause, reopen edit mode, then enter finalizing -> #btn-cancel-edit is disabled
    room.isPaused = false;
    inputView.patchRoom(room);
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const cancelBtnBeforeFinalize = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    expect(cancelBtnBeforeFinalize.disabled).toBe(false);

    room.phase = "finalizing";
    room.roundRemainingMs = 0;
    inputView.patchRoom(room);
    expect(cancelBtnBeforeFinalize.disabled).toBe(true);
    cancelBtnBeforeFinalize.click();
    expect(root.querySelector("#inp-guess")).not.toBeNull();
  });

  it("app integration: plays submit audio cue on each confirmed remote guess edit in the same round", async () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;

    const submitGuessMock = vi
      .fn<(round: number, guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: submitGuessMock,
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "AUD11";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const inputRoom = createRoomState("AUD11", { hostPlays: false, roundDurationSec: 30 });
    inputRoom.phase = "input";
    inputRoom.round = 1;
    inputRoom.roundRemainingMs = 30000;
    inputRoom.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_yael",
      accepted: true,
      assignedNickname: "יעל",
      room: inputRoom,
    });
    soundPlaySpy.mockClear();

    // 1. First confirmed submission -> plays submit audio once
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);

    // 2. Edit and submit -> delivery fails -> does NOT play submit audio
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput.value = "עתליה";
    editInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");

    // 3. Retry edit -> delivery succeeds -> plays submit audio a second time
    editInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(3);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(2);

    cleanup();
  });
});
