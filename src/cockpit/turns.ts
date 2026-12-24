/** Run `f` after what was given before for the same key has settled. */
export type Turns = <T>(key: string, f: () => Promise<T>) => Promise<T>;

/**
 * One turn at a time per bead, epic, milestone or chat: a start, a release, a close, a delete and a change of the
 * review tier of the same one never meet half way.
 */
export function createTurns(): Turns {
  const turns = new Map<string, Promise<unknown>>();
  return (key, f) => {
    const p = (turns.get(key) ?? Promise.resolve()).then(f, f);
    const settled = p.catch(() => undefined).then(() => void (turns.get(key) === settled && turns.delete(key)));
    turns.set(key, settled);
    return p;
  };
}
