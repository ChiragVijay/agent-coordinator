/** The user is in nothing yet. The page itself has the focus when it has nowhere better to put it. */
function free(): boolean {
  const at = document.activeElement;
  return !at || at === document.body || at.matches("main");
}

/**
 * Puts the keyboard where a page begins, or on a card that has just come up, unless the user is in
 * something here already. VS Code shows a page before it gives it the focus, and a card can come up
 * while the user types in the editor: then this waits until they are here. Returns what ends the wait.
 */
export function placeFocus(target: () => HTMLElement | null | undefined): (() => void) | undefined {
  if (document.hasFocus()) {
    if (free()) target()?.focus();
    return undefined;
  }
  const later = () => {
    // They may have come with a click, and what they clicked on must not move.
    if (free()) target()?.focus({ preventScroll: true });
  };
  window.addEventListener("focus", later, { once: true });
  return () => window.removeEventListener("focus", later);
}
