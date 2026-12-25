/** The user is in nothing yet. The page itself has the focus when it has nowhere better to put it. */
function free(): boolean {
  const at = document.activeElement;
  return !at || at === document.body || at.matches("main");
}

/** Moves the keyboard to something. In a text, one goes on writing where it ends. */
export function enter(target: HTMLElement | null | undefined, options?: FocusOptions): void {
  target?.focus(options);
  if (!(target instanceof HTMLTextAreaElement)) return;
  target.setSelectionRange(target.value.length, target.value.length);
  if (!options?.preventScroll) target.scrollTop = target.scrollHeight;
}

/**
 * Puts the keyboard where a page begins, or on a card that has just come up, unless the user is in
 * something here already. VS Code shows a page before it gives it the focus, and a card can come up
 * while the user types in the editor: then this waits until they are here. Returns what ends the wait.
 */
export function placeFocus(target: () => HTMLElement | null | undefined): (() => void) | undefined {
  if (document.hasFocus()) {
    if (free()) enter(target());
    return undefined;
  }
  const later = () => {
    // They may have come with a click, and what they clicked on must not move.
    if (free()) enter(target(), { preventScroll: true });
  };
  window.addEventListener("focus", later, { once: true });
  return () => window.removeEventListener("focus", later);
}
