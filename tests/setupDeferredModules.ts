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
import { registerLoadedDeferredModules } from "@/ui/lazyModules";

beforeAll(async () => {
  const [
    lobby,
    countdown,
    input,
    results,
    podium,
    modals,
    networkBarrel,
    hostTransportMod,
    clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    reactions,
    hostStatusBanner,
    engineBarrel,
    scoringMod,
    databaseMod,
  ] = await Promise.all([
    import("@/ui/screens/lobby"),
    import("@/ui/screens/countdown"),
    import("@/ui/screens/input"),
    import("@/ui/screens/results"),
    import("@/ui/screens/podium"),
    import("@/ui/modals"),
    import("@/network"),
    import("@/network/hostTransport"),
    import("@/network/clientTransport"),
    import("@/ui/components/avatarPicker"),
    import("@/ui/components/nameInsightsCard"),
    import("@/data/nameInsights"),
    import("@/ui/components/reactions"),
    import("@/ui/components/hostStatusBanner"),
    import("@/engine"),
    import("@/engine/scoring"),
    import("@/engine/database"),
  ]);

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
    clientTransport: {
      ...clientTransportMod,
      createClientTransport: networkBarrel.createClientTransport,
    },
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    reactions,
    hostStatusBanner,
    scoringEngine: {
      ...scoringMod,
      scoreRound: (...args) => engineBarrel.scoreRound(...args),
      rankLeaderboard: (...args) => engineBarrel.rankLeaderboard(...args),
      computeMostConsistent: (...args) => engineBarrel.computeMostConsistent(...args),
      extractDailyRoundOutcomes: (...args) => engineBarrel.extractDailyRoundOutcomes(...args),
    },
    databaseEngine: {
      ...databaseMod,
      createNameDatabase: (...args) => engineBarrel.createNameDatabase(...args),
      loadDefaultNameDatabase: (...args) => engineBarrel.loadDefaultNameDatabase(...args),
      loadNameDatabaseForCountry: (...args) => engineBarrel.loadNameDatabaseForCountry(...args),
    },
  });
});
