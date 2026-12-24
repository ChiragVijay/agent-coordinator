/**
 * Codex runs a command as `/bin/bash -lc 'pnpm test'`, and in a narrow sidebar the wrapper is
 * all that would be left of it. This keeps what is inside, also at the end of a sentence
 * ("Running …"). Anything quoted in a less obvious way stays as it is. An approval always shows
 * the command in full: that is what the user agrees to.
 */
export function unwrapped(text: string): string {
  return text.replace(/(?:\/\S+\/)?\b(?:ba|z)?sh -l?c (?:'([^']*)'?|"([^"\\$`]*)"?|([^\s'"]+))$/, (_all, a?: string, b?: string, c?: string) => a ?? b ?? c ?? "");
}
