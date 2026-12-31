/**
 * Shared leaf UI session types.
 *
 * Extracted from `src/ui/screens/home.ts` so `src/ui/sessionController.ts`
 * and `src/ui/app.ts` can reference `HomeJoinErrorField` without importing
 * from the Home screen module.
 */

export type HomeJoinErrorField = "room" | "nick" | "form" | null;
