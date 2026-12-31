/**
 * Tier 4 lazy loader for the in-room Session Controller.
 *
 * Imported only by `src/ui/app.ts` and test registration helpers.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type SessionControllerModule = typeof import("../sessionController");

export const sessionControllerLoader: LazyModuleLoader<SessionControllerModule> =
  createLazyModuleLoader<SessionControllerModule>(
    "sessionController",
    () => import("../sessionController"),
    DEFERRED_I18N,
  );
