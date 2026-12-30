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
 * Prevent jsdom unit tests that mount the app without an explicit transport mock
 * from opening live PeerJS WebSocket connections to 0.peerjs.com, which also
 * triggers an undici/jsdom Event-class mismatch uncaught exception on Node 22.
 */
vi.mock("peerjs", () => ({
  default: class MockPeer {
    readonly id: string;
    destroyed = false;
    disconnected = false;

    constructor(id?: string) {
      this.id = typeof id === "string" ? id : "mock-peer";
    }

    on(): this {
      return this;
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

    reconnect(): void {}

    destroy(): void {
      this.destroyed = true;
      this.disconnected = true;
    }
  },
}));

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
