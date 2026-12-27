/**
 * Codex runs a command as `/bin/bash -lc 'pnpm test'`, and in a narrow sidebar the wrapper is
 * all that would be left of it. This keeps what is inside, also at the end of a sentence
 * ("Running …"). Anything quoted in a less obvious way stays as it is. An approval shows
 * what the adapter passed on, which has taken the plain wrapper off already.
 */
export function unwrapped(text: string): string {
  return text.replace(/(?:\/\S+\/)?\b(?:ba|z)?sh -l?c (?:'([^']*)'?|"([^"\\$`]*)"?|([^\s'"]+))$/, (_all, a?: string, b?: string, c?: string) => a ?? b ?? c ?? "");
}
