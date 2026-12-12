import { useEffect, type RefObject } from 'react';

/**
 * One dismissal rule for the global header popovers (search, notifications,
 * theme).
 *
 * Each panel registers itself while it is open, so the document listeners are
 * attached once for the whole header instead of once per component, and the
 * listeners are removed again as soon as no panel is open. A click anywhere
 * outside the open panel closes it, Escape closes the panel that was opened
 * last, and opening one panel closes the others so two overlays can never
 * compete for the same screen space.
 */
interface RegisteredPopover {
  id: string;
  root: HTMLElement;
  trigger: HTMLElement | null;
  close: () => void;
}

const popovers = new Map<string, RegisteredPopover>();
let listenersAttached = false;
let lastOpenedId: string | null = null;

function closeOpenPopovers(exceptId?: string, returnFocusToTrigger = false): void {
  for (const [id, popover] of popovers) {
    if (id === exceptId) continue;
    popover.close();
    if (returnFocusToTrigger && popover.trigger) popover.trigger.focus();
  }
}

function detachListeners(): void {
  if (!listenersAttached) return;
  document.removeEventListener('click', handleDocumentClick);
  document.removeEventListener('keydown', handleDocumentKeyDown);
  listenersAttached = false;
}

function handleDocumentClick(event: MouseEvent): void {
  if (popovers.size === 0) return;

  const target = event.target;
  if (!(target instanceof Element)) return;

  for (const popover of popovers.values()) {
    // A click inside a panel belongs to that panel; every other click closes it.
    if (popover.root.contains(target)) continue;
    popover.close();
  }
}

function handleDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || popovers.size === 0) return;

  const popover = lastOpenedId ? popovers.get(lastOpenedId) : null;
  if (!popover) return;

  popover.close();
  // Returning focus to the trigger keeps keyboard navigation on the header.
  popover.trigger?.focus();
}

/**
 * Wire a panel to the shared dismissal rules. `open` must be the panel's own
 * visibility state, and `rootRef` must point at an element that contains both
 * the trigger and the panel so a click on either of them is not treated as an
 * outside click.
 */
export function useGlobalPopover(
  id: string,
  options: {
    open: boolean;
    setOpen: (open: boolean) => void;
    rootRef: RefObject<HTMLElement>;
    triggerRef: RefObject<HTMLElement | null>;
  },
): void {
  const { open, setOpen, rootRef, triggerRef } = options;

  useEffect(() => {
    const root = rootRef.current;
    if (!open || !root) return;

    // Only one global panel is open at a time.
    closeOpenPopovers(id);

    popovers.set(id, {
      id,
      root,
      trigger: triggerRef.current ?? null,
      close: () => setOpen(false),
    });
    lastOpenedId = id;

    if (!listenersAttached) {
      document.addEventListener('click', handleDocumentClick);
      document.addEventListener('keydown', handleDocumentKeyDown);
      listenersAttached = true;
    }

    return () => {
      popovers.delete(id);
      if (lastOpenedId === id) lastOpenedId = null;
      if (popovers.size === 0) detachListeners();
    };
  }, [id, open, setOpen, rootRef, triggerRef]);
}

/** Close every open global panel, for example when a panel action is taken. */
export function closeGlobalPopovers(exceptId?: string): void {
  closeOpenPopovers(exceptId);
}
