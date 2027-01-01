/**
 * Accessible tablist helper implementing WAI-ARIA Tabs semantics
 * (`role="tablist"`, `role="tab"`, `aria-selected`, `aria-controls`,
 * roving `tabindex`, LTR/RTL arrow/Home/End keyboard navigation, and
 * single- or multi-panel `role="tabpanel"` wiring; WCAG 2.2 SC 2.1.1 & 4.1.2).
 */

import { type DomChild, el } from "../dom";

interface AccessibleTabItem<T extends string> {
  value: T;
  id: string;
  content: readonly DomChild[];
  panel?: HTMLElement;
}

interface AccessibleTablistOptions<T extends string> {
  id: string;
  className: string;
  ariaLabel: string;
  tabs: readonly AccessibleTabItem<T>[];
  value: T;
  activeTabClass: string;
  inactiveTabClass: string;
  panel?: HTMLElement;
  panelActive?: boolean;
  hidden?: boolean;
  onChange: (value: T) => void;
}

interface AccessibleTablistView<T extends string> {
  element: HTMLDivElement;
  buttons: ReadonlyMap<T, HTMLButtonElement>;
  setValue: (value: T, opts?: { focus?: boolean }) => void;
  setPanelActive: (active: boolean) => void;
}

function isRtlElement(node: HTMLElement): boolean {
  const dir = (
    node.closest("[dir]")?.getAttribute("dir") ??
    document.documentElement.getAttribute("dir") ??
    ""
  ).toLowerCase();
  return dir === "rtl";
}

export function createAccessibleTablist<T extends string>(
  options: AccessibleTablistOptions<T>,
): AccessibleTablistView<T> {
  const {
    id,
    className,
    ariaLabel,
    tabs,
    activeTabClass,
    inactiveTabClass,
    panel: sharedPanel,
    hidden = false,
    onChange,
  } = options;

  let activeValue = options.value;
  let sharedPanelActive = options.panelActive ?? true;
  const buttons = new Map<T, HTMLButtonElement>();

  const syncDom = (focusActive: boolean): void => {
    let activeTabId: string | null = null;
    for (const item of tabs) {
      const btn = buttons.get(item.value);
      const isSelected = item.value === activeValue;
      if (isSelected) {
        activeTabId = item.id;
      }
      if (btn) {
        btn.className = isSelected ? activeTabClass : inactiveTabClass;
        btn.setAttribute("aria-selected", String(isSelected));
        btn.tabIndex = isSelected ? 0 : -1;
      }
      if (item.panel) {
        item.panel.hidden = !isSelected;
      }
    }

    if (sharedPanel) {
      if (sharedPanelActive && activeTabId) {
        sharedPanel.setAttribute("role", "tabpanel");
        sharedPanel.setAttribute("aria-labelledby", activeTabId);
      } else {
        sharedPanel.removeAttribute("role");
        sharedPanel.removeAttribute("aria-labelledby");
      }
    }

    if (focusActive) {
      buttons.get(activeValue)?.focus();
    }
  };

  const selectTab = (nextValue: T, moveFocus: boolean): void => {
    const changed = nextValue !== activeValue;
    activeValue = nextValue;
    syncDom(moveFocus);
    if (changed) {
      onChange(nextValue);
    }
  };

  const tabButtons: HTMLButtonElement[] = [];
  for (const item of tabs) {
    const controlledPanel = item.panel ?? sharedPanel;
    if (item.panel) {
      item.panel.setAttribute("role", "tabpanel");
      item.panel.setAttribute("aria-labelledby", item.id);
    }

    const btn = el(
      "button",
      {
        id: item.id,
        attrs: {
          type: "button",
          role: "tab",
          "aria-controls": controlledPanel?.id || undefined,
        },
        on: {
          click: () => {
            selectTab(item.value, false);
          },
        },
      },
      ...item.content,
    );
    buttons.set(item.value, btn);
    tabButtons.push(btn);
  }

  const element = el(
    "div",
    {
      id,
      className,
      attrs: {
        role: "tablist",
        "aria-label": ariaLabel,
        hidden,
      },
      on: {
        keydown: (ev) => {
          if (tabs.length === 0 || ev.altKey || ev.ctrlKey || ev.metaKey) return;
          const isPrevKey = ev.key === "ArrowLeft" || ev.key === "ArrowRight";
          if (!isPrevKey && ev.key !== "Home" && ev.key !== "End") return;

          ev.preventDefault();
          let nextIndex: number;
          if (ev.key === "Home") {
            nextIndex = 0;
          } else if (ev.key === "End") {
            nextIndex = tabs.length - 1;
          } else {
            const currentIndex = Math.max(
              0,
              tabs.findIndex((item) => item.value === activeValue),
            );
            const rtl = isRtlElement(element);
            const step = (ev.key === "ArrowRight") !== rtl ? 1 : -1;
            nextIndex = (currentIndex + step + tabs.length) % tabs.length;
          }

          const nextTab = tabs[nextIndex];
          if (nextTab) {
            selectTab(nextTab.value, true);
          }
        },
      },
    },
    ...tabButtons,
  );

  syncDom(false);

  return {
    element,
    buttons,
    setValue: (nextValue: T, opts?: { focus?: boolean }) => {
      activeValue = nextValue;
      syncDom(Boolean(opts?.focus));
    },
    setPanelActive: (active: boolean) => {
      if (sharedPanelActive === active) return;
      sharedPanelActive = active;
      syncDom(false);
    },
  };
}
