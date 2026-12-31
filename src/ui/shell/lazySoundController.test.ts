import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as audioModule from "@/audio";
import { audioLoader } from "../loaders/engineLoaders";
import { createIdlePrefetchController } from "./idlePrefetch";
import { createLazySoundController } from "./lazySoundController";

class BootstrapMockAudioContext {
  static instances: BootstrapMockAudioContext[] = [];
  state: AudioContextState | "interrupted" = "suspended";
  currentTime = 0.5;
  destination = { kind: "destination" };
  oscillators: unknown[] = [];
  gains: unknown[] = [];
  stateChangeListeners = new Set<EventListener>();
  autoResume = true;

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

  resume = vi.fn(() => {
    if (this.autoResume) {
      this.state = "running";
    }
    return Promise.resolve();
  });

  close = vi.fn(() => {
    this.state = "closed";
    return Promise.resolve();
  });

  createOscillator = vi.fn(() => {
    const osc = {
      type: "sine" as OscillatorType,
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.oscillators.push(osc);
    return osc;
  });

  createGain = vi.fn(() => {
    const gain = {
      gain: {
        setValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.gains.push(gain);
    return gain;
  });

  createBiquadFilter = vi.fn(() => ({
    type: "lowpass" as BiquadFilterType,
    frequency: { setValueAtTime: vi.fn() },
    connect: vi.fn(),
  }));

  constructor() {
    BootstrapMockAudioContext.instances.push(this);
  }
}

const originalAudioContext = (globalThis as Record<string, unknown>)["AudioContext"];
const originalConnection = Object.getOwnPropertyDescriptor(navigator, "connection");

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("lazySoundController synchronous AudioContext bootstrap & idle audio prefetch", () => {
  beforeEach(() => {
    BootstrapMockAudioContext.instances = [];
    localStorage.clear();
    audioLoader.reset();
    (globalThis as Record<string, unknown>)["AudioContext"] = BootstrapMockAudioContext;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["AudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["AudioContext"] = originalAudioContext;
    }
    if (originalConnection) {
      Object.defineProperty(navigator, "connection", originalConnection);
    } else {
      delete (navigator as unknown as Record<string, unknown>)["connection"];
    }
    audioLoader.register(audioModule);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("synchronously constructs and resumes AudioContext inside unlock() before audioLoader.load() resolves, then hands it off without creating a second context", async () => {
    let resolveAudio!: (mod: typeof audioModule) => void;
    const loadPromise = new Promise<typeof audioModule>((resolve) => {
      resolveAudio = resolve;
    });
    const loadSpy = vi.spyOn(audioLoader, "load").mockReturnValueOnce(loadPromise);

    const lazy = createLazySoundController();
    // Setting desired music track before any user gesture must NOT create AudioContext
    lazy.sound.setMusicTrack("lobby");
    expect(BootstrapMockAudioContext.instances).toHaveLength(0);
    expect(loadSpy).not.toHaveBeenCalled();

    // First user gesture calls unlock() -> AudioContext is created & resumed synchronously
    lazy.sound.unlock();
    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
    const bootstrapped = BootstrapMockAudioContext.instances[0]!;
    expect(bootstrapped.resume).toHaveBeenCalledTimes(1);
    expect(lazy.sound.getState()).toBe("running");
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Resolve the lazy audio chunk -> adopts the existing context and starts queued music track
    resolveAudio(audioModule);
    await flushMicrotasks();

    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
    expect(bootstrapped.gains.length).toBeGreaterThanOrEqual(3);
    expect(bootstrapped.oscillators.length).toBeGreaterThan(0);

    lazy.dispose();
    expect(bootstrapped.close).toHaveBeenCalledTimes(1);
  });

  it("synchronously bootstraps AudioContext on play() and replays queued first-click cues once audioLoader.load() resolves", async () => {
    let resolveAudio!: (mod: typeof audioModule) => void;
    const loadPromise = new Promise<typeof audioModule>((resolve) => {
      resolveAudio = resolve;
    });
    vi.spyOn(audioLoader, "load").mockReturnValueOnce(loadPromise);

    const lazy = createLazySoundController();
    lazy.sound.play("submit");

    // Context created & resumed synchronously inside play()
    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
    const ctx = BootstrapMockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.oscillators).toHaveLength(0);

    // Once chunk loads, queued cue plays on the adopted context without constructing a second one
    resolveAudio(audioModule);
    await flushMicrotasks();

    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
    expect(ctx.oscillators.length).toBeGreaterThan(0);

    lazy.dispose();
  });

  it("closes an unhanded bootstrapped AudioContext when dispose() runs before audioLoader.load() finishes", async () => {
    let resolveAudio!: (mod: typeof audioModule) => void;
    const loadPromise = new Promise<typeof audioModule>((resolve) => {
      resolveAudio = resolve;
    });
    vi.spyOn(audioLoader, "load").mockReturnValueOnce(loadPromise);
    const createControllerSpy = vi.fn(audioModule.createSoundController);

    const lazy = createLazySoundController();
    lazy.sound.unlock();
    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
    const ctx = BootstrapMockAudioContext.instances[0]!;

    // Dispose before the audio chunk resolves -> closes the bootstrapped context immediately
    lazy.dispose();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("closed");

    // Resolving the chunk afterwards must not instantiate a controller or another context
    resolveAudio({
      ...audioModule,
      createSoundController: createControllerSpy,
    });
    await flushMicrotasks();

    expect(createControllerSpy).not.toHaveBeenCalled();
    expect(BootstrapMockAudioContext.instances).toHaveLength(1);
  });

  it("schedules best-effort audio idle prefetch when online and not in Save-Data mode without constructing AudioContext", () => {
    vi.useFakeTimers();
    const prefetchSpy = vi.spyOn(audioLoader, "prefetch").mockImplementation(() => {});

    // 1. Offline -> skips prefetch
    const offlineIdle = createIdlePrefetchController({
      isDisposed: () => false,
      getSelectedHomeCountry: () => "IL",
      isOnline: () => false,
    });
    offlineIdle.scheduleAudioIdlePrefetch();
    vi.advanceTimersByTime(3000);
    expect(prefetchSpy).not.toHaveBeenCalled();
    offlineIdle.dispose();

    // 2. Save-Data enabled -> skips prefetch
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    const saveDataIdle = createIdlePrefetchController({
      isDisposed: () => false,
      getSelectedHomeCountry: () => "IL",
      isOnline: () => true,
    });
    saveDataIdle.scheduleAudioIdlePrefetch();
    vi.advanceTimersByTime(3000);
    expect(prefetchSpy).not.toHaveBeenCalled();
    saveDataIdle.dispose();

    // 3. Online & normal network -> prefetches audioLoader during idle without touching AudioContext
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: false },
    });
    const onlineIdle = createIdlePrefetchController({
      isDisposed: () => false,
      getSelectedHomeCountry: () => "IL",
      isOnline: () => true,
    });
    onlineIdle.scheduleAudioIdlePrefetch();
    expect(prefetchSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
    expect(BootstrapMockAudioContext.instances).toHaveLength(0);
    onlineIdle.dispose();
  });
});
