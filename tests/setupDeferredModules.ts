/**
 * Vitest setup helper that pre-registers deferred UI & transport modules in the
 * lazy loader cache inside `beforeAll` (after per-file `vi.mock(...)` hoisting)
 * so existing synchronous DOM/unit tests and their `vi.mock` overrides continue
 * to run without modification, while production builds keep all dynamic
 * `import()` boundaries intact.
 *
 * Async chunk loading, generation guards, and error fallbacks are explicitly
 * tested in `tests/async-chunks.test.ts` after calling `resetLoadedDeferredModules()`.
 */

import { beforeAll, vi } from "vitest";
import { registerHeCatalog } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { attachDiagnosticsModule, attachErrorReporterModule } from "@/telemetry/bootBridge";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";

/**
 * Prevent jsdom unit tests from opening real PeerJS signaling WebSockets to
 * `wss://0.peerjs.com`, which is both flaky/network-dependent and crashes in
 * Node 22 when undici's native `WebSocket` dispatches a jsdom `Event`.
 */
vi.mock("peerjs", () => {
  class StubPeer {
    readonly id?: string;
    destroyed = false;
    disconnected = false;

    constructor(id?: string | Record<string, unknown>) {
      if (typeof id === "string") {
        this.id = id;
      }
    }

    connect() {
      return {
        peer: "",
        open: false,
        send() {},
        close() {},
        on() {
          return this;
        },
      };
    }

    reconnect() {}

    destroy() {
      this.destroyed = true;
      this.disconnected = true;
    }

    on() {
      return this;
    }
  }

  return { default: StubPeer };
});

beforeAll(async () => {
  registerHeCatalog(deferredHeCatalog);
  const [
    lobby,
    countdown,
    input,
    results,
    podium,
    modals,
    hostTransportMod,
    hostTransportBridge,
    clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    scoringMod,
    databaseMod,
    botsMod,
    constraintsMod,
    roomEngineMod,
    dailyEngineMod,
    reactions,
    audio,
    hostStatusBanner,
    dailyChallengeBanner,
    importedPresetBanner,
    soloCareerStrip,
    pwaInstall,
    swUpdate,
    diagnostics,
    errorReporter,
  ] = await Promise.all([
    import("@/ui/screens/lobby"),
    import("@/ui/screens/countdown"),
    import("@/ui/screens/input"),
    import("@/ui/screens/results"),
    import("@/ui/screens/podium"),
    import("@/ui/modals"),
    import("@/network/hostTransport"),
    import("@/ui/hostTransportBridge"),
    import("@/network/clientTransport"),
    import("@/ui/components/avatarPicker"),
    import("@/ui/components/nameInsightsCard"),
    import("@/data/nameInsights"),
    import("@/engine/scoring"),
    import("@/engine/database"),
    import("@/engine/bots"),
    import("@/engine/constraints"),
    import("@/engine/room"),
    import("@/engine/daily"),
    import("@/ui/components/reactions"),
    import("@/audio"),
    import("@/ui/components/hostStatusBanner"),
    import("@/ui/components/dailyChallengeBanner"),
    import("@/ui/components/importedPresetBanner"),
    import("@/ui/components/soloCareerStrip"),
    import("@/ui/pwaInstall"),
    import("@/ui/swUpdate"),
    import("@/telemetry/diagnostics"),
    import("@/telemetry/errorReporter"),
  ]);

  attachDiagnosticsModule({
    reportDiagnostic: diagnostics.reportDiagnostic,
    initDiagnosticTelemetry: diagnostics.initDiagnosticTelemetry,
  });
  attachErrorReporterModule(errorReporter.reportClientError);

  registerLoadedDeferredModules({
    lobby,
    countdown,
    input,
    results,
    podium,
    modals,
    hostTransport: hostTransportMod,
    hostTransportBridge,
    clientTransport: clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    scoring: scoringMod,
    database: databaseMod,
    bots: botsMod,
    constraints: constraintsMod,
    roomEngine: roomEngineMod,
    dailyEngine: dailyEngineMod,
    reactions,
    audio,
    hostStatusBanner,
    dailyChallengeBanner,
    importedPresetBanner,
    soloCareerStrip,
    pwaInstall,
    swUpdate,
  });
});
