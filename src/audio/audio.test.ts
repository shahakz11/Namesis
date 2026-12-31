import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_AUDIO_CUES,
  AUDIO_MUSIC_VOLUME_STORAGE_KEY,
  AUDIO_MUTE_STORAGE_KEY,
  AUDIO_SFX_VOLUME_STORAGE_KEY,
  clampAudioVolume,
  createSoundController,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
} from "@/audio";
import { resolveAudioContextCtor } from "@/audio/contextCtor";

interface MockOscillator {
  type: OscillatorType;
  frequency: { setValueAtTime: ReturnType<typeof vi.fn> };
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface MockGain {
  gain: {
    setValueAtTime: ReturnType<typeof vi.fn>;
    setTargetAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockFilter {
  type: BiquadFilterType;
  frequency: { setValueAtTime: ReturnType<typeof vi.fn> };
  connect: ReturnType<typeof vi.fn>;
}

type MockAudioState = AudioContextState | "interrupted";

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  state: MockAudioState = "suspended";
  currentTime = 1.5;
  destination = { kind: "destination" };
  oscillators: MockOscillator[] = [];
  gains: MockGain[] = [];
  filters: MockFilter[] = [];
  stateChangeListeners = new Set<EventListener>();

  addEventListener = vi.fn((type: string, listener: EventListener) => {
    if (type === "statechange") {
      this.stateChangeListeners.add(listener);
    }
  });

  removeEventListener = vi.fn((type: string, listener: EventListener) => {
    if (type === "statechange") {
      this.stateChangeListeners.delete(listener);
    }
  });

  dispatchStateChange(nextState?: MockAudioState): void {
    if (nextState !== undefined) {
      this.state = nextState;
    }
    const ev = new Event("statechange");
    for (const listener of [...this.stateChangeListeners]) {
      listener(ev);
    }
  }

  resume = vi.fn(() => {
    this.state = "running";
    return Promise.resolve();
  });

  close = vi.fn(() => {
    this.state = "closed";
    return Promise.resolve();
  });

  createOscillator = vi.fn(() => {
    const osc: MockOscillator = {
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.oscillators.push(osc);
    return osc;
  });

  createGain = vi.fn(() => {
    const g: MockGain = {
      gain: {
        setValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.gains.push(g);
    return g;
  });

  createBiquadFilter = vi.fn(() => {
    const f: MockFilter = {
      type: "lowpass",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
    };
    this.filters.push(f);
    return f;
  });

  constructor() {
    MockAudioContext.instances.push(this);
  }
}

const originalAudioContext = (globalThis as Record<string, unknown>)["AudioContext"];
const originalWebkitAudioContext = (globalThis as Record<string, unknown>)["webkitAudioContext"];
const originalMatchMedia = typeof window !== "undefined" ? window.matchMedia : undefined;
const originalVisibilityDescriptor =
  typeof document !== "undefined"
    ? Object.getOwnPropertyDescriptor(document, "visibilityState")
    : undefined;

function setDocumentVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("SoundController (Web Audio synthesizer & dual-channel ambient music)", () => {
  beforeEach(() => {
    MockAudioContext.instances = [];
    localStorage.clear();
    (globalThis as Record<string, unknown>)["AudioContext"] = MockAudioContext;
    if (typeof window !== "undefined") {
      mockReducedMotion(false);
    }
    if (typeof document !== "undefined") {
      setDocumentVisibilityState("visible");
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["AudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["AudioContext"] = originalAudioContext;
    }
    if (originalWebkitAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["webkitAudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["webkitAudioContext"] = originalWebkitAudioContext;
    }
    if (typeof window !== "undefined") {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
    if (typeof document !== "undefined") {
      if (originalVisibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
      } else {
        setDocumentVisibilityState("visible");
      }
    }
    vi.restoreAllMocks();
  });

  it("persists and restores mute state and SFX/Music volumes via localStorage", () => {
    const ctrl1 = createSoundController();
    expect(ctrl1.isMuted()).toBe(false);
    expect(ctrl1.getSfxVolume()).toBe(DEFAULT_SFX_VOLUME);
    expect(ctrl1.getMusicVolume()).toBe(DEFAULT_MUSIC_VOLUME);

    ctrl1.setMuted(true);
    ctrl1.setSfxVolume(0.65);
    ctrl1.setMusicVolume(0.25);

    expect(ctrl1.isMuted()).toBe(true);
    expect(ctrl1.getSfxVolume()).toBe(0.65);
    expect(ctrl1.getMusicVolume()).toBe(0.25);
    expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");
    expect(localStorage.getItem(AUDIO_SFX_VOLUME_STORAGE_KEY)).toBe("0.65");
    expect(localStorage.getItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY)).toBe("0.25");

    const ctrl2 = createSoundController();
    expect(ctrl2.isMuted()).toBe(true);
    expect(ctrl2.getSfxVolume()).toBe(0.65);
    expect(ctrl2.getMusicVolume()).toBe(0.25);

    expect(ctrl2.toggleMuted()).toBe(false);
    expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("false");

    ctrl1.dispose();
    ctrl2.dispose();
  });

  it("clamps SFX and Music volumes to [0, 1] and ignores non-finite values", () => {
    expect(clampAudioVolume(-0.5)).toBe(0);
    expect(clampAudioVolume(1.8)).toBe(1);
    expect(clampAudioVolume(Number.NaN, 0.4)).toBe(0.4);
    expect(clampAudioVolume(Number.POSITIVE_INFINITY, 0.6)).toBe(0.6);

    const ctrl = createSoundController();
    ctrl.setSfxVolume(-2);
    expect(ctrl.getSfxVolume()).toBe(0);
    ctrl.setSfxVolume(3.5);
    expect(ctrl.getSfxVolume()).toBe(1);
    ctrl.setSfxVolume(Number.NaN);
    expect(ctrl.getSfxVolume()).toBe(1);

    ctrl.setMusicVolume(-0.2);
    expect(ctrl.getMusicVolume()).toBe(0);
    ctrl.setMusicVolume(9);
    expect(ctrl.getMusicVolume()).toBe(1);
    ctrl.setMusicVolume(Number.NEGATIVE_INFINITY);
    expect(ctrl.getMusicVolume()).toBe(1);

    ctrl.dispose();
  });

  it("defaults ambient music to 0% when prefers-reduced-motion: reduce is active while allowing manual opt-in", () => {
    mockReducedMotion(true);

    const ctrl = createSoundController();
    expect(ctrl.getMusicVolume()).toBe(0);
    expect(ctrl.getSfxVolume()).toBe(DEFAULT_SFX_VOLUME);

    // Manual opt-in via Music slider persists and restores on next load
    ctrl.setMusicVolume(0.4);
    expect(ctrl.getMusicVolume()).toBe(0.4);
    expect(localStorage.getItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY)).toBe("0.4");

    const ctrlAfterReload = createSoundController();
    expect(ctrlAfterReload.getMusicVolume()).toBe(0.4);

    ctrl.dispose();
    ctrlAfterReload.dispose();
  });

  it("lazily creates dual-channel gain bus and resumes suspended AudioContext on unlock()", () => {
    const ctrl = createSoundController();
    expect(MockAudioContext.instances).toHaveLength(0);

    // Setting music track before unlock must NOT instantiate AudioContext (autoplay compliance)
    ctrl.setMusicTrack("lobby");
    expect(MockAudioContext.instances).toHaveLength(0);

    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("running");

    // Bus topology: masterGain -> destination, sfxGain -> masterGain, musicGain -> masterGain
    const [masterGain, sfxGain, musicGain] = ctx.gains;
    expect(masterGain?.connect).toHaveBeenCalledWith(ctx.destination);
    expect(sfxGain?.connect).toHaveBeenCalledWith(masterGain);
    expect(musicGain?.connect).toHaveBeenCalledWith(masterGain);

    // Calling unlock again when already running does not create a second context or re-resume
    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctx.resume).toHaveBeenCalledTimes(1);

    ctrl.dispose();
  });

  it("routes all 9 cues through sfxGain -> masterGain -> destination with smooth gain envelopes", () => {
    const ctrl = createSoundController();
    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    const [masterGain, sfxGain] = ctx.gains;
    expect(masterGain).toBeDefined();
    expect(sfxGain).toBeDefined();

    for (const cue of ALL_AUDIO_CUES) {
      const beforeCount = ctx.oscillators.length;
      expect(() => ctrl.play(cue)).not.toThrow();
      expect(ctx.oscillators.length).toBeGreaterThan(beforeCount);
    }

    // Verify smooth envelope applied to every note gain node (indices >= 3 after master/sfx/music)
    const noteGains = ctx.gains.slice(3);
    expect(noteGains.length).toBeGreaterThan(0);
    for (const g of noteGains) {
      expect(g.gain.setValueAtTime).toHaveBeenCalled();
      expect(g.gain.linearRampToValueAtTime).toHaveBeenCalled();
      expect(g.gain.exponentialRampToValueAtTime).toHaveBeenCalled();
      expect(g.connect).toHaveBeenCalledWith(sfxGain);
      expect(g.connect).not.toHaveBeenCalledWith(ctx.destination);
    }

    // Verify reveal_step shifts pitch upward with stepIndex and clamps high values safely
    const beforeStep = ctx.oscillators.length;
    ctrl.play("reveal_step", { stepIndex: 0 });
    ctrl.play("reveal_step", { stepIndex: 3 });
    ctrl.play("reveal_step", { stepIndex: 99 });

    const f0 = ctx.oscillators[beforeStep]!.frequency.setValueAtTime.mock.calls[0]![0] as number;
    const f3 = ctx.oscillators[beforeStep + 1]!.frequency.setValueAtTime.mock
      .calls[0]![0] as number;
    const fMax = ctx.oscillators[beforeStep + 2]!.frequency.setValueAtTime.mock
      .calls[0]![0] as number;
    expect(f0).toBe(440);
    expect(f3).toBe(440 + 3 * 45);
    expect(fMax).toBe(440 + 12 * 45);

    ctrl.dispose();
  });

  it("synthesizes procedural lobby and input loops after unlock, ducks on timer_urgent/reveal_step, and fades on visibilitychange", () => {
    vi.useFakeTimers();
    const ctrl = createSoundController();
    ctrl.setMusicTrack("lobby");
    expect(MockAudioContext.instances).toHaveLength(0);

    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    const [, , musicGain] = ctx.gains;
    expect(musicGain).toBeDefined();

    // Lobby loop schedules procedural notes immediately on unlock
    const lobbyOscCount = ctx.oscillators.length;
    expect(lobbyOscCount).toBeGreaterThan(0);

    // Advancing clock + timers schedules additional loop notes
    ctx.currentTime += 0.5;
    vi.advanceTimersByTime(150);
    expect(ctx.oscillators.length).toBeGreaterThan(lobbyOscCount);

    // Switch to input pulse
    const beforeInputCount = ctx.oscillators.length;
    ctrl.setMusicTrack("input");
    expect(ctx.oscillators.length).toBeGreaterThan(beforeInputCount);

    // Subtle ducking on timer_urgent and recovery after ducking window
    musicGain!.gain.setTargetAtTime.mockClear();
    ctrl.play("timer_urgent");
    const duckTargets = musicGain!.gain.setTargetAtTime.mock.calls.map((c) => c[0] as number);
    expect(duckTargets.some((v) => v > 0 && v < DEFAULT_MUSIC_VOLUME)).toBe(true);

    vi.advanceTimersByTime(400);
    const afterRecoveryTargets = musicGain!.gain.setTargetAtTime.mock.calls.map(
      (c) => c[0] as number,
    );
    expect(afterRecoveryTargets[afterRecoveryTargets.length - 1]).toBeCloseTo(
      DEFAULT_MUSIC_VOLUME,
      3,
    );

    // Tab hidden fades music to 0 and stops scheduling new loop notes
    musicGain!.gain.setTargetAtTime.mockClear();
    const countBeforeHide = ctx.oscillators.length;
    setDocumentVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(musicGain!.gain.setTargetAtTime).toHaveBeenCalledWith(
      0,
      expect.any(Number),
      expect.any(Number),
    );
    ctx.currentTime += 1.0;
    vi.advanceTimersByTime(500);
    expect(ctx.oscillators.length).toBe(countBeforeHide);

    // Tab visible resumes loop scheduling
    setDocumentVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ctx.oscillators.length).toBeGreaterThan(countBeforeHide);

    // stopMusic stops scheduling and fades musicGain to 0
    musicGain!.gain.setTargetAtTime.mockClear();
    const countBeforeStop = ctx.oscillators.length;
    ctrl.stopMusic();
    expect(musicGain!.gain.setTargetAtTime).toHaveBeenCalledWith(
      0,
      expect.any(Number),
      expect.any(Number),
    );
    ctx.currentTime += 1.0;
    vi.advanceTimersByTime(500);
    expect(ctx.oscillators.length).toBe(countBeforeStop);

    ctrl.dispose();
  });

  it("does not emit notes or instantiate AudioContext while muted", () => {
    const ctrl = createSoundController();
    ctrl.setMuted(true);

    for (const cue of ALL_AUDIO_CUES) {
      ctrl.play(cue);
    }
    expect(MockAudioContext.instances).toHaveLength(0);
    ctrl.dispose();
  });

  it("degrades gracefully without throwing when Web Audio API is unavailable", () => {
    delete (globalThis as Record<string, unknown>)["AudioContext"];

    const ctrl = createSoundController();
    expect(() => ctrl.unlock()).not.toThrow();
    expect(() => ctrl.setMusicTrack("lobby")).not.toThrow();
    for (const cue of ALL_AUDIO_CUES) {
      expect(() => ctrl.play(cue)).not.toThrow();
    }
    expect(() => ctrl.stopMusic()).not.toThrow();
    expect(() => ctrl.dispose()).not.toThrow();
  });

  it("closes AudioContext, disconnects bus nodes, and clears timers on dispose()", () => {
    vi.useFakeTimers();
    const ctrl = createSoundController();
    ctrl.setMusicTrack("lobby");
    ctrl.play("join");
    const ctx = MockAudioContext.instances[0]!;
    const [masterGain, sfxGain, musicGain] = ctx.gains;
    const oscCountBeforeDispose = ctx.oscillators.length;

    ctrl.dispose();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("closed");
    expect(masterGain?.disconnect).toHaveBeenCalledTimes(1);
    expect(sfxGain?.disconnect).toHaveBeenCalledTimes(1);
    expect(musicGain?.disconnect).toHaveBeenCalledTimes(1);

    // Subsequent calls and timer ticks are clean no-ops
    ctx.currentTime += 1.0;
    vi.advanceTimersByTime(500);
    ctrl.unlock();
    ctrl.play("podium_fanfare");
    ctrl.setMusicTrack("input");
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctx.oscillators.length).toBe(oscCountBeforeDispose);

    // Double dispose is safe
    expect(() => ctrl.dispose()).not.toThrow();
  });

  it("handles localStorage errors safely (e.g. private browsing mode)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    const ctrl = createSoundController();
    expect(ctrl.isMuted()).toBe(false);
    expect(() => ctrl.setMuted(true)).not.toThrow();
    expect(ctrl.isMuted()).toBe(true);
    expect(() => ctrl.toggleMuted()).not.toThrow();
    expect(ctrl.isMuted()).toBe(false);
    expect(() => ctrl.setSfxVolume(0.5)).not.toThrow();
    expect(() => ctrl.setMusicVolume(0.5)).not.toThrow();
    expect(ctrl.getSfxVolume()).toBe(0.5);
    expect(ctrl.getMusicVolume()).toBe(0.5);
    ctrl.dispose();
  });

  it("resumes an interrupted AudioContext on unlock() and play()", () => {
    const ctrl = createSoundController();
    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctrl.getState()).toBe("running");

    // Simulate iOS Safari interruption -> recover via unlock()
    ctx.dispatchStateChange("interrupted");
    expect(ctrl.getState()).toBe("interrupted");
    ctrl.unlock();
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(ctrl.getState()).toBe("running");

    // Simulate second iOS Safari interruption -> recover via play()
    ctx.dispatchStateChange("interrupted");
    const oscBefore = ctx.oscillators.length;
    ctrl.play("join");
    expect(ctx.resume).toHaveBeenCalledTimes(3);
    expect(ctrl.getState()).toBe("running");
    expect(ctx.oscillators.length).toBeGreaterThan(oscBefore);

    ctrl.dispose();
  });

  it("notifies onStateChange subscribers on statechange events and detaches listener on dispose()", () => {
    const ctrl = createSoundController();
    expect(ctrl.getState()).toBe("uninitialized");

    const seen: string[] = [];
    const unsubscribe = ctrl.onStateChange((state) => {
      seen.push(state);
    });

    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.addEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(seen).toEqual(["running"]);

    ctx.dispatchStateChange("interrupted");
    expect(seen).toEqual(["running", "interrupted"]);

    ctx.dispatchStateChange("suspended");
    expect(seen).toEqual(["running", "interrupted", "suspended"]);

    unsubscribe();
    ctx.dispatchStateChange("running");
    expect(seen).toEqual(["running", "interrupted", "suspended"]);

    ctrl.dispose();
    expect(ctx.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(ctx.stateChangeListeners.size).toBe(0);
  });

  it("handles resume() errors and throwing statechange subscribers gracefully", () => {
    const ctrl = createSoundController();
    ctrl.onStateChange(() => {
      throw new Error("subscriber failure");
    });

    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    ctx.resume.mockImplementationOnce(() => {
      throw new Error("NotAllowedError");
    });
    ctx.dispatchStateChange("interrupted");

    expect(() => ctrl.unlock()).not.toThrow();
    expect(() => ctrl.play("submit")).not.toThrow();
    ctrl.dispose();
  });

  it("resolveAudioContextCtor falls back to webkitAudioContext when AudioContext is absent", () => {
    const WebkitMock = class extends MockAudioContext {};
    (globalThis as Record<string, unknown>)["webkitAudioContext"] = WebkitMock;

    // Prefers standard AudioContext when both exist
    expect(resolveAudioContextCtor()).toBe(MockAudioContext);

    // Falls back to webkitAudioContext when standard AudioContext is absent
    delete (globalThis as Record<string, unknown>)["AudioContext"];
    expect(resolveAudioContextCtor()).toBe(WebkitMock);

    const ctrl = createSoundController();
    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(MockAudioContext.instances[0]).toBeInstanceOf(WebkitMock);
    ctrl.dispose();

    // Returns null when neither exists
    delete (globalThis as Record<string, unknown>)["webkitAudioContext"];
    expect(resolveAudioContextCtor()).toBeNull();
  });

  it("adopts a pre-created AudioContext without constructing a second one and wires gain buses and statechange", () => {
    const preCreated = new MockAudioContext();
    preCreated.state = "running";
    expect(MockAudioContext.instances).toHaveLength(1);

    const ctrl = createSoundController({
      audioContext: preCreated as unknown as AudioContext,
    });
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctrl.getState()).toBe("running");
    expect(preCreated.addEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));

    // Bus topology attached to adopted context
    const [masterGain, sfxGain, musicGain] = preCreated.gains;
    expect(masterGain?.connect).toHaveBeenCalledWith(preCreated.destination);
    expect(sfxGain?.connect).toHaveBeenCalledWith(masterGain);
    expect(musicGain?.connect).toHaveBeenCalledWith(masterGain);

    // Calling unlock() and play() reuses the adopted context without creating another
    ctrl.setMusicTrack("lobby");
    ctrl.unlock();
    ctrl.play("join");
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(preCreated.oscillators.length).toBeGreaterThan(0);

    // dispose() cleans up and closes the adopted context
    ctrl.dispose();
    expect(preCreated.removeEventListener).toHaveBeenCalledWith(
      "statechange",
      expect.any(Function),
    );
    expect(preCreated.close).toHaveBeenCalledTimes(1);
  });

  it("resumes an interrupted or suspended AudioContext on visibilitychange to visible and notifies subscribers", () => {
    const ctrl = createSoundController();
    ctrl.setMusicTrack("lobby");
    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);

    const seen: string[] = [];
    ctrl.onStateChange((state) => {
      seen.push(state);
    });

    // Background tab and enter iOS Safari "interrupted" state
    setDocumentVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    ctx.dispatchStateChange("interrupted");
    expect(seen).toEqual(["interrupted"]);

    // Case 1: resume() succeeds when returning to visible -> reaches "running" and notifies subscribers
    setDocumentVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(ctrl.getState()).toBe("running");
    expect(seen).toEqual(["interrupted", "running"]);

    // Case 2: resume() fails to reach "running" (stays "interrupted") -> still notifies subscribers so gesture listeners re-arm
    setDocumentVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    ctx.dispatchStateChange("interrupted");
    seen.length = 0;

    ctx.resume.mockImplementationOnce(() => Promise.resolve());
    setDocumentVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ctx.resume).toHaveBeenCalledTimes(3);
    expect(ctrl.getState()).toBe("interrupted");
    expect(seen).toEqual(["interrupted"]);

    ctrl.dispose();
  });
});
