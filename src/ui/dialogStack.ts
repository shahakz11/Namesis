/**
 * Zero-dependency LIFO stack of open `<dialog>` elements.
 *
 * Shared by eager shell code (`exitConfirmDialog.ts`, `toastController.ts`, `main.ts`)
 * and deferred modal dialogs (`modals/dialog.ts`) without importing any modal chunks,
 * preserving the eager entry chunk boundary and Workbox precache budget.
 */

const openDialogStack: HTMLDialogElement[] = [];

function isOpenConnectedDialog(dialog: HTMLDialogElement): boolean {
  return dialog.isConnected && (dialog.open || dialog.hasAttribute("open"));
}

function pruneClosedDialogs(): void {
  for (let i = openDialogStack.length - 1; i >= 0; i -= 1) {
    const entry = openDialogStack[i];
    if (!entry || !isOpenConnectedDialog(entry)) {
      openDialogStack.splice(i, 1);
    }
  }
}

export function registerOpenDialog(dialog: HTMLDialogElement): void {
  pruneClosedDialogs();
  const existingIndex = openDialogStack.indexOf(dialog);
  if (existingIndex !== -1) {
    openDialogStack.splice(existingIndex, 1);
  }
  if (isOpenConnectedDialog(dialog)) {
    openDialogStack.push(dialog);
  }
}

export function unregisterOpenDialog(dialog: HTMLDialogElement): void {
  const existingIndex = openDialogStack.indexOf(dialog);
  if (existingIndex !== -1) {
    openDialogStack.splice(existingIndex, 1);
  }
  pruneClosedDialogs();
}

export function isTopOpenDialog(dialog: HTMLDialogElement): boolean {
  pruneClosedDialogs();
  return openDialogStack[openDialogStack.length - 1] === dialog;
}

export function getTopOpenDialog(scope?: ParentNode | null): HTMLDialogElement | null {
  pruneClosedDialogs();
  if (scope) {
    for (let i = openDialogStack.length - 1; i >= 0; i -= 1) {
      const entry = openDialogStack[i];
      if (entry && scope.contains(entry)) {
        return entry;
      }
    }
    const openDialogs = scope.querySelectorAll<HTMLDialogElement>("dialog[open]");
    return openDialogs[openDialogs.length - 1] ?? null;
  }

  const stackTop = openDialogStack[openDialogStack.length - 1];
  if (stackTop) {
    return stackTop;
  }
  if (typeof document === "undefined") {
    return null;
  }
  const openDialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  return openDialogs[openDialogs.length - 1] ?? null;
}
