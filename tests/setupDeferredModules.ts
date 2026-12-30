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

import { beforeAll } from "vitest";
import { registerHeCatalog } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { attachDiagnosticsModule, attachErrorReporterModule } from "@/telemetry/bootBridge";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";

beforeAll(async () => {
  registerHeCatalog(deferredHeCatalog);
  const [
    lobby,
    countdown,
    input,
    results,
    podium,
    modals,
    networkBarrel,
    hostTransportMod,
    hostTransportBridge,
    clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    engineBarrel,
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
    import("@/network"),
    import("@/network/hostTransport"),
    import("@/ui/hostTransportBridge"),
    import("@/network/clientTransport"),
    import("@/ui/components/avatarPicker"),
    import("@/ui/components/nameInsightsCard"),
    import("@/data/nameInsights"),
    import("@/engine"),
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
    hostTransport: {
      ...hostTransportMod,
      createHostTransport: networkBarrel.createHostTransport,
    },
    hostTransportBridge,
    clientTransport: {
      ...clientTransportMod,
      createClientTransport: networkBarrel.createClientTransport,
    },
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    scoring: {
      ...scoringMod,
      scoreRound: (...args) => engineBarrel.scoreRound(...args),
    },
    database: {
      ...databaseMod,
      createNameDatabase: (...args) => engineBarrel.createNameDatabase(...args),
      loadDefaultNameDatabase: (...args) => engineBarrel.loadDefaultNameDatabase(...args),
      loadNameDatabaseForCountry: (...args) => engineBarrel.loadNameDatabaseForCountry(...args),
    },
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
